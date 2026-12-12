import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const MENU_WIDTH = 480;

function backend(path, ...args) {
    return new Promise((resolve, reject) => {
        let process;
        try {
            process = Gio.Subprocess.new(['/usr/bin/python3', path, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (error) {
            reject(error);
            return;
        }
        process.communicate_utf8_async(null, null, (proc, result) => {
            try {
                const [, output] = proc.communicate_utf8_finish(result);
                const data = JSON.parse(output);
                if (!proc.get_successful() || !data.ok)
                    throw new Error(data.error || 'Rclone helper failed');
                resolve(data);
            } catch (error) {
                reject(error);
            }
        });
    });
}

function bytes(value) {
    if (value === null || value === undefined)
        return '?';
    const number = Number(value) || 0;
    if (number >= 1024 ** 3)
        return `${(number / 1024 ** 3).toFixed(1)} GiB`;
    if (number >= 1024 ** 2)
        return `${(number / 1024 ** 2).toFixed(1)} MiB`;
    if (number >= 1024)
        return `${(number / 1024).toFixed(1)} KiB`;
    return `${Math.round(number)} B`;
}

function transferProgress(stats) {
    if (!stats)
        return ['Progress unavailable', 'Speed unavailable · check log'];

    const transferred = Number(stats.bytes) || 0;
    const total = Number(stats.totalBytes);
    let progressLine;
    if (Number.isFinite(total) && total > 0) {
        const percent = Math.max(0, Math.min(100, Math.floor(transferred * 100 / total)));
        const filled = Math.floor(percent / 10);
        const bar = '▰'.repeat(filled) + '▱'.repeat(10 - filled);
        progressLine = `${bar} ${percent}% · ${bytes(transferred)} / ${bytes(total)}`;
    } else {
        progressLine = `Transferred ${bytes(transferred)} · total unavailable`;
    }

    const details = [`Speed ${bytes(stats.speed)}/s · ${stats.errors ?? 0} errors`];
    if (stats.eta !== null && stats.eta !== undefined && Number.isFinite(Number(stats.eta)) && Number(stats.eta) >= 0) {
        let seconds = Math.floor(Number(stats.eta));
        const hours = Math.floor(seconds / 3600);
        seconds %= 3600;
        const minutes = Math.floor(seconds / 60);
        seconds %= 60;
        const eta = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
        details[0] += ` · ETA ${eta}`;
    }
    return [progressLine, ...details];
}

function recentRun(entry, prefix) {
    const outcome = {Completed: 'Succeeded', Failed: 'Failed', Stopped: 'Stopped',
        Interrupted: 'Interrupted'}[entry.status] || entry.status;
    const time = entry.finishedAt || entry.startedAt;
    const date = time ? new Date(time) : null;
    const when = date && !Number.isNaN(date.getTime())
        ? date.toLocaleString(undefined, {month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit'})
        : 'time unavailable';
    const reason = entry.status === 'Failed' && entry.exitCode !== null && entry.exitCode !== undefined
        ? ` (exit ${entry.exitCode})` : entry.status === 'Failed' && entry.failure
            ? ` (${entry.failure})` : '';
    const summary = `${prefix}: ${outcome}${reason} · ${entry.status === 'Interrupted' && !entry.finishedAt
        ? `started ${when}` : when}`;
    const info = [];
    if (entry.startedAt && entry.finishedAt) {
        const seconds = Math.round((Date.parse(entry.finishedAt) - Date.parse(entry.startedAt)) / 1000);
        if (Number.isFinite(seconds) && seconds >= 0)
            info.push(seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
                : seconds >= 60 ? `${Math.floor(seconds / 60)}m` : `${seconds}s`);
    }
    if (entry.reverse)
        info.push('reverse');
    if (entry.resyncMode)
        info.push(`resync · ${entry.resyncMode}`);
    if (entry.total)
        info.push(entry.destination
            ? `${entry.status === 'Completed' ? '' : 'at '}${entry.destination}/${entry.total} destinations`
            : 'before first destination');
    return {summary, info: info.join(' · ')};
}

function directionLabel(direction) {
    return ({upload: 'Upload', download: 'Download', remote: 'Remote → remote', local: 'Local → local'})[direction]
        || 'Transfer';
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Rclone Manager');
        this._extension = extension;
        this._backend = `${extension.path}/backend.py`;
        this._settings = extension.getSettings();
        const savedTab = this._settings.get_string('last-tab');
        this._stopped = false;
        this._refreshing = false;
        this._menuOpen = false;
        this._renderedSignature = null;
        this._refreshInterval = 0;
        this._timer = 0;
        this._busy = false;
        this._pending = null;
        this._waitMount = null;
        this._clearSamples = 0;
        this._scrollPositions = {mounts: 0, tasks: 0};
        this._contentScrollView = null;
        this._contentScrollTab = null;
        this._tab = savedTab === 'tasks' ? 'tasks' : 'mounts';
        this._data = {mounts: [], tasks: [], bisyncs: [], activeTaskUnits: []};
        this._message = '';
        this._panelBox = new St.BoxLayout({orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER, style_class: 'rclone-indicator'});
        this._icon = new St.Icon({icon_name: 'folder-remote-symbolic', style_class: 'system-status-icon'});
        this._activity = new St.Label({text: '', visible: false, y_align: Clutter.ActorAlign.CENTER,
            style_class: 'rclone-count'});
        this._panelBox.add_child(this._icon);
        this._panelBox.add_child(this._activity);
        this.add_child(this._panelBox);
        this.menu.actor.add_style_class_name('rclone-popup');
        this.menu.connect('open-state-changed', (_menu, isOpen) => this._setMenuOpen(isOpen));
        this._draw();
        this._refresh();
        this._setRefreshInterval(30);
    }

    _setMenuOpen(isOpen) {
        this._menuOpen = isOpen;
        this._setRefreshInterval(isOpen ? 5 : 30);
        if (isOpen) {
            if (this._busy)
                this._deferRedrawUntilClose = true;
            if (!this._deferRedrawUntilClose && this._renderedSignature !== this._currentRenderSignature())
                this._draw();
            this._refresh();
        } else if (this._deferRedrawUntilClose) {
            this._deferRedrawUntilClose = false;
            this._actionInFlight = null;
            this._draw();
        }
    }

    _setRefreshInterval(seconds) {
        if (this._refreshInterval === seconds && this._timer)
            return;
        if (this._timer)
            GLib.Source.remove(this._timer);
        this._refreshInterval = seconds;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _currentRenderSignature() {
        const data = JSON.parse(JSON.stringify(this._data));
        for (const mount of data.mounts || []) {
            delete mount.stats;
            delete mount.uploads;
        }
        for (const entry of [...(data.tasks || []), ...(data.bisyncs || [])])
            delete entry.stats;
        return JSON.stringify([data, this._waitMount, this._clearSamples,
            this._pending, this._message]);
    }

    _mountStatsLine(mount) {
        return mount.stats
            ? `Mount transfer: ${bytes(mount.stats.speed)}/s · ${bytes(mount.stats.bytes)} · ${mount.stats.errors ?? '?'} errors`
            : 'Mount transfer stats unavailable';
    }

    _mountUploadsLine(mount) {
        const uploads = mount.uploads;
        const status = uploads?.state === 'unknown' || !uploads
            ? 'Uploads unknown (RC unavailable)'
            : uploads.state === 'clear' ? 'Uploads: none reported; open/new writes still possible'
                : `Uploads: ${uploads.queued} queued · ${uploads.uploading} uploading · ${uploads.failed} failed`;
        return this._waitMount === mount.id ? `Waiting · ${status}` : status;
    }

    _liveLine(key, text) {
        return {liveKey: key, text};
    }

    _actionRowKey(action, id) {
        const family = ['mount', 'unmount', 'open'].includes(action) ? 'mount'
            : action.includes('bisync') ? 'bisync'
                : action.includes('pipeline') ? 'pipeline' : 'task';
        return `${family}:${id}`;
    }

    _setActionFeedback(action, id, message, working = false) {
        const row = this._actionRows.get(this._actionRowKey(action, id));
        if (!row)
            return;
        for (const {control, button} of row.buttons) {
            if (!control.actionKey)
                continue;
            button.reactive = false;
            button.can_focus = false;
            button.opacity = 128;
        }
        const target = row.buttons.find(({control}) => control.actionKey === action);
        if (target) {
            if (!target.control.icon)
                target.button.label = working ? 'Working…' : 'Started';
            target.button.accessible_name = target.button.label;
            target.button.reactive = false;
            target.button.can_focus = false;
        }
        row.confirmationLabel.text = message;
        row.confirmationLabel.visible = true;
    }

    _updateActionRow(action, id, message = '') {
        const row = this._actionRows.get(this._actionRowKey(action, id));
        if (!row)
            return;
        const entry = action === 'mount' || action === 'unmount' || action === 'open'
            ? this._data.mounts.find(item => item.id === id)
            : action.includes('bisync') ? (this._data.bisyncs || []).find(item => item.id === id)
                : action.includes('pipeline') ? (this._data.pipelines || []).find(item => item.id === id)
                    : this._data.tasks.find(item => item.id === id);
        if (!entry)
            return;
        const isMount = ['mount', 'unmount', 'open'].includes(action);
        const isBisync = action.includes('bisync');
        const isPipeline = action.includes('pipeline');
        if (isMount)
            row.titleLabel.text = entry.mounted ? `${entry.label} · Mounted` : `${entry.label} · ${entry.status}`;
        else if (isBisync)
            row.titleLabel.text = `${entry.name} · BISYNC · ${entry.status}`;
        else if (isPipeline)
            row.titleLabel.text = `${entry.name} · PIPELINE · ${entry.status}`;
        else
            row.titleLabel.text = `${entry.name} · ${entry.action.toUpperCase()} · ${entry.status}`;

        const liveKeys = isMount ? [`mount:${id}:stats`, `mount:${id}:uploads`]
            : isBisync ? [`bisync:${id}:0`, `bisync:${id}:1`]
                : !isPipeline ? [`task:${id}:0`, `task:${id}:1`] : [];
        for (const key of liveKeys)
            this._liveLabels.delete(key);
        let lines = [];
        if (isMount) {
            if (entry.mounted) {
                lines = [this._mountStatsLine(entry), this._mountUploadsLine(entry)];
                this._liveLabels.set(`mount:${id}:stats`, row.runtimeLabels[0]);
                this._liveLabels.set(`mount:${id}:uploads`, row.runtimeLabels[1]);
            } else if (entry.status === 'Starting') {
                lines = ['Starting mount…'];
            }
        } else if (isBisync && entry.running) {
            lines = [entry.status === 'Starting' ? 'Starting Bisync…' : 'Bisync running'];
            if (entry.status !== 'Starting') {
                const progress = transferProgress(entry.stats);
                lines.push(...progress);
                this._liveLabels.set(`bisync:${id}:0`, row.runtimeLabels[1]);
                this._liveLabels.set(`bisync:${id}:1`, row.runtimeLabels[2]);
            }
        } else if (!isPipeline && entry.running) {
            const index = entry.destination ? ` ${entry.destination}/${entry.total}` : '';
            lines = [entry.status === 'Starting' ? 'Starting transfer…'
                : `Copy/sync destination${index || ' ?'}`];
            if (entry.status !== 'Starting') {
                lines.push(...transferProgress(entry.stats));
                this._liveLabels.set(`task:${id}:0`, row.runtimeLabels[1]);
                this._liveLabels.set(`task:${id}:1`, row.runtimeLabels[2]);
            }
        } else if (isPipeline && entry.running) {
            lines = [entry.currentStepName
                ? `Running step ${entry.step}/${entry.total} · ${entry.currentStepName}`
                : `Running · step ${entry.step || 0}/${entry.total || entry.steps.length}`];
        }
        row.runtimeLabels.forEach((label, index) => {
            label.visible = index < lines.length;
            if (index < lines.length)
                label.text = lines[index];
        });
        const history = entry.history || [];
        const feedback = entry.running || (isMount && entry.mounted) ? ''
            : history.length ? recentRun(history[0], 'Last').summary : message;
        row.confirmationLabel.text = feedback;
        row.confirmationLabel.visible = Boolean(feedback);

        const visibleActions = isMount
            ? new Set(entry.mounted ? ['open', 'unmount'] : ['mount'])
            : isBisync ? new Set(entry.running ? ['stop-bisync'] : ['run-bisync', 'resync-bisync'])
                : isPipeline ? new Set(entry.running ? ['stop-pipeline'] : ['run-pipeline'])
                    : new Set(entry.running ? ['stop'] : ['run', 'reverse']);
        for (const {control, button} of row.buttons) {
            if (!control.actionKey)
                continue;
            const visible = visibleActions.has(control.actionKey);
            button.visible = visible;
            if (!visible)
                continue;
            const label = {
                mount: entry.status === 'Starting' ? 'Starting…' : 'Mount',
                open: 'Open in Files', unmount: 'Unmount',
                stop: 'Stop', run: 'Run', reverse: 'Reverse',
                'stop-bisync': 'Stop', 'run-bisync': 'Run', 'resync-bisync': 'Resync',
                'stop-pipeline': 'Stop', 'run-pipeline': 'Run',
            }[control.actionKey];
            if (label && !control.icon)
                button.label = label;
            button.accessible_name = control.name || label || control.actionKey;
            button.remove_style_class_name('rclone-button-primary');
            button.remove_style_class_name('rclone-button-danger');
            if (control.kind)
                button.add_style_class_name(`rclone-button-${control.kind}`);
            const enabled = control.enabled !== false && !this._busy;
            button.reactive = enabled;
            button.can_focus = enabled;
            button.opacity = enabled ? 255 : 128;
        }
    }

    _updateSnapshotRows(action = '', id = '', message = '') {
        for (const mount of this._data.mounts || []) {
            const isTarget = id === mount.id && ['mount', 'unmount', 'open'].includes(action);
            this._updateActionRow(isTarget ? action : 'mount', mount.id, isTarget ? message : '');
        }
        for (const task of this._data.tasks || []) {
            const isTarget = id === task.id && ['stop', 'run', 'reverse'].includes(action);
            this._updateActionRow(isTarget ? action : 'run', task.id, isTarget ? message : '');
        }
        for (const item of this._data.bisyncs || []) {
            const isTarget = id === item.id && action.includes('bisync');
            this._updateActionRow(isTarget ? action : 'run-bisync', item.id, isTarget ? message : '');
        }
        for (const pipeline of this._data.pipelines || []) {
            const isTarget = id === pipeline.id && action.includes('pipeline');
            this._updateActionRow(isTarget ? action : 'run-pipeline', pipeline.id, isTarget ? message : '');
        }
    }

    _updateLiveStats() {
        for (const mount of this._data.mounts || []) {
            if (!mount.mounted)
                continue;
            const stats = this._liveLabels.get(`mount:${mount.id}:stats`);
            const uploads = this._liveLabels.get(`mount:${mount.id}:uploads`);
            if (stats)
                stats.text = this._mountStatsLine(mount);
            if (uploads)
                uploads.text = this._mountUploadsLine(mount);
        }
        for (const task of this._data.tasks || []) {
            if (!task.running || task.status === 'Starting')
                continue;
            transferProgress(task.stats).forEach((line, index) => {
                const label = this._liveLabels.get(`task:${task.id}:${index}`);
                if (label)
                    label.text = line;
            });
        }
        for (const item of this._data.bisyncs || []) {
            if (!item.running || item.status === 'Starting')
                continue;
            transferProgress(item.stats).forEach((line, index) => {
                const label = this._liveLabels.get(`bisync:${item.id}:${index}`);
                if (label)
                    label.text = line;
            });
        }
    }

    async _refresh() {
        if (this._stopped)
            return;
        if (this._refreshing) {
            this._refreshAgain = true;
            return;
        }
        this._refreshing = true;
        try {
            const previousSignature = this._currentRenderSignature();
            const data = await backend(this._backend, '--config-dir', this._settings.get_string('config-dir'), 'snapshot');
            if (this._stopped)
                return;
            this._data = data;
            if (this._waitMount) {
                const mount = data.mounts.find(entry => entry.id === this._waitMount);
                this._clearSamples = mount?.mounted && mount.uploads?.state === 'clear'
                    ? this._clearSamples + 1 : 0;
                if (!mount?.mounted)
                    this._waitMount = null;
            }
            this._updateIndicator();
            this._updateTabLabels();
            if (this._menuOpen) {
                if (previousSignature !== this._currentRenderSignature()) {
                    if (this._deferRedrawUntilClose && this._actionInFlight)
                        this._updateSnapshotRows(this._actionInFlight.action, this._actionInFlight.id,
                            this._actionInFlight.message);
                    else if (this._deferRedrawUntilClose)
                        this._updateLiveStats();
                    else
                        this._draw();
                } else
                    this._updateLiveStats();
            }
        } catch (error) {
            if (!this._stopped) {
                const previousSignature = this._currentRenderSignature();
                this._message = `Status unavailable: ${error.message}`;
                if (this._menuOpen) {
                    if (previousSignature !== this._currentRenderSignature()) {
                        if (this._deferRedrawUntilClose && this._actionInFlight)
                            this._updateSnapshotRows(this._actionInFlight.action, this._actionInFlight.id,
                                this._actionInFlight.message);
                        else if (this._deferRedrawUntilClose)
                            this._updateLiveStats();
                        else
                            this._draw();
                    } else
                        this._updateLiveStats();
                }
            }
        } finally {
            this._refreshing = false;
            if (this._refreshAgain && !this._stopped) {
                this._refreshAgain = false;
                this._refresh();
            }
        }
    }

    _updateIndicator() {
        const mounted = this._data.mounts.filter(mount => mount.mounted).length;
        // Include active task services without a saved definition in the count.
        const running = this._data.activeTaskUnits.filter(unit =>
            !unit.startsWith('noctalia-rclone-pipeline-')).length;
        const counts = [];
        if (mounted > 0)
            counts.push(`${mounted}M`);
        if (running > 0)
            counts.push(`${running}T`);
        this._activity.text = counts.join(' ');
        this._activity.visible = running > 0 || mounted > 0;
        this._activity.remove_style_class_name('rclone-mounted');
        this._activity.remove_style_class_name('rclone-transfer');
        if (running > 0)
            this._activity.add_style_class_name('rclone-transfer');
        else if (mounted > 0)
            this._activity.add_style_class_name('rclone-mounted');
        this._icon.icon_name = running
            ? 'network-transmit-receive-symbolic'
            : 'folder-remote-symbolic';
        this.accessible_name = `Rclone Manager: ${mounted} mounted, ${running} transfers running`;
    }

    _updateTabLabels() {
        if (!this._tabButtons)
            return;
        const mounts = this._data.mounts || [];
        const tasks = this._data.tasks || [];
        const bisyncs = this._data.bisyncs || [];
        const mounted = mounts.filter(item => item.mounted).length;
        const running = tasks.filter(item => item.running).length + bisyncs.filter(item => item.running).length;
        this._tabButtons.get('mounts').label = `Mounts · ${mounted}/${mounts.length}`;
        this._tabButtons.get('tasks').label = `Tasks · ${tasks.length + bisyncs.length}${running ? ` (${running} running)` : ''}`;
    }

    async _action(action, id) {
        if (this._busy)
            return;
        this._deferRedrawUntilClose = this._menuOpen;
        this._actionInFlight = this._menuOpen ? {action, id, message: 'Working…'} : null;
        this._busy = true;
        for (const row of this._actionRows.values()) {
            for (const {control, button} of row.buttons) {
                if (!control.actionKey)
                    continue;
                button.reactive = false;
                button.can_focus = false;
                button.opacity = 128;
            }
        }
        if (action === 'unmount')
            this._waitMount = null;
        this._pending = null;
        this._message = 'Working…';
        this._setActionFeedback(action, id, 'Working…', true);
        try {
            const result = await backend(this._backend, '--config-dir', this._settings.get_string('config-dir'), action, id);
            if (this._stopped)
                return;
            this._message = result.message || 'Done';
        } catch (error) {
            if (this._stopped)
                return;
            this._message = error.message;
        }
        this._busy = false;
        await this._refresh();
        const activeRowKey = this._actionRowKey(action, id);
        for (const [rowKey, row] of this._actionRows) {
            if (rowKey === activeRowKey)
                continue;
            for (const {control, button} of row.buttons) {
                if (!control.actionKey)
                    continue;
                const enabled = control.enabled !== false;
                button.reactive = enabled;
                button.can_focus = enabled;
                button.opacity = enabled ? 255 : 128;
            }
        }
        if (!this._stopped && this._menuOpen && this._deferRedrawUntilClose) {
            this._actionInFlight = {action, id, message: this._message || 'Done'};
            this._updateSnapshotRows(action, id, this._message || 'Done');
        }
        else if (!this._stopped)
            this._draw();
    }

    _item(text, callback, sensitive = true, parent = null) {
        const item = new PopupMenu.PopupMenuItem(text);
        item.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        item.setSensitive(sensitive);
        if (callback)
            item.connect('activate', callback);
        if (parent)
            parent.add_child(item);
        else
            this.menu.addMenuItem(item);
    }

    _row(title, subtitle, controls, parent = null, key = null) {
        // PopupMenu.removeAll() destroys its menu item actors. Never cache or
        // reparent row actors across a redraw: mutating a destroyed St.Label
        // from a later refresh crashes GNOME Shell (and affects both mounts
        // and tasks, which share this renderer).
        const row = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'rclone-row-text',
        });
        const titleLabel = new St.Label({text: title, x_expand: true});
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(titleLabel);
        for (const line of Array.isArray(subtitle) ? subtitle : subtitle ? [subtitle] : []) {
            const subtitleLabel = new St.Label({text: typeof line === 'string' ? line : line.text,
                x_expand: true, style_class: 'dim-label'});
            subtitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(subtitleLabel);
            if (line?.liveKey)
                this._liveLabels.set(line.liveKey, subtitleLabel);
        }
        const runtimeLabels = Array.from({length: 4}, () => {
            const label = new St.Label({text: '', x_expand: true, visible: false, style_class: 'dim-label'});
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(label);
            return label;
        });
        const confirmationLabel = new St.Label({text: '', x_expand: true, visible: false,
            style_class: 'dim-label'});
        confirmationLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(confirmationLabel);
        row.add_child(text);
        const rowButtons = [];
        for (const control of controls) {
            const button = new St.Button({
                style_class: `rclone-row-button${control.icon ? ' rclone-icon-button' : ''}${control.kind ? ` rclone-button-${control.kind}` : ''}`,
                ...(control.icon ? {} : {label: control.label}),
                visible: control.visible !== false,
                reactive: control.enabled !== false && !this._busy,
                can_focus: control.enabled !== false && !this._busy,
                accessible_name: control.name || control.label,
                // PopupBaseMenuItem's horizontal layout otherwise allocates the
                // full row height to every child, stretching buttons beside
                // multi-line bisync details.
                y_expand: false,
                y_align: Clutter.ActorAlign.CENTER,
            });
            button.set_height(22);
            button.set_style('min-height: 22px; padding-top: 0px; padding-bottom: 0px;');
            if (control.icon)
                button.set_child(new St.Icon({icon_name: control.icon, style_class: 'popup-menu-icon'}));
            if (control.enabled !== false && !this._busy)
                button.connect('clicked', control.activate);
            else
                button.opacity = 128;
            row.add_child(button);
            rowButtons.push({control, button});
        }
        if (key && rowButtons.some(({control}) => control.actionKey))
            this._actionRows.set(key, {row, text, titleLabel, confirmationLabel,
                runtimeLabels, buttons: rowButtons});
        if (parent) {
            parent.add_child(row);
        } else if (!parent) {
            this.menu.addMenuItem(row);
        }
        return row;
    }

    _tabs(mounts, tasks, bisyncs) {
        const row = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._tabButtons = new Map();
        const mounted = mounts.filter(mount => mount.mounted).length;
        const totalTasks = tasks.length + bisyncs.length;
        const running = tasks.filter(task => task.running).length + bisyncs.filter(item => item.running).length;
        for (const [tab, label] of [
            ['mounts', `Mounts · ${mounted}/${mounts.length}`],
            ['tasks', `Tasks · ${totalTasks}${running ? ` (${running} running)` : ''}`],
        ]) {
            const button = new St.Button({
                label,
                style_class: 'rclone-tab',
                x_expand: true,
                can_focus: true,
                // Selection belongs to the current page, not to individual clicks.
                toggle_mode: false,
                checked: this._tab === tab,
            });
            button.connect('clicked', () => {
                if (this._tab === tab)
                    return;
                this._tab = tab;
                this._settings.set_string('last-tab', tab);
                this._pending = null;
                this._message = '';
                this._draw();
            });
            this._tabButtons.set(tab, button);
            row.add_child(button);
        }
        this.menu.addMenuItem(row);
    }

    _confirm(action, id) {
        if (this._pending?.action === action && this._pending.id === id) {
            this._action(action, id);
        } else {
            this._pending = {action, id};
            this._message = '';
            const row = this._actionRows.get(this._actionRowKey(action, id));
            const family = action.includes('bisync') ? 'bisync'
                : action.includes('pipeline') ? 'pipeline' : 'task';
            const entry = family === 'task' ? this._data.tasks.find(item => item.id === id)
                : family === 'bisync' ? (this._data.bisyncs || []).find(item => item.id === id)
                    : (this._data.pipelines || []).find(item => item.id === id);
            const buttonData = row?.buttons.find(({control}) => control.actionKey === action);
            if (!row || !entry || !buttonData) {
                this._draw();
                return;
            }
            let confirmLabel = 'Confirm';
            if (action === 'run')
                confirmLabel = `Confirm ${entry.action.toUpperCase()}`;
            else if (action === 'reverse')
                confirmLabel = entry.action === 'sync' ? 'Confirm Reverse Sync' : 'Confirm Reverse';
            else if (action === 'resync-bisync')
                confirmLabel = 'Confirm Resync';
            else if (action === 'run-bisync' || action === 'run-pipeline')
                confirmLabel = 'Confirm Run';
            else if (action.startsWith('stop-') || action === 'stop')
                confirmLabel = 'Confirm Stop';
            buttonData.button.label = confirmLabel;
            buttonData.button.accessible_name = buttonData.button.label;
            if ((action === 'reverse' && entry.action === 'sync') || action === 'resync-bisync')
                buttonData.button.add_style_class_name('rclone-button-danger');
            const warnings = {
                run: entry.action === 'sync'
                    ? 'Sync can delete destination-only files. Confirm to proceed.'
                    : 'Confirm this manual copy.',
                reverse: entry.action === 'sync'
                    ? 'Reverse Sync swaps source and destination; it can delete files at the new destination. Confirm to proceed.'
                    : 'Reverse swaps source and destination for this run.',
                stop: 'Stop this transfer? Incomplete files may remain.',
                'run-bisync': 'Bisync needs a saved baseline and propagates changes and deletions both ways. Use Resync for first setup. Confirm to proceed.',
                'resync-bisync': `Resync resets the baseline and may restore deleted files; ${entry.resyncMode} is preferred for conflicts. Review both folders before confirming.`,
                'stop-bisync': 'Confirm stopping; Bisync will receive a graceful interrupt.',
                'run-pipeline': 'This runs the listed tasks in order and stops at the first failure. Sync can delete destination-only files; Bisync changes propagate both ways. Confirm to proceed.',
                'stop-pipeline': 'Confirm stopping the pipeline and its current task.',
            };
            row.confirmationLabel.text = warnings[action] || 'Confirm this action.';
            row.confirmationLabel.visible = true;
        }
    }

    _waitForUnmount(id) {
        this._waitMount = id;
        this._clearSamples = 0;
        this._message = 'Waiting for uploads. Stop writing to this mount; you can cancel here.';
        this._draw();
        this._refresh();
    }

    _draw() {
        if (this._stopped)
            return;
        if (this._contentScrollView && this._contentScrollTab)
            this._scrollPositions[this._contentScrollTab] = this._contentScrollView.vadjustment.value;
        this._contentScrollView = null;
        this._contentScrollTab = null;
        this._contentScrollList = null;
        this._liveLabels = new Map();
        this._actionRows = new Map();
        this.menu.removeAll();
        this.menu.actor.set_width(MENU_WIDTH);
        const {mounts, tasks, bisyncs = [], pipelines = []} = this._data;
        this._tabs(mounts, tasks, bisyncs);
        const monitorHeight = Main.layoutManager.primaryMonitor?.height || 900;
        const scrollHeight = Math.max(180, Math.min(560, Math.floor(monitorHeight * 0.52)));
        const scrollList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            x_expand: true});
        const scrollView = new St.ScrollView({style_class: 'rclone-content-scroll',
            x_expand: true});
        scrollView.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        scrollView.set_style(`max-height: ${scrollHeight}px;`);
        scrollView.set_child(scrollList);
        const scrollTab = this._tab;
        const adjustment = scrollView.vadjustment;
        this._contentScrollView = scrollView;
        this._contentScrollTab = scrollTab;
        adjustment.connect('notify::value', () => {
            if (this._contentScrollView === scrollView)
                this._scrollPositions[scrollTab] = adjustment.value;
        });
        const savedPosition = this._scrollPositions[scrollTab] || 0;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._contentScrollView === scrollView)
                adjustment.value = Math.min(savedPosition, Math.max(0, adjustment.upper - adjustment.page_size));
            return GLib.SOURCE_REMOVE;
        });
        const scrollRow = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        scrollRow.add_child(scrollView);
        this.menu.addMenuItem(scrollRow);
        this._contentScrollList = scrollList;
        if (this._tab === 'mounts') {
            if (!mounts.length)
                this._item('No entries · add one in Preferences', null, false, scrollList);
            for (const mount of mounts) {
                let details = mount.mounted
                    ? this._liveLine(`mount:${mount.id}:stats`, this._mountStatsLine(mount))
                    : mount.status === 'Starting' ? 'Starting…' : null;
                if (mount.mounted) {
                    details = [details, this._liveLine(`mount:${mount.id}:uploads`,
                        this._mountUploadsLine(mount))];
                }
                const controls = [
                    {label: mount.status === 'Starting' ? 'Starting…' : 'Mount', kind: 'primary',
                        actionKey: 'mount', visible: !mount.mounted,
                        enabled: mount.status !== 'Starting',
                        activate: () => this._action('mount', mount.id)},
                    {icon: 'folder-open-symbolic', name: `Open ${mount.label} in Files`,
                        actionKey: 'open', visible: mount.mounted,
                        activate: () => this._action('open', mount.id)},
                    {label: this._waitMount === mount.id
                        ? this._clearSamples >= 2 ? 'Unmount now' : 'Waiting…' : 'Unmount',
                    enabled: this._waitMount !== mount.id || this._clearSamples >= 2,
                    actionKey: 'unmount', visible: mount.mounted,
                    activate: () => this._waitMount === mount.id
                        ? this._action('unmount', mount.id) : this._waitForUnmount(mount.id)},
                    ...(this._waitMount === mount.id
                        ? [{label: 'Cancel', activate: () => {
                            this._waitMount = null;
                            this._message = 'Unmount request cancelled; mount still running.';
                            this._draw();
                        }}] : []),
                ];
                this._row(mount.label, details, controls, scrollList, `mount:${mount.id}`);
            }
        } else {
            if (!tasks.length && !bisyncs.length && !pipelines.length)
                this._item('No tasks · add one in Preferences', null, false, scrollList);
            const orderedTasks = [
                ...tasks.map(item => ({...item, entryType: 'task'})),
                ...bisyncs.map(item => ({...item, entryType: 'bisync'})),
            ].sort((left, right) => (left.order || 0) - (right.order || 0));
            for (const ordered of orderedTasks) {
                if (ordered.entryType === 'task') {
                    const task = ordered;
                    const controls = [];
                    const details = [];
                    details.push(directionLabel(task.direction));
                    if (task.schedule) {
                        const when = task.schedule.frequency === 'daily'
                            ? `Daily at ${task.schedule.time}`
                            : `${task.schedule.weekday[0].toUpperCase()}${task.schedule.weekday.slice(1)} at ${task.schedule.time}`;
                        details.push(`Scheduled · ${when} local time`);
                    }
                    const history = task.history || [];
                    if (task.running) {
                        const index = task.destination ? ` ${task.destination}/${task.total}` : '';
                        details.push(task.status === 'Starting' ? 'Starting transfer…'
                            : `Copy/sync destination${index || ' ?'}`);
                        if (task.status !== 'Starting')
                            details.push(...transferProgress(task.stats).map((text, line) =>
                                this._liveLine(`task:${task.id}:${line}`, text)));
                        const stopping = this._pending?.action === 'stop' && this._pending.id === task.id;
                        if (stopping)
                            details[0] = 'Stop this transfer? Incomplete files may remain.';
                    } else {
                        const running = this._pending?.action === 'run' && this._pending.id === task.id;
                        const reversed = this._pending?.action === 'reverse' && this._pending.id === task.id;
                        if (running || reversed) {
                            if (task.action === 'sync')
                                details.push(reversed
                                    ? 'Reverse Sync swaps source and destination; it can delete files at the new destination. Confirm to proceed.'
                                    : 'Sync can delete destination-only files. Confirm to proceed.');
                            else
                                details.push(reversed ? 'Reverse swaps source and destination for this run.'
                                    : 'Confirm this manual copy.');
                        }
                    }
                    const running = task.running;
                    const stopping = this._pending?.action === 'stop' && this._pending.id === task.id;
                    const runPending = this._pending?.action === 'run' && this._pending.id === task.id;
                    const reversePending = this._pending?.action === 'reverse' && this._pending.id === task.id;
                    controls.push({label: stopping ? 'Confirm Stop' : task.status === 'Starting' ? 'Starting…' : 'Stop',
                        kind: 'danger', actionKey: 'stop', visible: running,
                        activate: () => this._confirm('stop', task.id)});
                    controls.push({label: runPending ? `Confirm ${task.action.toUpperCase()}` : 'Run',
                        kind: 'primary', actionKey: 'run', visible: !running,
                        activate: () => this._confirm('run', task.id)});
                    controls.push({label: reversePending
                        ? task.action === 'sync' ? 'Confirm Reverse Sync' : 'Confirm Reverse' : 'Reverse',
                        kind: reversePending && task.action === 'sync' ? 'danger' : undefined,
                        enabled: task.destinations === 1,
                        name: task.destinations === 1 ? 'Reverse source and destination'
                            : 'Reverse requires a single destination',
                        actionKey: 'reverse', visible: !running,
                        activate: () => this._confirm('reverse', task.id)});
                    if (!task.running && task.status === 'Failed' && !history.length)
                        details.push(task.exitCode !== null && task.exitCode !== undefined
                            ? `Copy/sync failed at ${task.destination || '?'}/${task.total || task.destinations} (exit ${task.exitCode})${task.log ? ' · Log available' : ''}`
                            : `Copy/sync failed: ${task.failure || 'see service journal'}${task.log ? ' · Log available' : ''}`);
                    if (history.length) {
                        const latest = recentRun(history[0], 'Last');
                        details.push(latest.summary);
                        if (!task.running && this._pending?.id !== task.id && latest.info)
                            details.push(latest.info);
                        if (history.length > 1)
                            details.push(recentRun(history[1], 'Before').summary);
                    } else if (!task.running && task.status === 'Ready') {
                        details.push('Never run');
                    }
                    this._row(`${task.name} · ${task.action.toUpperCase()} · ${task.status}`, details, controls,
                        scrollList, `task:${task.id}`);
                } else {
                    const item = ordered;
                    const controls = [];
                    const details = [`Path 1: ${item.path1}`, `Path 2: ${item.path2}`];
                    if (item.schedule) {
                        const when = item.schedule.frequency === 'daily'
                            ? `Daily at ${item.schedule.time}`
                            : `${item.schedule.weekday[0].toUpperCase()}${item.schedule.weekday.slice(1)} at ${item.schedule.time}`;
                        details.push(`Scheduled · ${when} local time`);
                    }
                    const history = item.history || [];
                    if (item.running) {
                        details.push(item.status === 'Starting' ? 'Starting Bisync…' : 'Bisync running');
                        if (item.status !== 'Starting')
                            details.push(...transferProgress(item.stats).map((text, line) =>
                                this._liveLine(`bisync:${item.id}:${line}`, text)));
                        const stopping = this._pending?.action === 'stop-bisync' && this._pending.id === item.id;
                        if (stopping)
                            details.push('Confirm stopping; Bisync will receive a graceful interrupt.');
                    } else {
                        const running = this._pending?.action === 'run-bisync' && this._pending.id === item.id;
                        const resync = this._pending?.action === 'resync-bisync' && this._pending.id === item.id;
                        if (running)
                            details.push('Bisync needs a saved baseline and propagates changes and deletions both ways. Use Resync for first setup. Confirm to proceed.');
                        if (resync)
                            details.push(`Resync resets the baseline and may restore deleted files; ${item.resyncMode} is preferred for conflicts. Review both folders before confirming.`);
                    }
                    const runPending = this._pending?.action === 'run-bisync' && this._pending.id === item.id;
                    const resyncPending = this._pending?.action === 'resync-bisync' && this._pending.id === item.id;
                    const stopping = this._pending?.action === 'stop-bisync' && this._pending.id === item.id;
                    controls.push({label: stopping ? 'Confirm Stop' : 'Stop', kind: 'danger',
                        actionKey: 'stop-bisync', visible: item.running,
                        activate: () => this._confirm('stop-bisync', item.id)});
                    controls.push({label: runPending ? 'Confirm Run' : 'Run', kind: 'primary',
                        actionKey: 'run-bisync', visible: !item.running,
                        activate: () => this._confirm('run-bisync', item.id)});
                    controls.push({label: resyncPending ? 'Confirm Resync' : 'Resync',
                        kind: resyncPending ? 'danger' : undefined,
                        actionKey: 'resync-bisync', visible: !item.running,
                        activate: () => this._confirm('resync-bisync', item.id)});
                    if (!item.running && item.status === 'Failed') {
                        if (item.exitCode === 7) {
                            details.push('Bisync aborted critically; inspect its log and review both folders before resyncing.');
                        } else if (!history.length) {
                            details.push(item.exitCode !== null && item.exitCode !== undefined
                                ? `Bisync failed (exit ${item.exitCode})${item.log ? ' · Log available' : ''}`
                                : `Bisync failed: ${item.failure || 'see service journal'}${item.log ? ' · Log available' : ''}`);
                        }
                    }
                    if (history.length) {
                        details.push(recentRun(history[0], 'Last').summary);
                        if (recentRun(history[0], 'Last').info)
                            details.push(recentRun(history[0], 'Last').info);
                        if (history.length > 1)
                            details.push(recentRun(history[1], 'Before').summary);
                    } else if (!item.running && item.status === 'Ready') {
                        details.push(`Resync preference: ${item.resyncMode}`);
                    }
                    this._row(`${item.name} · BISYNC · ${item.status}`, details, controls,
                        scrollList, `bisync:${item.id}`);
                }
            }
            if (pipelines.length)
                this._item('Pipelines', null, false, scrollList);
            for (const pipeline of pipelines) {
                const controls = [];
                const details = [];
                if (pipeline.schedule) {
                    const when = pipeline.schedule.frequency === 'daily'
                        ? `Daily at ${pipeline.schedule.time}`
                        : `${pipeline.schedule.weekday[0].toUpperCase()}${pipeline.schedule.weekday.slice(1)} at ${pipeline.schedule.time}`;
                    details.push(`Scheduled · ${when} local time`);
                }
                if (pipeline.running) {
                    details.push(pipeline.currentStepName
                        ? `Running step ${pipeline.step}/${pipeline.total} · ${pipeline.currentStepName}`
                        : `Running · step ${pipeline.step || 0}/${pipeline.total || pipeline.steps.length}`);
                    const stopping = this._pending?.action === 'stop-pipeline' && this._pending.id === pipeline.id;
                    if (stopping)
                        details.push('Confirm stopping the pipeline and its current task.');
                } else {
                    const running = this._pending?.action === 'run-pipeline' && this._pending.id === pipeline.id;
                    if (running)
                        details.push('This runs the listed tasks in order and stops on the first failure. Sync can delete destination-only files; Bisync changes propagate both ways. Confirm to proceed.');
                }
                const running = pipeline.running;
                const runPending = this._pending?.action === 'run-pipeline' && this._pending.id === pipeline.id;
                const stopping = this._pending?.action === 'stop-pipeline' && this._pending.id === pipeline.id;
                controls.push({label: stopping ? 'Confirm Stop' : 'Stop', kind: 'danger',
                    actionKey: 'stop-pipeline', visible: running,
                    activate: () => this._confirm('stop-pipeline', pipeline.id)});
                controls.push({label: runPending ? 'Confirm Run' : 'Run', kind: 'primary',
                    actionKey: 'run-pipeline', visible: !running,
                    activate: () => this._confirm('run-pipeline', pipeline.id)});
                const history = pipeline.history || [];
                if (history.length)
                    details.push(recentRun(history[0], 'Last').summary);
                if (pipeline.failure)
                    details.push(pipeline.failure);
                this._row(`${pipeline.name} · PIPELINE · ${pipeline.status}`, details, controls,
                    scrollList, `pipeline:${pipeline.id}`);
            }
        }
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        if (this._message)
            this._item(this._message, null, false);
        this._row('', null, [
            {label: 'Preferences…', activate: () => this._extension.openPreferences()},
            {icon: 'view-refresh-symbolic', name: 'Refresh status', activate: () => this._refresh()},
        ]);
        this._renderedSignature = this._currentRenderSignature();
    }

    destroy() {
        this._stopped = true;
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = 0;
        }
        super.destroy();
    }
});

export default class RcloneExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator.destroy();
        this._indicator = null;
    }
}

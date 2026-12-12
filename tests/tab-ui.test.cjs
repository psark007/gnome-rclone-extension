// Lightweight Shell-widget mock: verify tab switching without loading private definitions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class Actor {
    constructor(properties = {}) {
        Object.assign(this, properties);
        this.children = [];
        this.signals = {};
    }

    add_child(child) {
        this.children.push(child);
        child.parent = this;
    }

    remove_child(child) {
        this.children = this.children.filter(item => item !== child);
        child.parent = null;
    }

    get_parent() {
        return this.parent || null;
    }

    set_child(child) {
        this.children = [child];
    }

    connect(signal, callback) {
        this.signals[signal] = callback;
    }

    set_height(height) { this.height = height; }
    set_style(style) { this.style = style; }
    set_child(child) { this.children = [child]; }
    add_style_class_name(name) { this.styleClasses = [...(this.styleClasses || []), name]; }
    remove_style_class_name(name) {
        this.styleClasses = (this.styleClasses || []).filter(item => item !== name);
    }
}

class Button extends Actor {
    click() {
        // St.Button updates checked before emitting clicked in toggle mode.
        if (this.toggle_mode)
            this.checked = !this.checked;
        this.signals.clicked?.();
    }
}

class BoxLayout extends Actor {
    constructor(properties) {
        assert.ok(!Object.hasOwn(properties, 'vertical'), 'GNOME 51 St.BoxLayout has no vertical property');
        super(properties);
    }
}

class Label extends Actor {
    constructor(properties) {
        super(properties);
        this.clutter_text = {};
    }
}

class Adjustment {
    constructor() {
        this._value = 0;
        this.upper = 1000;
        this.page_size = 200;
        this.signals = {};
    }

    get value() { return this._value; }
    set value(value) {
        this._value = value;
        this.signals['notify::value']?.();
    }

    connect(signal, callback) { this.signals[signal] = callback; }
}

class ScrollView extends Actor {
    constructor(properties) {
        super(properties);
        this.vadjustment = new Adjustment();
    }

    set_policy(horizontal, vertical) { this.policy = [horizontal, vertical]; }
}

class PopupItem extends Actor {
    constructor(properties) {
        super(typeof properties === 'object' ? properties : {});
        this.label = new Label({text: typeof properties === 'string' ? properties : ''});
    }

    setSensitive(sensitive) {
        this.sensitive = sensitive;
    }
}

class Menu {
    constructor() {
        this.items = [];
        this.closeCount = 0;
        this.actor = {width: 0, set_width(width) { this.width = width; }};
    }

    removeAll() {
        this.items = [];
    }

    addMenuItem(item) {
        this.items.push(item);
    }

    close() { this.closeCount++; }
}

const source = fs.readFileSync(path.join(__dirname, '../rclone-manager@psark007.github.io/extension.js'), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default class RcloneExtension', 'class RcloneExtension');
const testTimers = new Map();
let nextTimerId = 1;
const context = {
    Clutter: {Orientation: {VERTICAL: 1}, ActorAlign: {CENTER: 0}},
    Extension: class {},
    Gio: {}, GLib: {PRIORITY_DEFAULT: 0, PRIORITY_DEFAULT_IDLE: 0,
        SOURCE_REMOVE: 0, SOURCE_CONTINUE: 1,
        idle_add(_priority, callback) { callback(); return 1; },
        timeout_add_seconds(_priority, seconds, callback) {
            const id = nextTimerId++;
            testTimers.set(id, {seconds, callback});
            return id;
        },
        Source: {remove(id) { testTimers.delete(id); }},
    },
    GObject: {registerClass: klass => klass},
    Pango: {EllipsizeMode: {END: 3}},
    St: {BoxLayout, Button, Icon: Actor, Label, ScrollView,
        PolicyType: {NEVER: 0, AUTOMATIC: 1}},
    Main: {layoutManager: {primaryMonitor: {height: 900}}},
    PanelMenu: {Button: class {}},
    PopupMenu: {PopupBaseMenuItem: PopupItem, PopupMenuItem: PopupItem,
        PopupSeparatorMenuItem: PopupItem},
};
vm.runInNewContext(`${source}\nglobalThis.IndicatorForTest = Indicator;`, context);

function indicator() {
    const instance = Object.create(context.IndicatorForTest.prototype);
    instance.menu = new Menu();
    instance._stopped = false;
    instance._busy = false;
    instance._pending = null;
    instance._tab = 'mounts';
    instance._message = '';
    instance._scrollPositions = {mounts: 0, tasks: 0};
    instance._contentScrollView = null;
    instance._contentScrollTab = null;
    instance._menuOpen = false;
    instance._renderedSignature = null;
    instance._refreshInterval = 0;
    instance._timer = 0;
    instance._settings = {set_string() {}};
    instance._data = {
        mounts: [{id: 'm1', label: 'Example mount', mounted: true, status: 'Mounted',
            stats: {speed: 0, bytes: 0, errors: 0}}],
        tasks: [{id: 't1', name: 'Example task', action: 'copy', direction: 'upload', status: 'Ready',
            destinations: 1, running: false}],
        activeTaskUnits: [],
    };
    instance._extension = {openPreferences() {}};
    return instance;
}

function labels(instance) {
    const result = [];
    const visit = actor => {
        if (!actor)
            return;
        if (typeof actor.text === 'string')
            result.push(actor.text);
        if (typeof actor.label === 'string')
            result.push(actor.label);
        else if (typeof actor.label?.text === 'string')
            result.push(actor.label.text);
        for (const child of actor.children || [])
            visit(child);
    };
    for (const item of instance.menu.items)
        visit(item);
    return result.filter(Boolean);
}

function contentRows(instance) {
    return instance._contentScrollList.children;
}

test('tabs show only their own compact rows and survive redraw', () => {
    const item = indicator();
    item._draw();
    const width = item.menu.actor.width;
    assert.equal(width, 480);
    assert.ok(labels(item).includes('Example mount'));
    assert.ok(!labels(item).some(label => label.includes('Example task')));
    const taskTab = item.menu.items[0].children[1];
    assert.equal(taskTab.style_class, 'rclone-tab');
    taskTab.signals.clicked();
    assert.equal(item._tab, 'tasks');
    assert.equal(item.menu.actor.width, width);
    assert.ok(labels(item).some(label => label.includes('Example task')));
    assert.ok(!labels(item).includes('Example mount'));
    item._draw(); // periodic status refresh
    assert.equal(item._tab, 'tasks');
    assert.equal(item.menu.items[0].children[1].checked, true);
});

test('switching tabs clears an unconfirmed task action', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._pending = {action: 'run', id: 't1'};
    item._draw();
    item.menu.items[0].children[0].signals.clicked();
    assert.equal(item._tab, 'mounts');
    assert.equal(item._pending, null);
});

test('task confirmation updates its row in place instead of rebuilding the popup', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._draw();
    const menuItems = item.menu.items;
    const taskRow = contentRows(item)[0];
    const runButton = item._actionRows.get('task:t1').buttons
        .find(({control}) => control.actionKey === 'run').button;

    runButton.click();

    assert.equal(item.menu.items, menuItems);
    assert.equal(contentRows(item)[0], taskRow);
    assert.equal(runButton.label, 'Confirm COPY');
    assert.equal(item._actionRows.get('task:t1').confirmationLabel.visible, true);
    assert.match(item._actionRows.get('task:t1').confirmationLabel.text, /manual copy/);
});

test('starting a task or mount leaves the popup open and its rows intact', async () => {
    const originalBackend = context.backend;
    context.backend = async (_path, _flag, _configDir, action) => {
        if (action !== 'snapshot')
            return {message: 'Started'};
        return {
            mounts: [{id: 'm1', label: 'Example mount', mounted: true, status: 'Mounted',
                stats: {speed: 0, bytes: 0, errors: 0}, uploads: {state: 'clear'}}],
            tasks: [{id: 't1', name: 'Example task', action: 'copy', direction: 'upload',
                status: 'Running', running: true, destinations: 1,
                stats: {bytes: 0, totalBytes: 100, speed: 1, errors: 0}}],
            bisyncs: [], pipelines: [], activeTaskUnits: [],
        };
    };
    try {
        for (const [action, tab, id] of [['run', 'tasks', 't1'], ['mount', 'mounts', 'm1']]) {
            const item = indicator();
            item._tab = tab;
            item._menuOpen = true;
            item._settings = {get_string: () => '/tmp/config'};
            item._updateIndicator = () => {};
            if (action === 'mount') {
                item._data.mounts[0].mounted = false;
                item._data.mounts[0].status = 'Off';
            }
            item._draw();
            const menuItems = item.menu.items;
            const row = contentRows(item)[0];

            await item._action(action, id);

            assert.equal(item.menu.closeCount, 0);
            assert.equal(item.menu.items, menuItems);
            assert.equal(contentRows(item)[0], row);
            const rowState = item._actionRows.get(`${tab === 'tasks' ? 'task' : 'mount'}:${id}`);
            if (action === 'run') {
                assert.match(rowState.titleLabel.text, /Running/);
                assert.equal(rowState.runtimeLabels[1].visible, true);
                assert.match(rowState.runtimeLabels[1].text, /0%/);
                assert.equal(rowState.buttons.find(({control}) => control.actionKey === 'run').button.visible, false);
                const stop = rowState.buttons.find(({control}) => control.actionKey === 'stop').button;
                assert.equal(stop.visible, true);
                assert.equal(stop.reactive, true);
            } else {
                assert.match(rowState.titleLabel.text, /Mounted/);
                assert.equal(rowState.buttons.find(({control}) => control.actionKey === 'mount').button.visible, false);
                assert.equal(rowState.buttons.find(({control}) => control.actionKey === 'unmount').button.visible, true);
            }
        }
    } finally {
        context.backend = originalBackend;
    }
});

test('pipeline snapshots refresh the active child task and current step in place', async () => {
    const originalBackend = context.backend;
    context.backend = async () => ({
        mounts: [],
        tasks: [{id: 't1', name: 'First step', action: 'copy', direction: 'upload',
            status: 'Completed', running: false, destinations: 1,
            history: [{status: 'Completed', finishedAt: '2026-12-09T10:00:00Z'}]},
        {id: 't2', name: 'Next step', action: 'sync', direction: 'upload',
            status: 'Running', running: true, destination: 1, total: 1, destinations: 1,
            stats: {bytes: 50, totalBytes: 100, speed: 10, errors: 0}}],
        bisyncs: [], activeTaskUnits: ['gnome-rclone-task-t2.service'],
        pipelines: [{id: 'p1', name: 'Weekly set', steps: [], running: true, status: 'Running',
            step: 2, total: 3, currentStepName: 'Next step'}],
    });
    try {
        const item = indicator();
        item._tab = 'tasks';
        item._menuOpen = true;
        item._deferRedrawUntilClose = true;
        item._actionInFlight = {action: 'run-pipeline', id: 'p1', message: 'Started'};
        item._settings = {get_string: () => '/tmp/config'};
        item._updateIndicator = () => {};
        item._data.tasks = [
            {id: 't1', name: 'First step', action: 'copy', direction: 'upload',
                status: 'Running', running: true, destinations: 1},
            {id: 't2', name: 'Next step', action: 'sync', direction: 'upload',
                status: 'Ready', running: false, destinations: 1},
        ];
        item._data.pipelines = [{id: 'p1', name: 'Weekly set', steps: [], running: false,
            status: 'Ready', step: 0, total: 3}];
        item._draw();
        const rows = contentRows(item);
        const taskRow = rows.find(row => row.children[0].children[0].text.includes('First step'));
        const pipelineRow = item._actionRows.get('pipeline:p1').row;

        await item._refresh();

        assert.equal(contentRows(item).find(row => row === taskRow), taskRow);
        assert.equal(item._actionRows.get('pipeline:p1').row, pipelineRow);
        assert.match(item._actionRows.get('task:t2').titleLabel.text, /Running/);
        assert.equal(item._actionRows.get('task:t2').buttons
            .find(({control}) => control.actionKey === 'stop').button.visible, true);
        assert.equal(item._actionRows.get('task:t2').runtimeLabels[1].visible, true);
        assert.match(item._actionRows.get('pipeline:p1').runtimeLabels[0].text, /2\/3 · Next step/);
    } finally {
        context.backend = originalBackend;
    }
});

test('long task labels ellipsize without changing the menu width', () => {
    const item = indicator();
    item._data.tasks[0].name = 'Long task '.repeat(60);
    item._tab = 'tasks';
    item._draw();
    assert.equal(item.menu.actor.width, 480);
    const taskRow = contentRows(item)[0];
    assert.equal(taskRow.children[0].children[0].clutter_text.ellipsize, 3);
    item._message = 'A very long status message '.repeat(50);
    item._draw();
    assert.equal(item.menu.actor.width, 480);
    assert.equal(item.menu.items[3].label.clutter_text.ellipsize, 3);
});

test('panel badge counts mounted entries and all running task units', () => {
    const item = indicator();
    item._activity = {text: '', visible: false, styleClasses: [],
        add_style_class_name(name) { this.styleClasses.push(name); },
        remove_style_class_name(name) { this.styleClasses = this.styleClasses.filter(item => item !== name); }};
    item._icon = {icon_name: 'folder-remote-symbolic'};
    item._data.activeTaskUnits = ['gnome-rclone-task-example.service', 'rclone-task-external.service'];
    item._updateIndicator();
    assert.equal(item._activity.text, '1M 2T');
    assert.equal(item._activity.visible, true);
    assert.equal(item._icon.icon_name, 'network-transmit-receive-symbolic');
    assert.equal(item.accessible_name, 'Rclone Manager: 1 mounted, 2 transfers running');
    item._data.mounts = [];
    item._data.activeTaskUnits = [];
    item._updateIndicator();
    assert.equal(item._activity.visible, false);
    assert.equal(item._icon.icon_name, 'folder-remote-symbolic');
});

test('a running task does not disable controls for another task', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._data.activeTaskUnits = ['gnome-rclone-task-other.service'];
    item._data.tasks.unshift({id: 'other', name: 'Other task', action: 'copy',
        status: 'Running', destinations: 1, running: true});
    item._draw();
    const taskRow = contentRows(item)[1];
    const buttons = taskRow.children.slice(1).filter(button => button.visible !== false);
    assert.deepEqual(buttons.map(button => button.label), ['Run', 'Reverse']);
    assert.ok(buttons.every(button => button.reactive && button.signals.clicked));
    assert.ok(!labels(item).some(label => label.includes('new runs are blocked')));
});

test('waiting to unmount is cancellable without invoking the backend', () => {
    const item = indicator();
    item._data.mounts[0].uploads = {state: 'pending', queued: 2, uploading: 1, failed: 0};
    let calls = 0;
    item._refresh = () => {};
    item._action = () => { calls++; };
    item._draw();
    item._actionRows.get('mount:m1').buttons
        .find(({control}) => control.actionKey === 'unmount').button.click(); // Arms a wait, not a detach
    assert.equal(item._waitMount, 'm1');
    assert.equal(calls, 0);
    const mountButtons = item._actionRows.get('mount:m1').buttons;
    assert.equal(mountButtons.find(({control}) => control.actionKey === 'unmount').button.reactive, false);
    const cancel = contentRows(item)[0].children.slice(1).find(button => button.label === 'Cancel');
    assert.ok(cancel);
    cancel.click();
    assert.equal(item._waitMount, null);
    assert.equal(calls, 0);
    item._waitForUnmount('m1');
    item._data.mounts[0].uploads = {state: 'clear', queued: 0, uploading: 0, failed: 0};
    item._clearSamples = 2;
    item._draw();
    item._actionRows.get('mount:m1').buttons
        .find(({control}) => control.actionKey === 'unmount').button.click();
    assert.equal(calls, 1);
});

test('failed tasks show the exit code while logs stay in preferences', () => {
    const item = indicator();
    item._tab = 'tasks';
    Object.assign(item._data.tasks[0], {status: 'Failed', exitCode: 7, log: '/private/log'});
    item._draw();
    assert.ok(labels(item).some(label => label.includes('exit 7')));
    assert.equal(contentRows(item)[0].children.at(-1).accessible_name, 'Reverse source and destination');
});

test('task rows show recent results and dates without widening the menu', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._data.tasks[0].history = [
        {status: 'Completed', startedAt: '2026-10-02T10:00:00Z',
            finishedAt: '2026-10-02T10:04:00Z', destination: 2, total: 2, reverse: true},
        {status: 'Failed', startedAt: '2026-10-01T09:00:00Z',
            finishedAt: '2026-10-01T09:01:00Z', destination: 1, total: 2, exitCode: 7},
    ];
    item._draw();
    const row = contentRows(item)[0];
    const lines = row.children[0].children.filter(label => label.visible !== false).map(label => label.text);
    assert.equal(lines.length, 5);
    assert.equal(lines[1], 'Upload');
    assert.match(lines[2], /Last: Succeeded/);
    assert.ok(lines[2].includes(new Date('2026-10-02T10:04:00Z').toLocaleString(undefined,
        {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})));
    assert.match(lines[3], /4m · reverse · 2\/2 destinations/);
    assert.match(lines[4], /Before: Failed \(exit 7\)/);
    assert.equal(item.menu.actor.width, 480);
    item._data.tasks[0].running = true;
    item._data.tasks[0].status = 'Running';
    item._data.tasks[0].destination = 1;
    item._data.tasks[0].total = 2;
    item._draw();
    const runningLines = contentRows(item)[0].children[0].children
        .filter(label => label.visible !== false).map(label => label.text);
    assert.equal(runningLines.length, 7);
    assert.equal(runningLines[1], 'Upload');
    assert.match(runningLines[2], /destination 1\/2/);
    assert.equal(runningLines[3], 'Progress unavailable');
    assert.equal(runningLines[4], 'Speed unavailable · check log');
    assert.match(runningLines[5], /Last: Succeeded/);
    assert.match(runningLines[6], /Before: Failed/);
});

test('new tasks show Never run instead of an invented result', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._draw();
    assert.ok(labels(item).includes('Never run'));
});

test('Copy/Sync and Bisync rows follow one shared saved order', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._data.tasks[0].order = 2;
    item._data.bisyncs = [{id: 'b1', name: 'Example Bisync', order: 1, status: 'Ready',
        path1: '/source', path2: '/backup', resyncMode: 'path1', running: false}];
    item._draw();
    assert.match(contentRows(item)[0].children[0].children[0].text, /Example Bisync/);
    assert.match(contentRows(item)[1].children[0].children[0].text, /Example task/);
});

test('mounts and tasks share the same height-limited scroll area', () => {
    const item = indicator();
    item._draw();
    const mountScroll = item.menu.items[1].children[0];
    assert.deepEqual(mountScroll.policy, [0, 1]);
    assert.match(mountScroll.style, /max-height: 468px/);
    assert.equal(contentRows(item).length, 1);
    item._tab = 'tasks';
    item._draw();
    const taskScroll = item.menu.items[1].children[0];
    assert.equal(taskScroll.style, mountScroll.style);
    assert.deepEqual(taskScroll.policy, mountScroll.policy);
    assert.equal(contentRows(item).length, 1);
});

test('scroll position survives refresh redraws and is remembered per tab', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._draw();
    item._contentScrollView.vadjustment.value = 230;
    item.menu.items[0].children[0].signals.clicked();
    assert.equal(item._tab, 'mounts');
    item._contentScrollView.vadjustment.value = 45;
    item._draw(); // periodic status refresh
    assert.equal(item._contentScrollView.vadjustment.value, 45);
    item.menu.items[0].children[1].signals.clicked();
    assert.equal(item._tab, 'tasks');
    assert.equal(item._contentScrollView.vadjustment.value, 230);
    item._draw(); // another periodic status refresh
    assert.equal(item._contentScrollView.vadjustment.value, 230);
});

test('live transfer progress updates in place without rebuilding the task row', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._data.tasks[0].running = true;
    item._data.tasks[0].status = 'Running';
    item._data.tasks[0].stats = {bytes: 1024, totalBytes: 4096, speed: 512, errors: 0, eta: 20};
    item._draw();
    const row = contentRows(item)[0];
    const signature = item._currentRenderSignature();

    item._data.tasks[0].stats = {bytes: 2048, totalBytes: 4096, speed: 1024, errors: 0, eta: 10};
    assert.equal(item._currentRenderSignature(), signature);
    item._updateLiveStats();

    assert.equal(contentRows(item)[0], row);
    const lines = row.children[0].children.filter(label => label.visible !== false).map(label => label.text);
    assert.match(lines[3], /50%/);
    assert.match(lines[4], /Speed 1.0 KiB\/s/);
    assert.match(lines[4], /ETA 10s/);
});

test('polling speeds up while the popup is open and refreshes on open', () => {
    const item = indicator();
    item._draw();
    let draws = 0;
    let refreshes = 0;
    const draw = item._draw.bind(item);
    item._draw = () => { draws++; draw(); };
    item._refresh = () => { refreshes++; };
    item._setMenuOpen(true);
    assert.equal([...testTimers.values()].at(-1).seconds, 5);
    assert.equal(refreshes, 1);
    assert.equal(draws, 0); // Snapshot is already what the menu displays.
    item._setMenuOpen(false);
    assert.equal([...testTimers.values()].at(-1).seconds, 30);
});

test('task and mount redraws create fresh actors instead of touching destroyed rows', () => {
    const item = indicator();
    item._tab = 'tasks';
    item._draw();
    const oldTaskRow = contentRows(item)[0];
    item._contentScrollView.vadjustment.value = 120;
    item._data.tasks[0].status = 'Running';
    item._data.tasks[0].running = true;
    item._data.tasks[0].stats = {bytes: 1024, totalBytes: 2048, speed: 512, errors: 0};
    item._draw();
    const taskRow = contentRows(item)[0];
    assert.notEqual(taskRow, oldTaskRow);
    assert.match(taskRow.children[0].children[0].text, /Running/);
    assert.equal(item._actionRows.get('task:t1').buttons
        .find(({control}) => control.actionKey === 'stop').button.visible, true);
    assert.match(oldTaskRow.children[0].children[0].text, /Ready/);
    assert.equal(item._contentScrollView.vadjustment.value, 120);

    item._tab = 'mounts';
    item._draw();
    const oldMountRow = contentRows(item)[0];
    item._data.mounts[0].mounted = false;
    item._draw();
    const mountRow = contentRows(item)[0];
    assert.notEqual(mountRow, oldMountRow);
    assert.equal(item._actionRows.get('mount:m1').buttons
        .find(({control}) => control.actionKey === 'mount').button.visible, true);
    assert.match(oldMountRow.children[0].children[0].text, /Example mount/);
});


test('clicking the active tab keeps it selected and preserves pending actions', () => {
    const item = indicator();
    for (const tab of ['mounts', 'tasks']) {
        item._tab = tab;
        const pending = {action: 'run', id: 't1'};
        item._pending = pending;
        item._message = 'Keep this message';
        item._draw();
        const tabs = item.menu.items[0].children;
        const selected = tabs[tab === 'mounts' ? 0 : 1];
        for (let count = 0; count < 3; count++) {
            selected.click();
            assert.equal(selected.checked, true);
            assert.equal(item._tab, tab);
            assert.equal(item._pending, pending);
            assert.equal(item._message, 'Keep this message');
            assert.equal(tabs[tab === 'mounts' ? 1 : 0].checked, false);
        }
        tabs[tab === 'mounts' ? 1 : 0].click();
        assert.equal(item._tab, tab === 'mounts' ? 'tasks' : 'mounts');
        assert.equal(item._pending, null);
        assert.equal(item.menu.items[0].children[tab === 'mounts' ? 1 : 0].checked, true);
    }
});

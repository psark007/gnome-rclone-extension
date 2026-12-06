#!/usr/bin/env python3
"""Rclone Manager controls for GNOME Shell."""

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from uuid import uuid4

CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "gnome-shell-rclone"
STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "gnome-shell-rclone"
CACHE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "gnome-shell-rclone" / "mounts"
FIRST_TASK_PORT = 5576
TASK_HISTORY_LIMIT = 5
RECOMMENDED_CACHE = {"mode": "full", "maxSize": "5G", "maxAge": "24h", "minFreeSpace": "10G"}
LOG_LIMIT = 1024 * 1024
LOG_TOTAL = 16 * 1024 * 1024
RC_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def configure_storage(config_dir):
    global CONFIG, STATE, CACHE
    CONFIG = Path(config_dir).expanduser()
    STATE = CONFIG / ".state"
    CACHE = CONFIG / ".cache" / "mounts"


def backend_command(operation, *args):
    return [sys.executable, str(Path(__file__).resolve()), "--config-dir", str(CONFIG), operation, *args]


class UserError(Exception):
    pass


def tool(name):
    executable = shutil.which(name)
    if not executable:
        raise UserError(f"Required tool is missing: {name}")
    return executable


def command(args, timeout=15, check=True):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise UserError("Command unavailable or timed out; check user service logs") from exc
    if check and result.returncode:
        # rclone and systemd errors can contain private paths. Do not return their output to Shell.
        raise UserError("Command failed; check the user service journal")
    return result


def read_list(name):
    path = CONFIG / f"{name}.json"
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
        if not isinstance(data, list):
            raise ValueError("not a list")
        return data
    except (OSError, ValueError) as exc:
        raise UserError(f"Invalid {name} definitions; refusing changes") from exc


def logging_enabled():
    path = CONFIG / "diagnostics.json"
    if not path.exists():
        return False
    try:
        value = json.loads(path.read_text())
        if type(value.get("logging")) is not bool:
            raise ValueError("invalid logging setting")
        return value["logging"]
    except (OSError, ValueError, AttributeError) as exc:
        raise UserError("Invalid diagnostics settings") from exc


def save_diagnostics(payload):
    if type(payload.get("logging")) is not bool:
        raise UserError("Diagnostic logging must be on or off")
    write_json(CONFIG / "diagnostics.json", {"logging": payload["logging"]})
    return {"message": "Logging setting saved; applies to new runs and mounts"}


def validate_cache(cache):
    if not isinstance(cache, dict) or set(cache) != set(RECOMMENDED_CACHE):
        raise UserError("Enter all caching settings")
    if cache["mode"] not in ("writes", "full"):
        raise UserError("Choose Writes only or Reads and writes")
    for key in ("maxSize", "minFreeSpace"):
        value = cache[key]
        if not isinstance(value, str) or not (value == "off" or re.fullmatch(r"[1-9][0-9]*[KMGT]", value)):
            raise UserError(f"Invalid {key}; use e.g. 5G or off")
        if value != "off" and int(value[:-1]) * 1024 ** ("KMGT".index(value[-1]) + 1) >= 2 ** 63:
            raise UserError(f"{key} is too large")
    if not isinstance(cache["maxAge"], str) or not re.fullmatch(r"[1-9][0-9]*[mhdw]", cache["maxAge"]):
        raise UserError("Invalid cache age; use e.g. 24h or 7d")
    if int(cache["maxAge"][:-1]) * {"m": 60, "h": 3600, "d": 86400, "w": 604800}[cache["maxAge"][-1]] > 36500 * 86400:
        raise UserError("Cache age is too large")
    return dict(cache)


def mount_cache(item):
    # An absent cache block denotes the original flags, including inherited
    # rclone size/age/free-space defaults. Never move its implicit cache dir.
    return item.get("cache") or {"mode": "writes", "maxSize": None, "maxAge": None, "minFreeSpace": None}


def mount_args(item):
    cache = mount_cache(item)
    args = [tool("rclone"), "mount", item["remote"], item["path"], "--transfers", "8",
            "--checkers", "16", "--vfs-cache-mode", cache["mode"]]
    for key, flag in (("maxSize", "--vfs-cache-max-size"), ("maxAge", "--vfs-cache-max-age"),
                      ("minFreeSpace", "--vfs-cache-min-free-space")):
        if cache[key] is not None:
            args.extend([flag, cache[key]])
    if item.get("cacheDir"):
        args.extend(["--cache-dir", item["cacheDir"]])
    return args + ["--rc", "--rc-addr", f"127.0.0.1:{item['port']}"]


def logs_dir():
    path = STATE / "logs"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(STATE, 0o700)
    os.chmod(path, 0o700)
    return path


def log_path(item_id, kind):
    if not re.fullmatch(r"[0-9a-f]{32}", item_id):
        raise UserError("Invalid entry ID for diagnostics")
    return logs_dir() / f"{kind}-{item_id}-{uuid4().hex}.log"


def latest_log(item_id, kind):
    if not re.fullmatch(r"[0-9a-f]{32}", item_id) or not (STATE / "logs").is_dir():
        return None
    matches = sorted((STATE / "logs").glob(f"{kind}-{item_id}-*.log"),
                     key=lambda path: path.stat().st_mtime, reverse=True)
    return str(matches[0]) if matches else None


def owned_logs():
    return [path for path in logs_dir().glob("*.log") if re.fullmatch(
        r"(?:task|mount|bisync)-[0-9a-f]{32}-[0-9a-f]{32}\.log", path.name)]


def prune_logs(protected=None):
    # A running writer holds a shared flock. Never remove an active log.
    with file_lock(STATE / "logs.lock"):
        paths = sorted(owned_logs(), key=lambda p: p.stat().st_mtime)
        total = sum(path.stat().st_size for path in paths)
        for path in paths:
            if total <= LOG_TOTAL:
                break
            if path == protected:
                continue
            with path.open("rb") as candidate:
                try:
                    fcntl.flock(candidate, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                size = path.stat().st_size
                path.unlink()
                total -= size


def stream_logged(args, item_id, kind, on_start=None):
    path = log_path(item_id, kind)
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    with os.fdopen(fd, "wb+") as output:
        fcntl.flock(output, fcntl.LOCK_SH)
        if on_start:
            on_start(str(path))
        # One bounded chunk at a time. Never buffer rclone's entire output.
        process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        while True:
            chunk = process.stdout.read1(65536)
            if not chunk:
                break
            if output.tell() + len(chunk) > LOG_LIMIT:
                output.seek(-min(output.tell(), LOG_LIMIT // 2), os.SEEK_END)
                tail = output.read(LOG_LIMIT // 2)
                output.seek(0)
                output.truncate()
                output.write(b"[Earlier output omitted; log size limited]\n" + tail)
            prune_logs(path)
            with file_lock(STATE / "logs.lock"):
                other_bytes = sum(p.stat().st_size for p in owned_logs() if p != path)
                room = max(0, min(LOG_LIMIT - output.tell(), LOG_TOTAL - other_bytes - output.tell()))
                output.write(chunk[:room])
            output.flush()
        code = process.wait()
    prune_logs()
    return code, str(path)


def open_logs(item_id=None, kind=None):
    if item_id:
        path = latest_log(item_id, kind)
        if not path:
            raise UserError("No retained log for this entry")
    else:
        path = str(logs_dir())
    command([tool("gio"), "open", Path(path).as_uri()], timeout=8)
    return {"message": f"Opened {path}"}


def read_state():
    path = STATE / "runs.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text())
        if not isinstance(data, dict):
            raise ValueError("not an object")
        return data
    except (OSError, ValueError) as exc:
        raise UserError("Invalid task history; refusing changes") from exc


def write_json(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w") as output:
            json.dump(data, output, indent=2)
            output.write("\n")
        os.chmod(name, 0o600)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


@contextmanager
def file_lock(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def updated_run(task_id, **fields):
    with file_lock(STATE / "runs.lock"):
        runs = read_state()
        runs[task_id] = {**runs.get(task_id, {}), **fields}
        write_json(STATE / "runs.json", runs)


def history_entry(run):
    if run.get("status") not in ("Completed", "Failed", "Stopped", "Interrupted"):
        return None
    return {key: run.get(key) for key in ("runId", "status", "startedAt", "finishedAt", "reverse",
                                          "destination", "total", "exitCode", "failure", "log", "resyncMode")}


def same_history_run(previous, entry):
    if entry["runId"]:
        return previous.get("runId") == entry["runId"]
    return (previous.get("startedAt"), previous.get("finishedAt"), previous.get("status")) == (
        entry["startedAt"], entry["finishedAt"], entry["status"])


def record_history(run):
    entry = history_entry(run)
    history = run.get("history", [])
    if entry and not any(same_history_run(previous, entry) for previous in history):
        history = [entry, *history]
    return history[:TASK_HISTORY_LIMIT]


def recently_starting(run):
    if run.get("status") != "Starting" or not run.get("startedAt"):
        return False
    try:
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(run["startedAt"])).total_seconds()
        return 0 <= age < 10
    except (TypeError, ValueError):
        return False


def finish_run(task_id, status, **fields):
    with file_lock(STATE / "runs.lock"):
        runs = read_state()
        run = runs.get(task_id, {})
        if run.get("status") in ("Completed", "Failed", "Stopped"):
            return False  # A concurrent stop must not replace a completed result.
        run = {**run, **fields, "status": status, "finishedAt": datetime.now(timezone.utc).isoformat()}
        run["history"] = record_history(run)
        runs[task_id] = run
        write_json(STATE / "runs.json", runs)
        return True


def available_port(mounts, tasks, bisyncs=None):
    used = {item["port"] for item in mounts + tasks + (bisyncs or []) if "port" in item}
    return next(port for port in range(FIRST_TASK_PORT, 65536) if port not in used)


def local_path(value):
    path = Path(str(value).strip()).expanduser()
    if not path.is_absolute() or str(path) == "/":
        raise UserError("Local path must be absolute (or ~/...) and not the filesystem root")
    return str(path)


def remote_path(value):
    value = str(value).strip()
    if not value or value.startswith((":", "/", "-")) or ":" not in value:
        raise UserError("Enter an explicit rclone remote:path")
    return value


def mount_unit(item):
    return f"gnome-rclone-mount-{item['id']}.service"


def task_unit(item):
    return f"gnome-rclone-task-{item['id']}.service"


def bisync_unit(item):
    return f"gnome-rclone-bisync-{item['id']}.service"


def schedule_unit(item, kind="task"):
    prefix = {"task": "gnome-rclone-schedule", "bisync": "gnome-rclone-bisync-schedule",
              "pipeline": "noctalia-rclone-pipeline-schedule"}[kind]
    return f"{prefix}-{item['id']}"


def systemd_quote(value):
    """Quote one systemd ExecStart argument, including specifier/variable markers."""
    value = str(value).replace("%", "%%").replace("$", "$$")
    value = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{value}"'


def schedule_files(item, kind="task"):
    schedule = item.get("schedule")
    if not schedule:
        return None
    name = schedule_unit(item, kind)
    user_units = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "systemd" / "user"
    service = user_units / f"{name}.service"
    timer = user_units / f"{name}.timer"
    calendar = f"*-*-* {schedule['time']}:00" if schedule["frequency"] == "daily" else \
        f"{schedule['weekday'].capitalize()} *-*-* {schedule['time']}:00"
    operation = {"task": "scheduled-run", "bisync": "scheduled-bisync-run",
                 "pipeline": "scheduled-pipeline-run"}[kind]
    label = {"task": "task", "bisync": "Bisync", "pipeline": "pipeline"}[kind]
    executable = " ".join(systemd_quote(arg) for arg in (
        sys.executable, str(Path(__file__).resolve()), "--config-dir", str(CONFIG), operation, item["id"]))
    service_text = (f"[Unit]\nDescription=Scheduled Rclone {label}\n\n[Service]\n"
                    f"Type=oneshot\nExecStart={executable}\n")
    timer_text = (f"[Unit]\nDescription=Schedule for Rclone {label}\n\n[Timer]\n"
                  f"OnCalendar={calendar}\nPersistent=true\nUnit={name}.service\n\n"
                  "[Install]\nWantedBy=timers.target\n")
    return user_units, service, timer, service_text, timer_text


def sync_schedule(item, kind="task"):
    files = schedule_files(item, kind)
    name = schedule_unit(item, kind)
    user_units = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "systemd" / "user"
    service = user_units / f"{name}.service"
    timer = user_units / f"{name}.timer"
    if files:
        user_units, service, timer, service_text, timer_text = files
        user_units.mkdir(mode=0o700, parents=True, exist_ok=True)
        atomic_write_text(service, service_text, 0o600)
        atomic_write_text(timer, timer_text, 0o600)
        command([tool("systemctl"), "--user", "daemon-reload"])
        command([tool("systemctl"), "--user", "enable", "--now", timer.name])
        command([tool("systemctl"), "--user", "restart", timer.name])
    else:
        if not service.exists() and not timer.exists():
            return
        command([tool("systemctl"), "--user", "disable", "--now", timer.name], check=False)
        removed = False
        for path in (timer, service):
            if path.exists():
                path.unlink()
                removed = True
        if removed:
            command([tool("systemctl"), "--user", "daemon-reload"])


def sync_task_schedule(item):
    sync_schedule(item, "task")


def sync_bisync_schedule(item):
    sync_schedule(item, "bisync")


def sync_pipeline_schedule(item):
    sync_schedule(item, "pipeline")


def atomic_write_text(path, value, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w") as output:
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(name, mode)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def mounted(item):
    return command([tool("mountpoint"), "-q", item["path"]], check=False, timeout=4).returncode == 0


def active(unit):
    return command([tool("systemctl"), "--user", "is-active", "--quiet", unit], check=False, timeout=4).returncode == 0


def active_tasks():
    result = command([tool("systemctl"), "--user", "list-units", "--no-legend", "--plain",
                      "--type=service", "--state=active,activating", "gnome-rclone-task-*.service",
                      "gnome-rclone-bisync-*.service", "rclone-task-*.service",
                      "noctalia-rclone-pipeline-*.service"], timeout=5)
    return [line.split()[0] for line in result.stdout.splitlines()
            if line.startswith(("gnome-rclone-task-", "gnome-rclone-bisync-", "rclone-task-",
                                "noctalia-rclone-pipeline-"))]


def guard_mount(item, new_path=None):
    if active(mount_unit(item)) or mounted(item):
        raise UserError("Unmount this entry before changing or removing it")
    if new_path and new_path != item["path"] and command(
            [tool("mountpoint"), "-q", new_path], check=False, timeout=4).returncode == 0:
        raise UserError("The new mountpoint is already in use")


def save_mount(payload):
    with file_lock(CONFIG / "definitions.lock"):
        return _save_mount(payload)


def _save_mount(payload):
    mounts = read_list("mounts")
    label = str(payload.get("label", "")).strip()
    remote = remote_path(payload.get("remote", ""))
    path = local_path(payload.get("path", ""))
    if not label:
        raise UserError("Enter a display name")
    old = next((m for m in mounts if m["id"] == payload.get("id")), None)
    if payload.get("id") and not old:
        raise UserError("Mount entry not found")
    if any(m["id"] != payload.get("id") and (m["remote"] == remote or m["path"] == path) for m in mounts):
        raise UserError("That remote or mountpoint is already configured")
    if old:
        guard_mount(old, path)
        if remote != old["remote"]:
            raise UserError("Remote changes may strand cached uploads; create a new mount after verifying the old cache")
        entry = {**old, "label": label, "remote": remote, "path": path}
        if "cache" in payload:
            entry["cache"] = validate_cache(payload["cache"])
        mounts = [entry if m["id"] == old["id"] else m for m in mounts]
    else:
        used_ports = {m["port"] for m in mounts}
        used_ports.update(t["port"] for t in read_list("tasks") + read_list("bisyncs") if "port" in t)
        port = next(p for p in range(5577, 65536) if p not in used_ports)
        item_id = uuid4().hex
        entry = {"id": item_id, "label": label, "remote": remote, "path": path, "port": port,
                 "cache": validate_cache(payload.get("cache", RECOMMENDED_CACHE)),
                 "cacheDir": str(CACHE / item_id)}
        mounts.append(entry)
    write_json(CONFIG / "mounts.json", mounts)
    return {"message": "Mount saved"}


def delete_mount(item_id):
    with file_lock(CONFIG / "definitions.lock"):
        mounts = read_list("mounts")
        item = next((m for m in mounts if m["id"] == item_id), None)
        if not item:
            raise UserError("Mount entry not found")
        guard_mount(item)
        write_json(CONFIG / "mounts.json", [m for m in mounts if m["id"] != item_id])
        return {"message": "Saved entry removed; cache and remote files were left untouched"}


def ordered_task_ids(tasks=None, bisyncs=None):
    tasks = read_list("tasks") if tasks is None else tasks
    bisyncs = read_list("bisyncs") if bisyncs is None else bisyncs
    entries = tasks + bisyncs
    valid = {item["id"] for item in entries}
    path = CONFIG / "task-order.json"
    saved = []
    if path.exists():
        try:
            data = json.loads(path.read_text())
            if not isinstance(data, list):
                raise ValueError("not a list")
            seen = set()
            for item_id in data:
                if isinstance(item_id, str) and item_id in valid and item_id not in seen:
                    saved.append(item_id)
                    seen.add(item_id)
        except (OSError, ValueError):
            raise UserError("Invalid task order file; refusing changes")
    seen = set(saved)
    return saved + [item["id"] for item in entries if item["id"] not in seen]


def reorder_entry(collection, item_id, target_id, position):
    if collection not in ("mounts", "tasks") or position not in ("before", "after"):
        raise UserError("Invalid list reorder request")
    with file_lock(CONFIG / "definitions.lock"):
        if collection == "mounts":
            entries = read_list("mounts")
            path = CONFIG / "mounts.json"
        else:
            tasks = read_list("tasks")
            bisyncs = read_list("bisyncs")
            by_id = {item["id"]: item for item in tasks + bisyncs}
            order = ordered_task_ids(tasks, bisyncs)
            entries = [by_id[entry_id] for entry_id in order]
            path = CONFIG / "task-order.json"
        source_index = next((i for i, entry in enumerate(entries) if entry.get("id") == item_id), None)
        if source_index is None:
            raise UserError("Entry not found")
        entry = entries.pop(source_index)
        target_index = next((i for i, current in enumerate(entries) if current.get("id") == target_id), None)
        if target_index is None:
            raise UserError("Drop target not found")
        insert_at = target_index if position == "before" else target_index + 1
        entries.insert(insert_at, entry)
        write_json(path, entries if collection == "mounts" else [entry["id"] for entry in entries])
        return {"message": "Order saved"}


def operate_mount(item_id, action):
    if action == "open":
        return _operate_mount(item_id, action)
    with file_lock(CONFIG / "definitions.lock"):
        return _operate_mount(item_id, action)


def _operate_mount(item_id, action):
    item = next((m for m in read_list("mounts") if m["id"] == item_id), None)
    if not item:
        raise UserError("Mount entry not found")
    if action == "mount":
        if active(mount_unit(item)) or mounted(item):
            raise UserError("Mount is already running or this path is occupied")
        path = Path(item["path"])
        if not path.is_dir() or any(path.iterdir()):
            raise UserError("Mountpoint must be an existing empty directory")
        if item.get("cacheDir"):
            cache_dir = Path(item["cacheDir"])
            cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(cache_dir, 0o700)
        args = mount_args(item)
        if logging_enabled():
            args = backend_command("mount-worker", item_id)
        command([tool("systemd-run"), "--user", f"--unit={mount_unit(item)[:-8]}", "--collect",
                 "--property=UMask=0077", *args])
        return {"message": "Mount starting; check status in a few seconds"}
    if action == "unmount":
        if not mounted(item):
            raise UserError("Mountpoint is not mounted")
        for check in range(2):
            status = vfs_status(item["port"])
            if status["state"] != "clear":
                raise UserError(f"Unmount blocked: uploads {status['state']}; wait or inspect logs. Cache untouched")
            if check == 0:
                time.sleep(1)
        # fusermount fails on a busy mount (no lazy/force flag). The service is
        # only stopped after a successful detach; rclone may exit on detach.
        command([tool("fusermount3"), "-u", item["path"]])
        if mounted(item):
            raise UserError("Unmount did not complete; mount service left running")
        command([tool("systemctl"), "--user", "stop", mount_unit(item)])
        return {"message": "Unmounted; cache retained. New writes during checks cannot be ruled out"}
    if action == "open":
        if not mounted(item):
            raise UserError("Mountpoint is not mounted")
        command([tool("gio"), "open", Path(item["path"]).as_uri()], timeout=8)
        return {"message": "Opening folder"}
    raise UserError("Unknown mount operation")


def mount_worker(item_id):
    item = next((m for m in read_list("mounts") if m["id"] == item_id), None)
    if not item:
        raise UserError("Mount definition missing")
    code, _ = stream_logged(mount_args(item), item_id, "mount")
    return code


def validate_task(payload):
    name = str(payload.get("name", "")).strip()
    action = payload.get("action")
    direction = payload.get("direction")
    destinations = payload.get("destinations")
    if not name or action not in ("copy", "sync") or direction not in ("upload", "download", "remote", "local"):
        raise UserError("Enter a task name, direction, and copy or sync action")
    if not isinstance(destinations, list) or not destinations or any(not isinstance(d, str) for d in destinations):
        raise UserError("Enter at least one destination")
    if direction == "upload":
        source = local_path(payload.get("source", ""))
        destinations = [remote_path(value) for value in destinations]
    elif direction == "download":
        source = remote_path(payload.get("source", ""))
        destinations = [local_path(value) for value in destinations]
    elif direction == "remote":
        source = remote_path(payload.get("source", ""))
        destinations = [remote_path(value) for value in destinations]
    else:
        source = local_path(payload.get("source", ""))
        destinations = [local_path(value) for value in destinations]
    if len(set(destinations)) != len(destinations):
        raise UserError("Duplicate destinations are not allowed")
    schedule = payload.get("schedule")
    if schedule is not None:
        if not isinstance(schedule, dict):
            raise UserError("Invalid task schedule")
        frequency = schedule.get("frequency")
        time_of_day = schedule.get("time")
        weekday = schedule.get("weekday", "monday")
        if frequency not in ("daily", "weekly") or not isinstance(time_of_day, str) or not re.fullmatch(
                r"(?:[01]\d|2[0-3]):[0-5]\d", time_of_day):
            raise UserError("Choose a valid daily or weekly schedule time")
        if frequency == "weekly" and weekday not in (
                "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"):
            raise UserError("Choose a valid weekday for the weekly schedule")
        schedule = {"frequency": frequency, "time": time_of_day}
        if frequency == "weekly":
            schedule["weekday"] = weekday
    return {"name": name, "source": source, "destinations": destinations,
            "direction": direction, "action": action, "schedule": schedule}


def save_task(payload):
    with file_lock(CONFIG / "definitions.lock"):
        data = validate_task(payload)
        if data["schedule"] and any(
                any(step.get("type") == "task" and step.get("id") == payload.get("id")
                    for step in pipeline.get("steps", [])) for pipeline in read_list("pipelines")):
            raise UserError("Turn off this task's schedule while it is part of a pipeline")
        return _save_task(payload, data)


def _save_task(payload, data=None):
    tasks = read_list("tasks")
    data = validate_task(payload) if data is None else data
    old = next((t for t in tasks if t["id"] == payload.get("id")), None)
    if payload.get("id") and not old:
        raise UserError("Task not found")
    if old and task_unit(old) in active_tasks():
        raise UserError("Stop the task before editing it")
    port = old.get("port") if old else None
    if port is None:
        port = available_port(read_list("mounts"), tasks, read_list("bisyncs"))
    item = {"id": old["id"] if old else uuid4().hex, **data, "port": port}
    updated = [item if t["id"] == item["id"] else t for t in tasks] if old else tasks + [item]
    write_json(CONFIG / "tasks.json", updated)
    try:
        sync_task_schedule(item)
    except UserError:
        write_json(CONFIG / "tasks.json", tasks)
        try:
            sync_task_schedule(old or {"id": item["id"], "schedule": None})
        except UserError:
            pass
        raise
    return {"message": "Task saved"}


def delete_task(item_id):
    with file_lock(CONFIG / "definitions.lock"):
        if any(any(step.get("type") == "task" and step.get("id") == item_id
                   for step in pipeline.get("steps", [])) for pipeline in read_list("pipelines")):
            raise UserError("Remove this task from its pipelines before deleting it")
        return _delete_task(item_id)


def _delete_task(item_id):
    tasks = read_list("tasks")
    item = next((t for t in tasks if t["id"] == item_id), None)
    if not item:
        raise UserError("Task not found")
    if task_unit(item) in active_tasks():
        raise UserError("Stop the task before removing it")
    sync_task_schedule({**item, "schedule": None})
    write_json(CONFIG / "tasks.json", [t for t in tasks if t["id"] != item_id])
    with file_lock(STATE / "runs.lock"):
        runs = read_state()
        runs.pop(item_id, None)
        write_json(STATE / "runs.json", runs)
    return {"message": "Saved task removed; no files were touched"}


def start_task(item_id, reverse=False):
    with file_lock(CONFIG / "definitions.lock"):
        return _start_task(item_id, reverse)


def _start_task(item_id, reverse):
    tasks = read_list("tasks")
    item = next((t for t in tasks if t["id"] == item_id), None)
    if not item:
        raise UserError("Task not found")
    if reverse and len(item["destinations"]) != 1:
        raise UserError("Reverse is available for single-destination tasks only")
    if task_unit(item) in active_tasks():
        raise UserError("This task is already running")
    if "port" not in item:  # Definitions saved before per-task ports were introduced.
        item["port"] = available_port(read_list("mounts"), tasks, read_list("bisyncs"))
        write_json(CONFIG / "tasks.json", tasks)
    with file_lock(STATE / "runs.lock"):
        runs = read_state()
        previous = runs.get(item_id, {})
        if recently_starting(previous):
            raise UserError("This task is already starting; check status in a few seconds")
        if previous.get("status") in ("Running", "Starting"):
            previous = {**previous, "status": "Interrupted",
                        "finishedAt": ""}  # Detection time is not the actual end time.
        history = record_history(previous)
        runs[item_id] = {"history": history, "runId": uuid4().hex, "status": "Starting", "reverse": reverse,
                         "startedAt": datetime.now(timezone.utc).isoformat(), "finishedAt": "",
                         "destination": 0, "total": len(item["destinations"]),
                         "log": None, "exitCode": None, "failure": None}
        write_json(STATE / "runs.json", runs)
    try:
        command([tool("systemd-run"), "--user", f"--unit={task_unit(item)[:-8]}", "--collect",
                 *backend_command("worker", item_id, "reverse" if reverse else "forward")])
    except UserError:
        finish_run(item_id, "Failed", failure="Could not start user service")
        raise
    return {"message": "Task started as an independent user service"}


def worker(item_id, reverse):
    try:
        item = next((t for t in read_list("tasks") if t["id"] == item_id), None)
        if not item:
            raise UserError("Task definition missing")
        if reverse and len(item["destinations"]) != 1:
            raise UserError("Reverse requires one destination")
        source = item["destinations"][0] if reverse else item["source"]
        targets = [item["source"]] if reverse else item["destinations"]
        direction = ("download" if item["direction"] == "upload" else "upload") \
            if reverse and item["direction"] in ("upload", "download") else item["direction"]
        if direction in ("upload", "local") and not Path(source).expanduser().is_dir():
            raise UserError("Local source folder does not exist")
        log = None
        record_log = logging_enabled()
        for index, target in enumerate(targets):
            updated_run(item_id, status="Running", destination=index + 1, total=len(targets))
            args = [tool("rclone"), item["action"], source, target,
                    "--transfers", "8", "--checkers", "16", "--stats", "1s",
                    "--stats-one-line", "--rc", "--rc-addr", f"127.0.0.1:{item['port']}"]
            if record_log:
                code, log = stream_logged(args, item_id, "task",
                                          on_start=lambda path: updated_run(item_id, log=path))
            else:
                code = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
            if code:
                finish_run(item_id, "Failed", exitCode=code)
                return 1
        finish_run(item_id, "Completed", exitCode=0)
        return 0
    except (UserError, OSError) as exc:
        finish_run(item_id, "Failed", failure="Local setup failed" if isinstance(exc, OSError) else str(exc))
        return 1


def stop_task(item_id):
    item = next((t for t in read_list("tasks") if t["id"] == item_id), None)
    if not item or task_unit(item) not in active_tasks():
        raise UserError("Task is not running")
    command([tool("systemctl"), "--user", "stop", task_unit(item)], timeout=30)
    stopped = finish_run(item_id, "Stopped")
    return {"message": "Task stopped; incomplete transfers may remain" if stopped else
            "Task had already finished; check its latest result"}


def bisync_path(value):
    value = str(value).strip()
    if value.startswith(("/", "~/")):
        return local_path(value)
    value = remote_path(value)
    if ".." in PurePosixPath(value.split(":", 1)[1]).parts:
        raise UserError("Bisync remote paths cannot contain '..'")
    return value


def bisync_roots_overlap(left, right):
    left_remote = not left.startswith(("/", "~/"))
    right_remote = not right.startswith(("/", "~/"))
    if left_remote != right_remote:
        return False
    if left_remote:
        left_name, left_path = left.split(":", 1)
        right_name, right_path = right.split(":", 1)
        if left_name != right_name:
            return False
        left_parts = PurePosixPath("/" + left_path.lstrip("/")).parts
        right_parts = PurePosixPath("/" + right_path.lstrip("/")).parts
        return left_parts == right_parts[:len(left_parts)] or right_parts == left_parts[:len(right_parts)]
    left_path = Path(left).expanduser().resolve(strict=False)
    right_path = Path(right).expanduser().resolve(strict=False)
    return left_path == right_path or left_path in right_path.parents or right_path in left_path.parents


def validate_bisync(payload):
    name = str(payload.get("name", "")).strip()
    path1 = bisync_path(payload.get("path1", ""))
    path2 = bisync_path(payload.get("path2", ""))
    resync_mode = payload.get("resyncMode", "path1")
    if not name:
        raise UserError("Enter a display name")
    if path1 == path2 or bisync_roots_overlap(path1, path2):
        raise UserError("Bisync paths must be separate, non-overlapping folders")
    if resync_mode not in ("path1", "path2", "newer", "older", "larger", "smaller"):
        raise UserError("Choose a valid resync preference")
    schedule = payload.get("schedule")
    if schedule is not None:
        if not isinstance(schedule, dict):
            raise UserError("Invalid Bisync schedule")
        frequency = schedule.get("frequency")
        time_of_day = schedule.get("time")
        weekday = schedule.get("weekday", "monday")
        if frequency not in ("daily", "weekly") or not isinstance(time_of_day, str) or not re.fullmatch(
                r"(?:[01]\d|2[0-3]):[0-5]\d", time_of_day):
            raise UserError("Choose a valid daily or weekly Bisync schedule time")
        if frequency == "weekly" and weekday not in (
                "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"):
            raise UserError("Choose a valid weekday for the weekly Bisync schedule")
        schedule = {"frequency": frequency, "time": time_of_day}
        if frequency == "weekly":
            schedule["weekday"] = weekday
    return {"name": name, "path1": path1, "path2": path2,
            "resyncMode": resync_mode, "schedule": schedule}


def save_bisync(payload):
    with file_lock(CONFIG / "definitions.lock"):
        bisyncs = read_list("bisyncs")
        data = validate_bisync(payload)
        if data["schedule"] and any(
                any(step.get("type") == "bisync" and step.get("id") == payload.get("id")
                    for step in pipeline.get("steps", [])) for pipeline in read_list("pipelines")):
            raise UserError("Turn off this Bisync schedule while it is part of a pipeline")
        old = next((entry for entry in bisyncs if entry["id"] == payload.get("id")), None)
        if payload.get("id") and not old:
            raise UserError("Bisync folder pair not found")
        if old and bisync_unit(old) in active_tasks():
            raise UserError("Stop Bisync before editing this folder pair")
        if any(entry["id"] != payload.get("id") and any(
                bisync_roots_overlap(path, existing)
                for path in (data["path1"], data["path2"])
                for existing in (entry["path1"], entry["path2"])) for entry in bisyncs):
            raise UserError("These folders overlap another Bisync pair; overlapping pairs can interfere")
        port = old.get("port") if old else None
        if port is None:
            port = available_port(read_list("mounts"), read_list("tasks"), bisyncs)
        item = {"id": old["id"] if old else uuid4().hex, **data, "port": port}
        updated = [item if entry["id"] == item["id"] else entry for entry in bisyncs] if old else bisyncs + [item]
        write_json(CONFIG / "bisyncs.json", updated)
        try:
            sync_bisync_schedule(item)
        except UserError:
            write_json(CONFIG / "bisyncs.json", bisyncs)
            try:
                sync_bisync_schedule(old or {"id": item["id"], "schedule": None})
            except UserError:
                pass
            raise
        return {"message": "Bisync folder pair saved; no files were changed"}


def delete_bisync(item_id):
    with file_lock(CONFIG / "definitions.lock"):
        if any(any(step.get("type") == "bisync" and step.get("id") == item_id
                   for step in pipeline.get("steps", [])) for pipeline in read_list("pipelines")):
            raise UserError("Remove this Bisync pair from its pipelines before deleting it")
        bisyncs = read_list("bisyncs")
        item = next((entry for entry in bisyncs if entry["id"] == item_id), None)
        if not item:
            raise UserError("Bisync folder pair not found")
        if bisync_unit(item) in active_tasks():
            raise UserError("Stop Bisync before removing this folder pair")
        sync_bisync_schedule({**item, "schedule": None})
        write_json(CONFIG / "bisyncs.json", [entry for entry in bisyncs if entry["id"] != item_id])
        key = f"bisync:{item_id}"
        with file_lock(STATE / "runs.lock"):
            runs = read_state()
            runs.pop(key, None)
            write_json(STATE / "runs.json", runs)
        return {"message": "Bisync definition removed; both folders and rclone's baseline were left untouched"}


def convert_task(payload):
    source_type = payload.get("from")
    target_type = payload.get("to")
    item_id = payload.get("id")
    if source_type not in ("task", "bisync") or target_type not in ("task", "bisync") or source_type == target_type:
        raise UserError("Invalid task type conversion")
    if not isinstance(item_id, str) or not item_id:
        raise UserError("Task to convert was not identified")

    with file_lock(CONFIG / "definitions.lock"):
        if any(any(step.get("id") == item_id for step in pipeline.get("steps", []))
               for pipeline in read_list("pipelines")):
            raise UserError("Remove this entry from its pipelines before changing its type")
        tasks = read_list("tasks")
        bisyncs = read_list("bisyncs")
        if source_type == "task":
            old = next((entry for entry in tasks if entry["id"] == item_id), None)
            if not old:
                raise UserError("Task not found")
            if task_unit(old) in active_tasks():
                raise UserError("Stop the task before changing its type")
            if len(old["destinations"]) != 1:
                raise UserError("Bisync conversion requires a task with exactly one destination")
            data = validate_bisync(payload)
            if any(any(bisync_roots_overlap(path, existing)
                       for path in (data["path1"], data["path2"])
                       for existing in (entry["path1"], entry["path2"])) for entry in bisyncs):
                raise UserError("These folders overlap another Bisync pair; overlapping pairs can interfere")
            port = old.get("port") or available_port(read_list("mounts"), tasks, bisyncs)
            new_item = {"id": item_id, **data, "port": port}
            new_tasks = [entry for entry in tasks if entry["id"] != item_id]
            new_bisyncs = bisyncs + [new_item]
            old_key, new_key = item_id, f"bisync:{item_id}"
            old_kind, new_kind = "task", "bisync"
        else:
            old = next((entry for entry in bisyncs if entry["id"] == item_id), None)
            if not old:
                raise UserError("Bisync task not found")
            if bisync_unit(old) in active_tasks():
                raise UserError("Stop Bisync before changing its type")
            data = validate_task(payload)
            port = old.get("port") or available_port(read_list("mounts"), tasks, bisyncs)
            new_item = {"id": item_id, **data, "port": port}
            new_tasks = tasks + [new_item]
            new_bisyncs = [entry for entry in bisyncs if entry["id"] != item_id]
            old_key, new_key = f"bisync:{item_id}", item_id
            old_kind, new_kind = "bisync", "task"

        try:
            (sync_task_schedule if old_kind == "task" else sync_bisync_schedule)(
                {**old, "schedule": None})
            write_json(CONFIG / "tasks.json", new_tasks)
            write_json(CONFIG / "bisyncs.json", new_bisyncs)
            (sync_task_schedule if new_kind == "task" else sync_bisync_schedule)(new_item)
            with file_lock(STATE / "runs.lock"):
                current_runs = read_state()
                previous = current_runs.pop(old_key, None)
                if previous is not None:
                    existing = current_runs.get(new_key, {})
                    histories = list(previous.get("history", [])) + list(existing.get("history", []))
                    seen = set()
                    merged = []
                    for run in histories:
                        marker = run.get("runId") or (run.get("startedAt"), run.get("finishedAt"), run.get("status"))
                        if marker not in seen:
                            seen.add(marker)
                            merged.append(run)
                    latest = previous
                    if existing.get("startedAt", "") > previous.get("startedAt", ""):
                        latest = existing
                    current_runs[new_key] = {**latest, "history": merged[:TASK_HISTORY_LIMIT]}
                    write_json(STATE / "runs.json", current_runs)
        except Exception:
            write_json(CONFIG / "tasks.json", tasks)
            write_json(CONFIG / "bisyncs.json", bisyncs)
            try:
                (sync_task_schedule if new_kind == "task" else sync_bisync_schedule)(
                    {**new_item, "schedule": None})
                (sync_task_schedule if old_kind == "task" else sync_bisync_schedule)(old)
            except Exception:
                pass
            raise
    return {"message": "Task type changed; saved paths and schedule were retained"}


def start_bisync(item_id, action):
    if action not in ("run", "resync"):
        raise UserError("Unknown Bisync operation")
    with file_lock(CONFIG / "definitions.lock"):
        bisyncs = read_list("bisyncs")
        item = next((entry for entry in bisyncs if entry["id"] == item_id), None)
        if not item:
            raise UserError("Bisync folder pair not found")
        if bisync_unit(item) in active_tasks():
            raise UserError("This Bisync pair is already running")
        if "port" not in item:
            item["port"] = available_port(read_list("mounts"), read_list("tasks"), bisyncs)
            write_json(CONFIG / "bisyncs.json", bisyncs)
        key = f"bisync:{item_id}"
        with file_lock(STATE / "runs.lock"):
            runs = read_state()
            previous = runs.get(key, {})
            if recently_starting(previous):
                raise UserError("This Bisync pair is already starting; check status in a few seconds")
            if previous.get("status") in ("Running", "Starting"):
                previous = {**previous, "status": "Interrupted", "finishedAt": ""}
            history = record_history(previous)
            runs[key] = {"history": history, "runId": uuid4().hex, "status": "Starting",
                         "resyncMode": item["resyncMode"] if action == "resync" else None,
                         "startedAt": datetime.now(timezone.utc).isoformat(), "finishedAt": "",
                         "destination": 0, "total": 1, "log": None, "exitCode": None, "failure": None}
            write_json(STATE / "runs.json", runs)
        try:
            command([tool("systemd-run"), "--user", f"--unit={bisync_unit(item)[:-8]}", "--collect",
                     "--property=UMask=0077", "--property=KillSignal=SIGINT", "--property=TimeoutStopSec=120",
                     *backend_command("bisync-worker", item_id, action)])
        except UserError:
            finish_run(key, "Failed", failure="Could not start Bisync user service")
            raise
        if action == "resync":
            return {"message": f"Resync started; {item['resyncMode']} wins for conflicting files"}
        return {"message": "Bisync started; changes and deletions may propagate in both directions"}


def bisync_worker(item_id, action):
    key = f"bisync:{item_id}"
    try:
        if action not in ("run", "resync"):
            raise UserError("Unknown Bisync operation")
        item = next((entry for entry in read_list("bisyncs") if entry["id"] == item_id), None)
        if not item:
            raise UserError("Bisync definition missing")
        for path in (item["path1"], item["path2"]):
            if path.startswith(("/", "~/")) and not Path(path).expanduser().is_dir():
                raise UserError("Both local Bisync folders must exist")
        resync_mode = item["resyncMode"]
        updated_run(key, status="Running", destination=1, total=1,
                    resyncMode=resync_mode if action == "resync" else None)
        args = [tool("rclone"), "bisync", item["path1"], item["path2"],
                "--transfers", "8", "--checkers", "16", "--stats", "1s",
                "--stats-one-line", "--rc", "--rc-addr", f"127.0.0.1:{item['port']}"]
        if action == "resync":
            args.extend(["--resync", "--resync-mode", resync_mode])
        if logging_enabled():
            code, _ = stream_logged(args, item_id, "bisync",
                                    on_start=lambda path: updated_run(key, log=path))
        else:
            code = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
        finish_run(key, "Completed" if code == 0 else "Failed", exitCode=code)
        return code
    except (UserError, OSError) as exc:
        finish_run(key, "Failed", failure="Local setup failed" if isinstance(exc, OSError) else str(exc))
        return 1


def stop_bisync(item_id):
    item = next((entry for entry in read_list("bisyncs") if entry["id"] == item_id), None)
    if not item or bisync_unit(item) not in active_tasks():
        raise UserError("Bisync is not running")
    command([tool("systemctl"), "--user", "stop", bisync_unit(item)], timeout=130)
    stopped = finish_run(f"bisync:{item_id}", "Stopped")
    return {"message": "Bisync stopped gracefully; check its latest result" if stopped else
            "Bisync had already finished; check its latest result"}


def pipeline_unit(item):
    # Shared with the Noctalia frontend so either frontend can manage a pipeline.
    return f"noctalia-rclone-pipeline-{item['id']}.service"


def validate_pipeline(payload):
    name = str(payload.get("name", "")).strip()
    steps = payload.get("steps")
    if not name or not isinstance(steps, list) or not steps:
        raise UserError("Enter a pipeline name and at least one step")
    task_ids = {item["id"] for item in read_list("tasks")}
    bisync_ids = {item["id"] for item in read_list("bisyncs")}
    clean_steps = []
    seen_steps = set()
    for step in steps:
        if not isinstance(step, dict) or step.get("type") not in ("task", "bisync"):
            raise UserError("Pipeline steps must refer to a task or Bisync pair")
        valid = task_ids if step["type"] == "task" else bisync_ids
        if step.get("id") not in valid:
            raise UserError("A pipeline step refers to a missing task")
        marker = (step["type"], step["id"])
        if marker in seen_steps:
            raise UserError("A pipeline can include a task only once")
        seen_steps.add(marker)
        clean_steps.append({"type": step["type"], "id": step["id"]})
    schedule = payload.get("schedule")
    if schedule is not None:
        if not isinstance(schedule, dict):
            raise UserError("Invalid pipeline schedule")
        frequency, time_of_day = schedule.get("frequency"), schedule.get("time")
        weekday = schedule.get("weekday", "monday")
        if frequency not in ("daily", "weekly") or not isinstance(time_of_day, str) or not re.fullmatch(
                r"(?:[01]\d|2[0-3]):[0-5]\d", time_of_day):
            raise UserError("Choose a valid daily or weekly schedule time")
        if frequency == "weekly" and weekday not in (
                "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"):
            raise UserError("Choose a valid weekday for the weekly schedule")
        schedule = {"frequency": frequency, "time": time_of_day}
        if frequency == "weekly":
            schedule["weekday"] = weekday
        for step in clean_steps:
            definitions = read_list("tasks" if step["type"] == "task" else "bisyncs")
            definition = next(entry for entry in definitions if entry["id"] == step["id"])
            if definition.get("schedule"):
                raise UserError("Turn off schedules on pipeline steps; schedule the pipeline instead")
    return {"name": name, "steps": clean_steps, "schedule": schedule}


def save_pipeline(payload):
    with file_lock(CONFIG / "definitions.lock"):
        pipelines = read_list("pipelines")
        old = next((item for item in pipelines if item["id"] == payload.get("id")), None)
        if payload.get("id") and not old:
            raise UserError("Pipeline not found")
        if old and pipeline_unit(old) in active_tasks():
            raise UserError("Stop this pipeline before editing it")
        data = validate_pipeline(payload)
        item = {"id": old["id"] if old else uuid4().hex, **data}
        updated = [item if entry["id"] == item["id"] else entry for entry in pipelines] if old else pipelines + [item]
        try:
            write_json(CONFIG / "pipelines.json", updated)
        except Exception:
            raise
        try:
            sync_pipeline_schedule(item)
        except Exception:
            write_json(CONFIG / "pipelines.json", pipelines)
            try:
                sync_pipeline_schedule(old or {"id": item["id"], "schedule": None})
            except Exception:
                pass
            raise
    return {"message": "Pipeline saved"}


def delete_pipeline(item_id):
    with file_lock(CONFIG / "definitions.lock"):
        pipelines = read_list("pipelines")
        item = next((entry for entry in pipelines if entry["id"] == item_id), None)
        if not item:
            raise UserError("Pipeline not found")
        if pipeline_unit(item) in active_tasks():
            raise UserError("Stop the pipeline before removing it")
        try:
            sync_pipeline_schedule({**item, "schedule": None})
            write_json(CONFIG / "pipelines.json", [entry for entry in pipelines if entry["id"] != item_id])
        except Exception:
            try:
                sync_pipeline_schedule(item)
            except Exception:
                pass
            raise
        return {"message": "Pipeline removed; its tasks were left unchanged"}


def start_pipeline(item_id):
    item = next((entry for entry in read_list("pipelines") if entry["id"] == item_id), None)
    if not item:
        raise UserError("Pipeline not found")
    if pipeline_unit(item) in active_tasks():
        raise UserError("This pipeline is already running")
    key = f"pipeline:{item_id}"
    with file_lock(STATE / "runs.lock"):
        runs = read_state()
        previous = runs.get(key, {})
        if recently_starting(previous):
            raise UserError("This pipeline is already starting; check status in a few seconds")
        history = record_history(previous)
        runs[key] = {"history": history, "runId": uuid4().hex, "status": "Starting",
                     "startedAt": datetime.now(timezone.utc).isoformat(), "finishedAt": "",
                     "step": 0, "total": len(item["steps"]), "currentStep": None,
                     "exitCode": None, "failure": None}
        write_json(STATE / "runs.json", runs)
    try:
        command([tool("systemd-run"), "--user", f"--unit={pipeline_unit(item)[:-8]}", "--collect",
                 *backend_command("pipeline-worker", item_id)])
    except UserError:
        finish_run(key, "Failed", failure="Could not start pipeline user service")
        raise
    return {"message": "Pipeline started; steps run in order and stop after the first failure"}


def pipeline_worker(item_id):
    key = f"pipeline:{item_id}"
    item = next((entry for entry in read_list("pipelines") if entry["id"] == item_id), None)
    if not item:
        finish_run(key, "Failed", failure="Pipeline definition missing")
        return 1
    try:
        updated_run(key, status="Running")
        for index, step in enumerate(item["steps"], start=1):
            if read_state().get(key, {}).get("status") == "Stopped":
                return 1
            target_key = step["id"] if step["type"] == "task" else f"bisync:{step['id']}"
            updated_run(key, step=index, currentStep=step)
            if step["type"] == "task":
                start_task(step["id"])
            else:
                start_bisync(step["id"], "run")
            while True:
                runs = read_state()
                pipeline_run = runs.get(key, {})
                if pipeline_run.get("status") == "Stopped":
                    return 1
                child = runs.get(target_key, {})
                if child.get("status") in ("Completed", "Failed", "Stopped", "Interrupted"):
                    if child["status"] != "Completed":
                        finish_run(key, "Failed", exitCode=child.get("exitCode"),
                                   failure=f"Step {index} ({child['status'].lower()}) did not complete")
                        return 1
                    break
                time.sleep(1)
        finish_run(key, "Completed", exitCode=0, currentStep=None)
        return 0
    except (UserError, OSError) as exc:
        finish_run(key, "Failed", failure=str(exc) if isinstance(exc, UserError) else "Local setup failed")
        return 1


def stop_pipeline(item_id):
    item = next((entry for entry in read_list("pipelines") if entry["id"] == item_id), None)
    if not item or pipeline_unit(item) not in active_tasks():
        raise UserError("Pipeline is not running")
    key = f"pipeline:{item_id}"
    step = read_state().get(key, {}).get("currentStep")
    if step:
        try:
            if step["type"] == "task":
                stop_task(step["id"])
            else:
                stop_bisync(step["id"])
        except UserError:
            pass
    finish_run(key, "Stopped")
    command([tool("systemctl"), "--user", "stop", pipeline_unit(item)], timeout=30, check=False)
    return {"message": "Pipeline stopped; its current step was stopped"}


def rc_call(port, endpoint):
    try:
        # RC uses POST; cap the queue response so a very large mount cannot
        # make each panel refresh buffer an unbounded list of filenames.
        request = urllib.request.Request(f"http://127.0.0.1:{port}/{endpoint}", data=b"{}",
                                         headers={"Content-Type": "application/json"})
        with RC_OPENER.open(request, timeout=3) as response:
            body = response.read(1024 * 1024 + 1)
        if len(body) > 1024 * 1024:
            return None
        data = json.loads(body)
        return data if isinstance(data, dict) and "error" not in data else None
    except (OSError, ValueError):
        return None


def vfs_status(port):
    # v1.75.0: vfs/stats diskCache.{uploadsQueued,uploadsInProgress,erroredFiles}
    # and vfs/queue queue[].{uploading,tries}. Neither includes open writes.
    summary = rc_call(port, "vfs/stats")
    queue = rc_call(port, "vfs/queue")
    disk = summary.get("diskCache") if summary else None
    entries = queue.get("queue") if queue else None
    if not isinstance(disk, dict) or not isinstance(entries, list) or any(
            not isinstance(disk.get(key), int) or isinstance(disk[key], bool) or disk[key] < 0
            for key in ("uploadsQueued", "uploadsInProgress", "erroredFiles")) or any(
            not isinstance(entry, dict) or not isinstance(entry.get("uploading"), bool) for entry in entries):
        return {"state": "unknown", "queued": None, "uploading": None, "failed": None, "retried": None}
    uploading = max(disk["uploadsInProgress"], sum(e["uploading"] for e in entries))
    queued = max(disk["uploadsQueued"], sum(not e["uploading"] for e in entries))
    failed = disk["erroredFiles"]
    retried = sum(isinstance(e.get("tries"), int) and e["tries"] > 1 for e in entries)
    return {"state": "failed" if failed else "pending" if queued or uploading else "clear",
            "queued": queued, "uploading": uploading, "failed": failed, "retried": retried}


def stats(port):
    data = rc_call(port, "core/stats")
    if not data or not any(key in data for key in ("bytes", "speed", "errors", "transfers")):
        return None
    return {key: data.get(key) for key in ("bytes", "totalBytes", "speed", "errors",
                                          "transfers", "totalTransfers", "eta")}


def rclone_version():
    try:
        result = command([tool("rclone"), "version"], timeout=4, check=False)
        return result.stdout.splitlines()[0] if not result.returncode and result.stdout else "Unavailable"
    except UserError:
        return "Unavailable"


def diagnostics():
    data = snapshot()
    mounts = read_list("mounts")
    for entry, item in zip(data["mounts"], mounts):
        entry["cache"] = mount_cache(item)
        entry["cacheDir"] = item.get("cacheDir")  # absent means rclone's original default location
        entry["transfers"] = 8
        entry["checkers"] = 16
    for entry in data["tasks"]:
        entry["transfers"] = 8
        entry["checkers"] = 16
    return {"version": rclone_version(), "logging": logging_enabled(), **data}


def snapshot():
    units = active_tasks()
    runs = read_state()
    mounts = []
    for item in read_list("mounts"):
        is_mounted = mounted(item)
        is_starting = not is_mounted and active(mount_unit(item))
        mounts.append({"id": item["id"], "label": item["label"], "mounted": is_mounted,
                       "status": "Mounted" if is_mounted else "Starting" if is_starting else "Off",
                       "stats": stats(item["port"]) if is_mounted else None,
                       "uploads": vfs_status(item["port"]) if is_mounted else None,
                       "log": latest_log(item["id"], "mount")})
    task_positions = {item_id: index for index, item_id in enumerate(
        ordered_task_ids(read_list("tasks"), read_list("bisyncs")), start=1)}
    tasks = []
    for item in read_list("tasks"):
        running = task_unit(item) in units
        run = runs.get(item["id"], {})
        status = run.get("status", "Ready")
        if status in ("Running", "Starting") and not running:
            # systemd-run can return just before its service appears in list-units.
            if not recently_starting(run):
                status = "Interrupted"  # e.g. killed outside our Stop command
        history = record_history({**run, "status": status}) if status in (
            "Completed", "Failed", "Stopped", "Interrupted") else run.get("history", [])
        tasks.append({"id": item["id"], "order": task_positions[item["id"]],
                      "name": item["name"], "action": item["action"],
                      "direction": item["direction"], "destinations": len(item["destinations"]),
                      "schedule": item.get("schedule"),
                      "running": running, "status": status if running or status != "Starting" else "Starting",
                      "destination": run.get("destination", 0), "total": run.get("total", 0),
                       "reverse": run.get("reverse", False), "startedAt": run.get("startedAt", ""),
                       "finishedAt": run.get("finishedAt", ""), "exitCode": run.get("exitCode"),
                        "failure": run.get("failure"), "log": run.get("log") if run.get("log") and Path(run["log"]).is_file() else None,
                        "history": history,
                       "stats": stats(item["port"]) if running and status == "Running" and "port" in item else None})
    bisyncs = []
    for item in read_list("bisyncs"):
        running = bisync_unit(item) in units
        key = f"bisync:{item['id']}"
        run = runs.get(key, {})
        status = run.get("status", "Ready")
        if status in ("Running", "Starting") and not running and not recently_starting(run):
            status = "Interrupted"
        history = record_history({**run, "status": status}) if status in (
            "Completed", "Failed", "Stopped", "Interrupted") else run.get("history", [])
        bisyncs.append({"id": item["id"], "order": task_positions[item["id"]],
                        "name": item["name"], "path1": item["path1"],
                        "path2": item["path2"], "resyncMode": item.get("resyncMode", "path1"),
                        "schedule": item.get("schedule"),
                        "running": running, "status": status if running or status != "Starting" else "Starting",
                        "startedAt": run.get("startedAt", ""), "finishedAt": run.get("finishedAt", ""),
                        "exitCode": run.get("exitCode"), "failure": run.get("failure"),
                        "resyncRun": bool(run.get("resyncMode")),
                        "log": run.get("log") if run.get("log") and Path(run["log"]).is_file()
                        else None,
                        "history": history,
                        "stats": stats(item["port"]) if running and status == "Running" and "port" in item else None})
    pipelines = []
    for item in read_list("pipelines"):
        unit = pipeline_unit(item)
        running = unit in units
        key = f"pipeline:{item['id']}"
        run = runs.get(key, {})
        status = run.get("status", "Ready")
        if status in ("Running", "Starting") and not running and not recently_starting(run):
            status = "Interrupted"
        history = record_history({**run, "status": status}) if status in (
            "Completed", "Failed", "Stopped", "Interrupted") else run.get("history", [])
        step = run.get("currentStep")
        step_name = None
        if step:
            source = read_list("tasks" if step.get("type") == "task" else "bisyncs")
            definition = next((entry for entry in source if entry["id"] == step.get("id")), None)
            step_name = definition.get("name") if definition else None
        pipelines.append({"id": item["id"], "name": item["name"], "steps": item["steps"],
                          "schedule": item.get("schedule"), "running": running, "status": status,
                          "step": run.get("step", 0), "total": run.get("total", len(item["steps"])),
                          "currentStepName": step_name, "failure": run.get("failure"),
                          "startedAt": run.get("startedAt", ""), "finishedAt": run.get("finishedAt", ""),
                          "history": history})
    result = {"mounts": mounts, "tasks": tasks, "activeTaskUnits": units, "pipelines": pipelines}
    if bisyncs:
        result["bisyncs"] = bisyncs
    return result


def main(argv):
    if len(argv) < 2:
        raise UserError("Missing command")
    args = list(argv[1:])
    if args[:1] == ["--config-dir"]:
        if len(args) < 3:
            raise UserError("Missing config directory")
        configure_storage(args[1])
        args = args[2:]
    if not args:
        raise UserError("Missing command")
    argv = [argv[0], *args]
    operation = argv[1]
    if operation == "worker":
        return worker(argv[2], argv[3] == "reverse")
    if operation == "bisync-worker":
        return bisync_worker(argv[2], argv[3])
    if operation == "scheduled-run":
        start_task(argv[2])
        return 0
    if operation == "scheduled-bisync-run":
        start_bisync(argv[2], "run")
        return 0
    if operation == "scheduled-pipeline-run":
        start_pipeline(argv[2])
        return 0
    if operation == "pipeline-worker":
        return pipeline_worker(argv[2])
    if operation == "mount-worker":
        return mount_worker(argv[2])
    if operation == "snapshot":
        result = snapshot()
    elif operation == "diagnostics":
        result = diagnostics()
    elif operation == "definitions":
        result = {"mounts": read_list("mounts"), "tasks": read_list("tasks"),
                  "bisyncs": read_list("bisyncs"),
                  "pipelines": read_list("pipelines"), "taskOrder": ordered_task_ids(),
                  "logging": logging_enabled()}
    elif operation in ("save-mount", "save-task", "save-bisync", "save-pipeline"):
        data = json.loads(argv[2])
        result = save_mount(data) if operation == "save-mount" else \
            save_task(data) if operation == "save-task" else \
            save_bisync(data) if operation == "save-bisync" else save_pipeline(data)
    elif operation == "convert-task":
        result = convert_task(json.loads(argv[2]))
    elif operation == "delete-mount":
        result = delete_mount(argv[2])
    elif operation == "delete-task":
        result = delete_task(argv[2])
    elif operation == "delete-bisync":
        result = delete_bisync(argv[2])
    elif operation == "delete-pipeline":
        result = delete_pipeline(argv[2])
    elif operation == "run-pipeline":
        result = start_pipeline(argv[2])
    elif operation == "stop-pipeline":
        result = stop_pipeline(argv[2])
    elif operation == "reorder-entry":
        result = reorder_entry(argv[2], argv[3], argv[4], argv[5])
    elif operation in ("mount", "unmount", "open"):
        result = operate_mount(argv[2], operation)
    elif operation in ("run", "reverse"):
        result = start_task(argv[2], operation == "reverse")
    elif operation in ("run-bisync", "resync-bisync"):
        result = start_bisync(argv[2], "resync" if operation == "resync-bisync" else "run")
    elif operation == "stop":
        result = stop_task(argv[2])
    elif operation == "stop-bisync":
        result = stop_bisync(argv[2])
    elif operation == "save-diagnostics":
        result = save_diagnostics(json.loads(argv[2]))
    elif operation == "open-logs":
        result = open_logs()
    elif operation in ("open-task-log", "open-mount-log", "open-bisync-log"):
        kind = {"open-task-log": "task", "open-mount-log": "mount", "open-bisync-log": "bisync"}[operation]
        result = open_logs(argv[2], kind)
    else:
        raise UserError("Unknown command")
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (UserError, KeyError, IndexError, ValueError) as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        sys.exit(1)

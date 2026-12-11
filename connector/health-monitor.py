"""Bounded, read-only health probe with rate-limited recovery of this service only."""
import http.cookiejar
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request

UNIT = os.environ.get("WA_SYSTEMD_UNIT", "whatsapp-connector.service")
BASE = os.environ.get('WA_PANEL_URL', 'http://127.0.0.1:5056')
ROOT = Path(os.environ.get('WA_STATE_DIR', Path.home() / '.local/share/whatsapp-connector'))
STATE = ROOT / "health-monitor.json"


def decision(previous, healthy, now, uptime):
    recent = [stamp for stamp in previous.get("restarts", []) if now - stamp < 21600]
    failures = previous.get("failures", 0) if 0 <= now - previous.get("checked_at", 0) < 300 else 0
    failures = 0 if healthy or uptime < 300 else failures + 1
    restart = (failures >= 3 and len(recent) < 3
               and (not recent or now - recent[-1] >= 1800))
    return {"checked_at": now, "failures": failures, "restarts": recent}, restart


def probe():
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        urllib.request.ProxyHandler({}))
    headers = {"Content-Type": "application/json", "Origin": BASE, "X-SOS-Request": "1"}
    logged_in = False
    try:
        req = urllib.request.Request(BASE + "/api/login",
            data=json.dumps({'temporary': True, "key": (ROOT / "access-key").read_text().strip()}).encode(),
            headers=headers)
        with opener.open(req, timeout=10) as response:
            response.read()
        logged_in = True
        with opener.open(BASE + "/api/health", timeout=12) as response:
            return json.load(response)
    finally:
        if logged_in:
            try:
                with opener.open(urllib.request.Request(BASE + "/api/logout",
                        data=b"{}", headers=headers), timeout=3) as response:
                    response.read()
            except Exception:
                pass


def memory_sample(props, health, proc_root=Path("/proc"), cgroup_root=Path("/sys/fs/cgroup")):
    """Counters only: no messages, addresses, credentials or process arguments."""
    sample = {"pid": int(props.get("MainPID", "0"))}
    group = props.get("ControlGroup", "")
    if group.startswith("/") and ".." not in Path(group).parts:
        for name, key in [("memory.current", "service_ram_bytes"),
                          ("memory.swap.current", "service_swap_bytes")]:
            try:
                sample[key] = int((cgroup_root / group.lstrip("/") / name).read_text())
            except (OSError, ValueError):
                pass
    try:
        status = (proc_root / str(sample["pid"]) / "status").read_text()
        for line in status.splitlines():
            for field, key in [("VmRSS:", "node_rss_bytes"), ("VmSwap:", "node_swap_bytes")]:
                if line.startswith(field):
                    sample[key] = int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    for key in ("heapUsed", "heapTotal", "external", "arrayBuffers"):
        value = health.get("memory", {}).get(key)
        if isinstance(value, int) and value >= 0:
            sample["node_" + key + "_bytes"] = value
    return sample


def record_memory(sample, now, path=None):
    """One sample per five minutes, bounded to the latest 24 hours (288 rows)."""
    path = path or ROOT / "memory-history.json"
    try:
        history = json.loads(path.read_text())
        if not isinstance(history, list):
            history = []
    except (OSError, ValueError):
        history = []
    history = [row for row in history if isinstance(row, dict)
               and isinstance(row.get("at"), (int, float)) and 0 <= now - row["at"] <= 86400]
    if history and now - history[-1]["at"] < 300:
        return
    history = (history + [{"at": now, **sample}])[-288:]
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(history) + "\n")
    temporary.replace(path)


def main():
    os.umask(0o077)
    result = subprocess.run(["systemctl", "--user", "show", UNIT,
        "-p", "ActiveState", "-p", "ActiveEnterTimestampMonotonic",
        "-p", "MainPID", "-p", "ControlGroup"],
        check=True, capture_output=True, text=True, timeout=8)
    props = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    # Respect deliberate stops; systemd Restart=on-failure handles crashed processes.
    if props.get("ActiveState") != "active":
        print(json.dumps({"event": "health_skipped", "state": props.get("ActiveState")}))
        return
    uptime = time.monotonic() - int(props["ActiveEnterTimestampMonotonic"]) / 1000000
    try:
        previous = json.loads(STATE.read_text())
    except (FileNotFoundError, ValueError):
        previous = {}
    try:
        health = probe()
    except Exception as error:
        health = {"ok": False, "reason": type(error).__name__}
    now = time.time()
    memory = memory_sample(props, health)
    try:
        record_memory(memory, now)
    except OSError:
        print(json.dumps({"event": "memory_history_unavailable"}))
    state, restart = decision(previous, health.get("ok") is True, now, uptime)
    if restart:
        subprocess.run(["systemctl", "--user", "--no-block", "restart", UNIT],
                       check=True, timeout=8)
        state["restarts"].append(now)
        state["failures"] = 0
    state["health"] = health
    state["memory"] = memory
    state["action"] = "restart" if restart else "none"
    temporary = STATE.with_suffix(".tmp")
    temporary.write_text(json.dumps(state) + "\n")
    temporary.replace(STATE)
    print(json.dumps({"event": "whatsapp_health", **state}))


if __name__ == "__main__":
    main()

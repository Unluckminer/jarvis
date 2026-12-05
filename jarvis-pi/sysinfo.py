"""Systemdaten des Pi für den Netz-Scan im HUD (nur Standardbibliothek, nur lesend)."""
import asyncio
import os
import shutil
import socket
import subprocess
import time
from pathlib import Path

# Anzeigename -> mögliche systemd-Units (erste aktive gewinnt)
SERVICES = {"jarvis": ["jarvis"], "tailscale": ["tailscaled"], "ssh": ["ssh", "sshd"]}


def _read(path: str):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return None


def _mem():
    info = {}
    for line in (_read("/proc/meminfo") or "").splitlines():
        key, _, val = line.partition(":")
        parts = val.split()
        if parts:
            info[key] = int(parts[0]) * 1024
    total = info.get("MemTotal", 0)
    return total - info.get("MemAvailable", 0), total


def _state(units: list[str]) -> str:
    try:
        out = subprocess.run(["systemctl", "is-active", *units], capture_output=True, text=True, timeout=3).stdout.split()
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    return "active" if "active" in out else (out[0] if out else "unknown")


def collect() -> dict:
    t0 = time.perf_counter()
    cores = os.cpu_count() or 1
    try:
        cpu = min(100, round(os.getloadavg()[0] / cores * 100))
    except OSError:
        cpu = 0
    raw_temp = _read("/sys/class/thermal/thermal_zone0/temp")
    used, total = _mem()
    disk = shutil.disk_usage("/")
    up = _read("/proc/uptime")
    return {
        "host": socket.gethostname(),
        "cpu": cpu,
        "cores": cores,
        "temp": round(int(raw_temp) / 1000, 1) if raw_temp and raw_temp.isdigit() else None,
        "mem_used": used,
        "mem_total": total,
        "disk_pct": round(disk.used / disk.total * 100),
        "uptime": int(float(up.split()[0])) if up else 0,
        "svc": {name: _state(units) for name, units in SERVICES.items()},
        "proc_ms": round((time.perf_counter() - t0) * 1000),
    }


async def snapshot() -> dict:
    return await asyncio.to_thread(collect)

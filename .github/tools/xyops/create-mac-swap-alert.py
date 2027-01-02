#!/usr/bin/env python3
"""Create the swap monitors and the alert mac_swap_high in xyOps, or remove them. See README.md.

XYOPS_ADMIN_KEY=... python3 create-mac-swap-alert.py [--remove]

The key must be allowed to create, or delete, plugins, monitors and alerts. It tries every step, prints
each result, and fails if one of them failed.
"""

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

MONITORS = {
    "mac_swap_used": ("Mac swap in use", "swap"),
    "mac_fseventsd_size": ("Mac fseventsd footprint", "footprint"),
    "mac_fseventsd_resident": ("Mac fseventsd resident size", "resident"),
    "mac_fseventsd_virtual": ("Mac fseventsd virtual size", "virtual"),
}
MESSAGE = ("{{bytes(monitors.mac_swap_used)}} of swap in use, and fseventsd takes {{bytes(monitors.mac_fseventsd_size)}}. "
           "No new job starts here. While no job runs, run: sudo /usr/local/libexec/xyops-restart-fseventsd. "
           "If that does not help, restart the machine.")


failed = []


def call(name, **body):
    request = urllib.request.Request(
        os.environ.get("XYOPS_URL", "http://100.125.144.4:5522") + f"/api/app/{name}/v1", json.dumps(body).encode(),
        {"Content-Type": "application/json", "X-API-Key": os.environ["XYOPS_ADMIN_KEY"]})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            answer = json.load(response)
    except (urllib.error.URLError, ValueError) as error:
        answer = {"code": "request", "description": str(error)}
    problem = (answer.get("description") or answer["code"]) if answer.get("code") else None
    if problem:
        failed.append(f"{name} {body['id']}: {problem}")
    print(name, body["id"], problem or "ok", flush=True)


if sys.argv[1:] == ["--remove"]:
    call("delete_alert", id="mac_swap_high")
    for name in MONITORS:
        call("delete_monitor", id=name)
    call("delete_plugin", id="mac_memory")
else:
    call("create_plugin", id="mac_memory", title="Mac swap and fseventsd size", type="monitor", groups=["mac"],
         command="/bin/sh", format="json", enabled=True, script=Path(__file__).with_name("mac-memory.sh").read_text())
    for name, (title, field) in MONITORS.items():
        call("create_monitor", id=name, title=title, source=f"commands.mac_memory.{field}", data_type="bytes",
             groups=["mac"], display=True, min_vert_scale=2**30)
    call("create_alert", id="mac_swap_high", title="Mac swap high", expression="monitors.mac_swap_used > 17179869184",
         message=MESSAGE, groups=["mac"], monitor_id="mac_swap_used", enabled=True, samples=2, limit_jobs=True,
         actions=[{"enabled": True, "condition": "alert_new", "type": "channel", "channel_id": "sev1"}])
if failed:
    sys.exit("Failed: " + "; ".join(failed))

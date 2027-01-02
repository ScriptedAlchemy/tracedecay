#!/usr/bin/env python3
"""Replace the script and the expression of the xyOps event fleetrun, or put the old ones back.

XYOPS_ADMIN_KEY=... python3 set-fleetrun-event.py REVISION SCRIPT EXPRESSION_FILE

REVISION is the event's current revision, so that an edit by someone else is not lost. The key must be
allowed to edit events.
"""

import json
import os
import sys
import urllib.request
from pathlib import Path


def call(path, body=None):
    request = urllib.request.Request(
        os.environ.get("XYOPS_URL", "http://100.125.144.4:5522") + "/api/app/" + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "X-API-Key": os.environ["XYOPS_ADMIN_KEY"]})
    with urllib.request.urlopen(request, timeout=20) as response:
        answer = json.load(response)
    if answer.get("code"):
        sys.exit(f"{path}: {answer.get('description')}")
    return answer


revision, script, expression = int(sys.argv[1]), Path(sys.argv[2]).read_text(), Path(sys.argv[3]).read_text().strip()
event = call("get_event/v1?id=fleetrun")["event"]
if event["revision"] != revision:
    sys.exit(f"fleetrun has revision {event['revision']}, not {revision}. Nothing was changed")
call("update_event/v1", {"id": "fleetrun", "params": {**event["params"], "script": script}, "expression": expression})
after = call("get_event/v1?id=fleetrun")["event"]
if after["params"]["script"] != script or after["expression"] != expression:
    sys.exit(f"fleetrun has revision {after['revision']} now, but not the requested content. Check it in xyOps")
changed = [name for name in event if name not in ("params", "expression", "revision", "modified", "username")
           and event[name] != after.get(name)]
print(f"fleetrun: revision {revision} is now {after['revision']}. Other fields that changed: {changed or 'none'}")

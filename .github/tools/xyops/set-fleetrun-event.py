#!/usr/bin/env python3
"""Replace the script and the expression of the xyOps event fleetrun, or put the old ones back.

XYOPS_ADMIN_KEY=... python3 set-fleetrun-event.py --save FOLDER
XYOPS_ADMIN_KEY=... python3 set-fleetrun-event.py REVISION SCRIPT EXPRESSION_FILE

The first saves both in a folder and prints the event's revision.

REVISION is the event's current revision. If someone else has saved the event since, this changes nothing
and fails. The key must be allowed to edit events.
"""

import json
import os
import sys
import urllib.request
from pathlib import Path


class Failed(SystemExit):
    """Ends this script with its text, unless someone catches it."""


def call(path, body=None):
    request = urllib.request.Request(
        os.environ.get("XYOPS_URL", "http://100.125.144.4:5522") + "/api/app/" + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "X-API-Key": os.environ["XYOPS_ADMIN_KEY"]})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            answer = json.load(response)
    except (OSError, ValueError) as error:
        raise Failed(f"{path}: {error}") from None
    if answer.get("code"):
        raise Failed(f"{path}: {answer.get('description')}")
    return answer


if sys.argv[1] == "--save":
    event, folder = call("get_event/v1?id=fleetrun")["event"], Path(sys.argv[2])
    folder.mkdir()  # It never replaces an older copy.
    (folder / "script").write_text(event["params"]["script"])
    (folder / "expression").write_text(event["expression"])
    sys.exit(print(event["revision"]))

revision, script, expression = int(sys.argv[1]), Path(sys.argv[2]).read_text(), Path(sys.argv[3]).read_text().strip()


def current():
    event = call("get_event/v1?id=fleetrun")["event"]
    if event["revision"] != revision:
        sys.exit(f"fleetrun has revision {event['revision']}, not {revision}. Nothing was changed")
    return event


event = current()
update = {"id": "fleetrun", "params": {**event["params"], "script": script}, "expression": expression}
# With `revision`, xyOps itself refuses the update if the event has another one. An xyOps that does not know this
# field ignores it, so look once more right before the update, and count the revisions after it.
current()
problem = ""
try:
    call("update_event/v1", {**update, "revision": revision})
except Failed as error:  # xyOps can fail after it has saved the event, or the answer can get lost.
    problem = f" xyOps answered with an error: {error}"
try:
    after = call("get_event/v1?id=fleetrun")["event"]
except Failed as error:
    sys.exit(f"Nobody can tell whether fleetrun has changed. Look at it in xyOps before you go on. {error}.{problem}")
if problem and after["revision"] == revision:
    sys.exit(f"fleetrun still has revision {revision}. Nothing was changed.{problem}")
if after["revision"] != revision + 1:
    sys.exit(f"fleetrun went from revision {revision} to {after['revision']}, so someone else saved it at the same time. "
             f"Compare both edits in the history of the event in xyOps.{problem}")
if after["params"]["script"] != script or after["expression"] != expression:
    sys.exit(f"fleetrun has revision {after['revision']} now, but not the requested content. Check it in xyOps.{problem}")
changed = [name for name in event if name not in ("params", "expression", "revision", "modified", "username")
           and event[name] != after.get(name)]
print(f"fleetrun: revision {revision} is now {after['revision']}, and the new worker is live. "
      f"Other fields that changed: {changed or 'none'}.{problem}")

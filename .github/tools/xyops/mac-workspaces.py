"""List or reclaim mac-job.sh scratch directories as the isolated Mac CI user."""

import json
import os
import re
import subprocess
from pathlib import Path


def workspaces(root: Path, remove: list[str]) -> list[str]:
    if not root.is_dir() or root.resolve() != root or root.stat().st_uid != os.getuid():
        return []
    # A child may still be shutting down after xyOps has stopped the launcher.
    processes = subprocess.check_output(["ps", "-U", str(os.getuid()), "-ww", "-o", "command="])
    result = []
    for path in root.iterdir():
        if not re.fullmatch(r"j[A-Za-z0-9]+\.[A-Za-z0-9]{8}", path.name):
            continue
        if path.is_symlink() or not path.is_dir() or os.fsencode(path) in processes:
            continue
        if remove:
            if path.name not in remove:
                continue
            # Bazel leaves read-only directories. Never chmod shared hard-linked files.
            subprocess.run(["find", "-P", str(path), "-type", "d", "!", "-perm", "-u+w",
                            "-exec", "chmod", "u+rwx", "{}", "+"], check=True, timeout=90)
            subprocess.run(["rm", "-rf", "--", str(path)], check=True, timeout=120)
        result.append(path.name)
    return result


if __name__ == "__main__":
    print(json.dumps(workspaces(Path.home() / "jobs", json.loads(os.environ["REMOVE_WORKSPACES"]))))

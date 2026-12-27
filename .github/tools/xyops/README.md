# Tests on the owner's machines

xyOps runs TraceDecay jobs on private machines, so they do not use GitHub's
shared runner slots. The dashboard is on the tailnet only.

| File | Runs on | Purpose |
| --- | --- | --- |
| `bridge.py` | Mac Studio | Starts and stops jobs, and posts results on GitHub |
| `event.sh` | ubuntu-main | The script of the xyOps event `t3linux` |
| `t3-linux.sh` | ubuntu-main | The **Linux tests** of `td-remote-t3-bazel.yml` |

## What runs

- Each new commit of the owner's own pull requests, merged into its base branch.
  Drafts run too.
- The newest commit on master. A running master job always finishes.

A push stops the pull request's older job. So does closing it. Pull requests
from forks and from other people never run here. GitHub's runners test those.

## Security

`bridge.py` uses the owner's `gh` login on the Mac Studio. That login never
reaches the machines that run tests. The bridge's xyOps key can only run and stop
jobs. Test jobs use an account without administrator rights. They run master's
copy of `t3-linux.sh`, so a pull request cannot change its own test script.

## Operate it

The LaunchAgent `com.scriptedalchemy.xyops-bridge` runs a copy of `bridge.py`
from `~/.config/xyops`. Copy the file there and restart the agent after a change:

```sh
cp .github/tools/xyops/bridge.py ~/.config/xyops/bridge.py
launchctl kickstart -k gui/$(id -u)/com.scriptedalchemy.xyops-bridge
tail ~/.config/xyops/bridge.log
```

To run another branch by hand, open **T3 Linux tests** in xyOps and enter its name.

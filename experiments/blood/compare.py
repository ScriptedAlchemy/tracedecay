"""Load the experimental C symbols only in this disposable Node process."""
import os
from pathlib import Path
import subprocess

root = Path.cwd() / "experiments/blood"
addon = root.parents[1] / "crates/tracedecay-engine-node/tracedecay_engine_node.node"
result = subprocess.run(
    ["node", root / "queries.cjs", addon],
    env={**os.environ, "DYLD_INSERT_LIBRARIES": str(root / "libwalk.dylib")},
    stdout=subprocess.PIPE,
    text=True,
    check=True,
)
print(result.stdout, end="")
if "verified empty_ns=" not in result.stdout:
    raise SystemExit("No differential walk executed. Check the blood_probe rustc flag.")

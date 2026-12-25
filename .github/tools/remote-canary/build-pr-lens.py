"""Build from the t3-plugins root using only the supplied host's plugin API."""

import os
import subprocess
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

# The plugin loads t3_api/build over HTTP. Bind before starting pnpm so the
# first manifest request needs no retry and parallel builds get distinct ports.
handler = partial(SimpleHTTPRequestHandler, directory=sys.argv[1])
with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        subprocess.run(
            ["pnpm", "--filter", "@t3tools/plugin-pr-lens", "run", "build"],
            env={**os.environ, "T3_API_URL": f"http://127.0.0.1:{server.server_port}"},
            check=True,
        )
    finally:
        server.shutdown()

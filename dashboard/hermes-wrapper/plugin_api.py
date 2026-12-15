"""Hermes exposes the dashboard iframe at /api/plugins/tracedecay/embed/.
The /dashboard-url route returns that same-origin path. Hermes handles user
authentication and the wrapper keeps the daemon credential on the server.

Configuration (environment always wins, then deploy-time defaults below):

- ``TRACEDECAY_DASHBOARD_URL``      launch URL (with its ``token``) of an
  existing server to use instead of launching one
- ``TRACEDECAY_BIN``                path to the tracedecay binary
- ``TRACEDECAY_DASHBOARD_PROJECT``  project root/store to serve. When unset,
  the wrapper uses the Hermes process cwd. Hermes homes and profiles never
  select a TraceDecay project or store.

Use ``TRACEDECAY_*`` environment variables for runtime configuration.
"""

from __future__ import annotations

import http.client
import importlib.util
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response, StreamingResponse


def _load_embed_proxy():
    """Load the sibling ``embed_proxy.py`` by path. Hermes imports this file
    through ``spec_from_file_location``, so its directory is not on
    ``sys.path``."""
    path = Path(__file__).with_name("embed_proxy.py")
    spec = importlib.util.spec_from_file_location(f"{__name__}_embed_proxy", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_embed_proxy_module = _load_embed_proxy()
DASHBOARD_EMBED_PATH = _embed_proxy_module.DASHBOARD_EMBED_PATH
dashboard_upstream = _embed_proxy_module.dashboard_upstream
embed_upstream_path = _embed_proxy_module.embed_upstream_path
is_event_stream = _embed_proxy_module.is_event_stream
is_html_content_type = _embed_proxy_module.is_html_content_type
rewrite_dashboard_html = _embed_proxy_module.rewrite_dashboard_html


router = APIRouter()

logger = logging.getLogger(__name__)

# Deploy-time defaults, rewritten in the installed copy by
# `tracedecay install --agent hermes` (crates/tracedecay-agent-hosts/src/agents/hermes/dashboard_wrapper.rs in the
# tracedecay repo): the installer pins only the binary that performed the
# install. TRACEDECAY_BIN is still overridable at runtime.
DEPLOYED_TRACEDECAY_BIN = None

_LISTENING_URL_RE = re.compile(r"\blistening on[ \t]+(https?://\S+)")


def _env(name: str) -> str | None:
    """Read TRACEDECAY_<name>."""
    return os.environ.get(f"TRACEDECAY_{name}")


_LAUNCH_TIMEOUT_SECONDS = 30.0
_PROXY_TIMEOUT_SECONDS = 30.0
_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "host",
        "content-length",
    }
)
_READY_TIMEOUT_SECONDS = 30.0
_READY_POLL_INTERVAL_SECONDS = 0.25
_LAUNCH_RETRY_BACKOFF_SECONDS = 30.0

_lock = threading.Lock()
_upstream_origin: tuple[str, dict[str, str]] | None = None
_last_launch_failure: tuple[float, str] | None = None


def _find_tracedecay_bin() -> str | None:
    explicit = _env("BIN")
    if explicit and Path(explicit).is_file():
        return explicit
    if DEPLOYED_TRACEDECAY_BIN and Path(DEPLOYED_TRACEDECAY_BIN).is_file():
        return DEPLOYED_TRACEDECAY_BIN
    return shutil.which("tracedecay")


def _project_root() -> str:
    return _env("DASHBOARD_PROJECT") or os.getcwd()


def _launch_dashboard() -> tuple[str, dict[str, str]]:
    binary = _find_tracedecay_bin()
    if not binary:
        raise HTTPException(
            status_code=503,
            detail=(
                "tracedecay binary not found. Install tracedecay or set "
                "TRACEDECAY_BIN / TRACEDECAY_DASHBOARD_URL."
            ),
        )
    project = _project_root()
    cmd = [
        binary,
        "dashboard",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--path",
        project,
    ]
    try:
        launch = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=_LAUNCH_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HTTPException(
            status_code=503,
            detail=f"tracedecay dashboard failed to start for project {project!r}: {exc}",
            headers={"Retry-After": "5"},
        ) from exc

    announcement = _LISTENING_URL_RE.search(launch.stdout)
    if launch.returncode != 0 or announcement is None:
        reason = (
            f"exit status {launch.returncode}" if launch.returncode else "no dashboard URL"
        )
        error_lines = launch.stderr.splitlines()[-5:]
        if error_lines:
            reason += ": " + " / ".join(error_lines)
        raise HTTPException(
            status_code=503,
            detail=f"tracedecay dashboard failed to start for project {project!r}: {reason}",
            headers={"Retry-After": "5"},
        )

    base, headers = dashboard_upstream(announcement.group(1))
    _wait_until_ready(base, headers, project)
    logger.info("tracedecay dashboard ready at %s (project %s)", base, project)
    return base, headers


def _wait_until_ready(
    base: str,
    headers: dict[str, str],
    project: str,
) -> None:
    deadline = time.monotonic() + _READY_TIMEOUT_SECONDS
    last_error = "no response"
    while time.monotonic() < deadline:
        try:
            request = urllib.request.Request(
                f"{base}/api/capabilities", method="GET", headers=headers
            )
            with urllib.request.urlopen(request, timeout=2.0) as response:
                if 200 <= response.status < 300:
                    return
                last_error = f"HTTP {response.status}"
        except (OSError, http.client.HTTPException) as exc:
            last_error = str(exc)
        time.sleep(_READY_POLL_INTERVAL_SECONDS)
    raise HTTPException(
        status_code=503,
        detail=(
            f"tracedecay dashboard for project {project!r} did not become "
            f"ready within {_READY_TIMEOUT_SECONDS:.0f}s: {last_error}"
        ),
        headers={"Retry-After": "5"},
    )


def _upstream() -> tuple[str, dict[str, str]]:
    configured = _env("DASHBOARD_URL")
    if configured:
        return dashboard_upstream(configured)
    global _upstream_origin, _last_launch_failure
    with _lock:
        if _upstream_origin is not None:
            return _upstream_origin
        if _last_launch_failure is not None:
            failed_at, detail = _last_launch_failure
            remaining = _LAUNCH_RETRY_BACKOFF_SECONDS - (time.monotonic() - failed_at)
            if remaining > 0:
                raise HTTPException(
                    status_code=503,
                    detail=(
                        f"tracedecay dashboard launch failed recently; retrying in "
                        f"{remaining:.0f}s. Last error: {detail}"
                    ),
                )
            _last_launch_failure = None
        try:
            _upstream_origin = _launch_dashboard()
        except HTTPException as exc:
            _last_launch_failure = (time.monotonic(), str(exc.detail))
            raise
        return _upstream_origin


def _forget_upstream(upstream: tuple[str, dict[str, str]]) -> None:
    global _upstream_origin
    with _lock:
        if _upstream_origin is upstream:
            _upstream_origin = None


@router.get("/dashboard-url")
def get_dashboard_url() -> JSONResponse:
    """Return the same-origin embed path for the Hermes iframe mount.

    The upstream loopback server is started here so a launch failure is a typed
    503 rather than a later iframe 502. The URL itself is always the Hermes
    proxy path, never ``http://127.0.0.1``.
    """
    _upstream()
    return JSONResponse({"url": DASHBOARD_EMBED_PATH})


_EMBED_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]


@router.api_route("/embed", methods=_EMBED_METHODS)
@router.api_route("/embed/", methods=_EMBED_METHODS)
def embed_dashboard_root(request: Request) -> Response:
    return _embed_proxy(request, "")


@router.api_route("/embed/{path:path}", methods=_EMBED_METHODS)
async def embed_dashboard(path: str, request: Request) -> Response:
    body = None if request.method in {"GET", "HEAD"} else await request.body()
    return await run_in_threadpool(_embed_proxy, request, path, body)


def _embed_proxy(request: Request, subpath: str, body: bytes | None = None) -> Response:
    accept = request.headers.get("accept", "")
    upstream_path = embed_upstream_path(subpath)
    timeout = (
        None
        if is_event_stream(upstream_path, accept)
        else _PROXY_TIMEOUT_SECONDS
    )
    retry_read = request.method in {"GET", "HEAD"}
    while True:
        upstream = _upstream()
        try:
            return _embed_once(upstream, request, upstream_path, body, accept, timeout)
        except (OSError, http.client.HTTPException) as exc:
            _forget_upstream(upstream)
            if not retry_read:
                logger.warning("tracedecay dashboard embed proxy failed: %s", exc)
                raise HTTPException(
                    status_code=502,
                    detail=f"tracedecay dashboard unreachable: {exc}",
                ) from exc
            retry_read = False
            logger.warning(
                "tracedecay dashboard embed proxy failed (%s); retrying once", exc
            )


def _embed_once(
    upstream: tuple[str, dict[str, str]],
    request: Request,
    upstream_path: str,
    body: bytes | None,
    accept: str,
    timeout: float | None,
) -> Response:
    base, credential = upstream
    query = request.url.query
    url = f"{base}{upstream_path}" + (f"?{query}" if query else "")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise HTTPException(status_code=502, detail="invalid upstream URL scheme")
    headers: dict[str, str] = dict(credential)
    content_type = request.headers.get("content-type")
    if content_type:
        headers["Content-Type"] = content_type
    if accept:
        headers["Accept"] = accept
    last_event_id = request.headers.get("last-event-id")
    if last_event_id:
        headers["Last-Event-ID"] = last_event_id
    req = urllib.request.Request(
        url,
        data=None if request.method in {"GET", "HEAD"} else body,
        method=request.method,
        headers=headers,
    )
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)  # noqa: S310, loopback/configured upstream only
    except urllib.error.HTTPError as exc:
        with exc:
            error_body = exc.read()
        media = "application/octet-stream"
        if exc.headers is not None:
            media = exc.headers.get("Content-Type") or media
        if is_html_content_type(media):
            return Response(
                content=rewrite_dashboard_html(
                    error_body.decode("utf-8", errors="replace")
                ),
                status_code=exc.code,
                media_type="text/html; charset=utf-8",
            )
        return Response(content=error_body, status_code=exc.code, media_type=media)

    media = resp.headers.get("Content-Type", "application/octet-stream")
    if is_html_content_type(media):
        with resp:
            payload = rewrite_dashboard_html(resp.read().decode("utf-8", errors="replace"))
        return Response(content=payload, status_code=resp.status, media_type=media)

    def iterate() -> Any:
        try:
            while True:
                chunk = resp.read(65_536)
                if not chunk:
                    break
                yield chunk
        except (OSError, http.client.HTTPException):
            _forget_upstream(upstream)
            raise
        finally:
            resp.close()

    outbound = {
        key: value
        for key, value in resp.headers.items()
        if key.lower() not in _HOP_BY_HOP_HEADERS
    }
    return StreamingResponse(
        iterate(),
        status_code=resp.status,
        headers=outbound,
        media_type=media,
    )

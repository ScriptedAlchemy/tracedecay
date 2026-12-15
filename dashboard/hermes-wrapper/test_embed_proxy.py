"""Falsifiable tests for the Hermes same-origin dashboard embed proxy."""

from __future__ import annotations

import base64
import http.server
import importlib.util
import json
import os
import shlex
import shutil
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path

from embed_proxy import (
    DASHBOARD_EMBED_PATH,
    EMBED_MOUNT,
    dashboard_bridge_script,
    dashboard_upstream,
    embed_upstream_path,
    is_event_stream,
    is_html_content_type,
    rewrite_dashboard_html,
)

WRAPPER_DIR = Path(__file__).resolve().parent


class DashboardUpstreamTests(unittest.TestCase):
    def test_launch_token_becomes_the_basic_credential(self) -> None:
        self.assertEqual(
            dashboard_upstream("http://127.0.0.1:7341/?token=ab12"),
            (
                "http://127.0.0.1:7341",
                {"Authorization": "Basic dHJhY2VkZWNheTphYjEy"},
            ),
        )

    def test_tokenless_url_carries_no_credential(self) -> None:
        self.assertEqual(
            dashboard_upstream("http://127.0.0.1:7341/"),
            ("http://127.0.0.1:7341", {}),
        )


class EmbedPathTests(unittest.TestCase):
    def test_upstream_path_strips_the_embed_prefix_only(self) -> None:
        self.assertEqual(embed_upstream_path(""), "/")
        self.assertEqual(embed_upstream_path("/"), "/")
        self.assertEqual(embed_upstream_path("delivery"), "/delivery")
        self.assertEqual(embed_upstream_path("api/events"), "/api/events")
        self.assertEqual(
            embed_upstream_path("api/events/delivery-ack"),
            "/api/events/delivery-ack",
        )


class HtmlRewriteTests(unittest.TestCase):
    def test_rewrites_root_assets_and_injects_the_api_bridge(self) -> None:
        html = (
            "<!doctype html><html><head>"
            '<link href="/index.css" rel="stylesheet">'
            '<script src="/index.js"></script>'
            "</head><body></body></html>"
        )
        rewritten = rewrite_dashboard_html(html)
        self.assertIn(f'<link href="{EMBED_MOUNT}/index.css"', rewritten)
        self.assertIn(f'<script src="{EMBED_MOUNT}/index.js"', rewritten)
        self.assertIn(dashboard_bridge_script(), rewritten)
        head = rewritten.lower().find("<head>")
        script_at = rewritten.find(dashboard_bridge_script())
        self.assertGreater(script_at, head)

    def test_leaves_protocol_relative_and_absolute_urls_alone(self) -> None:
        html = (
            "<head>"
            '<script src="//cdn.example/app.js"></script>'
            '<link href="https://example.test/app.css">'
            "</head>"
        )
        rewritten = rewrite_dashboard_html(html)
        self.assertIn('src="//cdn.example/app.js"', rewritten)
        self.assertIn('href="https://example.test/app.css"', rewritten)


@unittest.skipIf(
    importlib.util.find_spec("fastapi") is None,
    "fastapi is not installed in this environment",
)
class DeployedPluginTests(unittest.TestCase):
    def setUp(self) -> None:
        """Load a deployed copy the way Hermes does: by file path under its
        plugin module name, with the plugin directory off ``sys.path``."""
        deployed = tempfile.TemporaryDirectory()
        self.addCleanup(deployed.cleanup)
        self.dashboard_dir = Path(deployed.name)
        for name in ("plugin_api.py", "embed_proxy.py"):
            shutil.copy(WRAPPER_DIR / name, self.dashboard_dir / name)
        module_name = "hermes_dashboard_plugin_tracedecay"
        spec = importlib.util.spec_from_file_location(
            module_name, self.dashboard_dir / "plugin_api.py"
        )
        assert spec is not None and spec.loader is not None
        self.plugin = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = self.plugin
        self.addCleanup(sys.modules.pop, module_name, None)
        spec.loader.exec_module(self.plugin)


class PluginApiContractTests(DeployedPluginTests):
    def test_embed_helpers_come_from_the_deployed_sibling(self) -> None:
        self.assertEqual(
            self.plugin.dashboard_upstream.__code__.co_filename,
            str(self.dashboard_dir / "embed_proxy.py"),
        )
        self.assertEqual(
            self.plugin.dashboard_upstream("http://127.0.0.1:7341/?token=ab12"),
            (
                "http://127.0.0.1:7341",
                {"Authorization": "Basic dHJhY2VkZWNheTphYjEy"},
            ),
        )

    def test_launcher_lookup_ignores_checkout_builds(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            plugin = Path(root) / "dashboard" / "plugin_api.py"
            candidate = Path(root) / "tracedecay_engine/target/release/tracedecay"
            candidate.parent.mkdir(parents=True)
            candidate.touch(mode=0o755)
            with (
                unittest.mock.patch.object(self.plugin, "__file__", str(plugin)),
                unittest.mock.patch.dict(os.environ, {"TRACEDECAY_BIN": "", "PATH": ""}),
            ):
                self.assertIsNone(self.plugin._find_tracedecay_bin())

    def test_get_dashboard_url_never_returns_loopback(self) -> None:
        external = {"TRACEDECAY_DASHBOARD_URL": "http://127.0.0.1:59999/?token=t"}
        with unittest.mock.patch.dict(os.environ, external):
            response = self.plugin.get_dashboard_url()
        payload = json.loads(bytes(response.body).decode("utf-8"))
        self.assertEqual(payload["url"], DASHBOARD_EMBED_PATH)
        self.assertNotIn("127.0.0.1", payload["url"])


class DashboardLifecycleTests(DeployedPluginTests):
    def setUp(self) -> None:
        super().setUp()
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        app.include_router(self.plugin.router, prefix="/api/plugins/tracedecay")
        self.client = self.enterContext(TestClient(app))
        self.launcher = self.dashboard_dir / "tracedecay"
        self.launch_log = self.dashboard_dir / "launches"
        self.enterContext(
            unittest.mock.patch.dict(
                os.environ,
                {
                    "TRACEDECAY_BIN": str(self.launcher),
                    "TRACEDECAY_DASHBOARD_PROJECT": str(self.dashboard_dir),
                    "TRACEDECAY_DASHBOARD_URL": "",
                    "no_proxy": "127.0.0.1",
                },
            )
        )

    def _write_launcher(self, url: str, *, exit_code: int = 0, stderr: str = "") -> None:
        announcement = f"tracedecay dashboard already listening on {url}"
        self.launcher.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' \"$*\" >> {shlex.quote(str(self.launch_log))}\n"
            f"printf '%s\\n' {shlex.quote(announcement)}\n"
            f"printf '%s\\n' {shlex.quote(stderr)} >&2\n"
            f"exit {exit_code}\n",
            encoding="utf-8",
        )
        self.launcher.chmod(0o700)

    def _serve_dashboard(
        self, token: str, *, warmup: bool = False
    ) -> tuple[http.server.ThreadingHTTPServer, str, list[str], list[bytes]]:
        credential = "Basic " + base64.b64encode(f"tracedecay:{token}".encode()).decode()
        reads: list[str] = []
        writes: list[bytes] = []

        class DashboardHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def _authorized(self) -> bool:
                if self.headers.get("Authorization") == credential:
                    return True
                self.send_error(401)
                return False

            def do_GET(self) -> None:
                if self._authorized():
                    reads.append(self.path)
                    if warmup and reads == ["/api/capabilities"]:
                        self.send_error(503)
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    self.wfile.write(token.encode())

            def do_POST(self) -> None:
                if self._authorized():
                    writes.append(self.rfile.read(int(self.headers["Content-Length"])))
                    self.close_connection = True

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DashboardHandler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/?token={token}"
        return server, url, reads, writes

    def test_reuses_ready_daemon_after_launcher_exits(self) -> None:
        _, url, reads, _ = self._serve_dashboard("original", warmup=True)
        self._write_launcher(url)

        discovery = self.client.get("/api/plugins/tracedecay/dashboard-url")
        self.assertEqual(discovery.status_code, 200, discovery.text)
        self.assertEqual(discovery.json(), {"url": DASHBOARD_EMBED_PATH})
        for path in ("api/view?filter=open", "api/view"):
            response = self.client.get(
                f"{DASHBOARD_EMBED_PATH}{path}", headers={"Authorization": "Basic other"}
            )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.text, "original")
        self.assertEqual(
            reads,
            ["/api/capabilities", "/api/capabilities", "/api/view?filter=open", "/api/view"],
        )
        self.assertEqual(
            self.launch_log.read_text().splitlines(),
            [f"dashboard --host 127.0.0.1 --port 0 --path {self.dashboard_dir}"],
        )

    def test_read_refreshes_a_stale_daemon_url(self) -> None:
        old, url, _, _ = self._serve_dashboard("original")
        self._write_launcher(url)
        self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "original")
        _, replacement, reads, _ = self._serve_dashboard("replacement")
        self._write_launcher(replacement)
        old.shutdown()
        old.server_close()

        for _ in range(2):
            response = self.client.get(DASHBOARD_EMBED_PATH)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.text, "replacement")
        self.assertEqual(reads, ["/api/capabilities", "/", "/"])
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 2)

    def test_lost_mutation_response_is_never_replayed(self) -> None:
        _, url, _, writes = self._serve_dashboard("original")
        self._write_launcher(url)
        self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "original")
        _, replacement, _, replacement_writes = self._serve_dashboard("replacement")
        self._write_launcher(replacement)

        failed = self.client.post(f"{DASHBOARD_EMBED_PATH}api/write", content=b"mutation")
        self.assertEqual(failed.status_code, 502, failed.text)
        self.assertEqual(writes, [b"mutation"])
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 1)

        self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "replacement")
        self.assertEqual(replacement_writes, [])
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 2)

    def test_configured_url_is_authoritative_even_when_unreachable(self) -> None:
        _, url, _, _ = self._serve_dashboard("original")
        self._write_launcher(url)
        self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "original")
        configured, configured_url, reads, _ = self._serve_dashboard("configured")
        with unittest.mock.patch.dict(os.environ, {"TRACEDECAY_DASHBOARD_URL": configured_url}):
            self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "configured")
            self.assertEqual(reads, ["/"])
            configured.shutdown()
            configured.server_close()
            failed = self.client.get(DASHBOARD_EMBED_PATH)
            self.assertEqual(failed.status_code, 502, failed.text)
        self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "original")
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 1)

    def test_failed_launcher_preserves_diagnostics_and_backoff(self) -> None:
        _, url, reads, _ = self._serve_dashboard("original")
        self._write_launcher(url, exit_code=7, stderr="dashboard package is missing")

        first = self.client.get("/api/plugins/tracedecay/dashboard-url")
        self.assertEqual(first.status_code, 503, first.text)
        self.assertEqual(first.headers["Retry-After"], "5")
        self.assertIn("exit status 7: dashboard package is missing", first.json()["detail"])
        self.assertEqual(reads, [])

        self._write_launcher(url)
        cached = self.client.get(DASHBOARD_EMBED_PATH)
        self.assertEqual(cached.status_code, 503, cached.text)
        self.assertIn("failed recently", cached.json()["detail"])
        self.assertIn("dashboard package is missing", cached.json()["detail"])
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 1)

        with unittest.mock.patch.object(self.plugin, "_LAUNCH_RETRY_BACKOFF_SECONDS", 0):
            self.assertEqual(self.client.get(DASHBOARD_EMBED_PATH).text, "original")
        self.assertEqual(len(self.launch_log.read_text().splitlines()), 2)


class ContentTypeTests(unittest.TestCase):
    def test_html_detection(self) -> None:
        self.assertTrue(is_html_content_type("text/html; charset=utf-8"))
        self.assertTrue(is_html_content_type("application/xhtml+xml"))
        self.assertFalse(is_html_content_type("application/json"))
        self.assertFalse(is_html_content_type(None))

    def test_event_stream_detection(self) -> None:
        self.assertTrue(is_event_stream("/api/events", "text/html"))
        self.assertTrue(is_event_stream("/other", "text/event-stream"))
        self.assertFalse(is_event_stream("/api/events/delivery-ack", "application/json"))


if __name__ == "__main__":
    unittest.main()

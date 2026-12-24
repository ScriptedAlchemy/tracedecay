"""Check the units and populations reported by the installed ingestion matrix."""

from pathlib import Path
import runpy
import unittest


summarize = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts" /
                               "bench-installed-ingestion.py"))["summarize"]


def combined():
    def delivery(stage, rows, elapsed):
        samples = {"hooks": [elapsed], "mcp": [elapsed / 10]}
        if stage == "burst":
            samples["hosted-commit"] = [500]
        return dict(stage=stage, rows=rows, bytes=rows * 30, samples=samples, queueMs=list(range(rows)))

    startup = dict(stage="startup", samples={"standalone-start": [50]})
    cold = dict(phase=0, count=2, rounds=1, hosted={}, readyMs=50, firstWaitMs=120,
                rowsPerStore=6, bytesPerStore=180, ticksPerSecond=100,
                idleWork=[dict(cpuTicks=5), dict(cpuTicks=15)],
                intervals=[startup, delivery("cold", 4, 2000), dict(stage="idle", samples={"elapsed": [2000]}),
                           delivery("burst", 2, 100)])
    restart = dict(phase=1, hosted={}, readyMs=25, firstWaitMs=40,
                   rowsPerStore=8, bytesPerStore=240,
                   intervals=[startup, delivery("restart", 2, 1000),
                              dict(stage="recovery", samples={"crash-replay-erase": [400]})])
    return dict(mode="both", phases=[cold, restart], wallS=10, userS=3, systemS=1,
                peakProcessKiB=8192, readBlocks=8, writeBlocks=16)


class InstalledIngestionTests(unittest.TestCase):
    def test_restart_counts_only_new_receipts_and_never_pools_live_queries(self):
        metrics = summarize([combined()])
        self.assertEqual(metrics["burst.mcpMs"]["p95"], 10)
        self.assertEqual(metrics["cold.ackPerSec"]["median"], 2)
        self.assertEqual(metrics["restart.ackBytesPerSec"]["median"], 60)
        self.assertEqual(metrics["burst.ackPerSec"]["median"], 20)
        self.assertEqual(metrics["burst.hostedPerSec"]["median"], 4)
        self.assertEqual(metrics["idle.cpuPercentOfOneCore"]["median"], 10)

    def test_incomplete_measurements_are_rejected(self):
        run = combined()
        run["phases"][1]["bytesPerStore"] += 1
        with self.assertRaisesRegex(ValueError, "totals"):
            summarize([run])
        run = combined()
        run["phases"][0]["intervals"].pop()
        with self.assertRaisesRegex(ValueError, "intervals"):
            summarize([run])

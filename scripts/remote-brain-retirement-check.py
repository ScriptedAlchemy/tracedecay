#!/usr/bin/env python3
"""Check whether unsettled Remote Brain work blocks listener retirement.

Read-only. The only input is the supported `tracedecay remote status --json`
read, run against the live daemon of the selected profile (or a saved copy of
that output via --status-file). Nothing is drained, replayed, exported,
deleted or rewritten here; the report names the supported CLI step that
clears each blocker.

Verdicts, one per profile:
  unused   no Remote Brain enrollment; stopping the listener changes nothing.
  clear    enrolled, and no frame is pending, quarantined, gapped or under
           recovery. Any caller that still needs the listener also has to move.
           Enrollment, fences, receipts and replayed observations stay in the
           profile and remain available after re-enabling the listener.
  blocked  disabling now would leave frames that only the Remote Brain
           transport can move or settle.
  unknown  the status read is missing, incomplete or malformed.

Exit status: 0 when every profile is unused or clear, 2 when any is blocked,
3 when any is unknown (unknown wins over blocked).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

EXIT_CLEAR = 0
EXIT_BLOCKED = 2
EXIT_UNKNOWN = 3

DRAIN = (
    "tracedecay remote drain --endpoint <authority>/remote/ --credential-file <enrollment> "
    "--trust-root-file <root.pem> --request-file <discovery.json>"
)
REPLAY = (
    "tracedecay remote replay-pending --endpoint <authority>/remote/ --credential-file <enrollment> "
    "--trust-root-file <root.pem> --request-file <replay-pending.json>"
)
# Both read the running daemon's own records over its loopback application and
# need no Remote Brain listener, enrollment credential or query policy.
EXPORT = "tracedecay remote export --output <new-file>.jsonl"
LEDGER = "tracedecay remote ledger --project-id <project> --observation-id <observation>"

# Records the profile keeps whichever verdict applies; listed so the manifest
# states what a later re-enable or export must still account for.
RETAINED = [
    "brain, node and enrollment identities with grant and enrollment revisions",
    "revocations and unredeemed-grant revocations",
    "writer fences, replay policy and query policy",
    "encrypted spool frames with sequence and predecessor event ids",
    "replay receipts and commit sequences",
    "replayed observations in the project session store",
    "remote deletion records",
]


def canonical_digest(value: object) -> str:
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_status(raw: bytes) -> object:
    # A later field must never conceal an earlier pending count or incomplete coverage.
    def unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("duplicate field in remote status")
        return fields

    data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    # Reject escaped unpaired surrogates before computing the canonical UTF-8 digest.
    json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    return data


def timestamp(value: object) -> bool:
    return type(value) is int and -(2**63) <= value < 2**63


def positive_revision(value: object) -> bool:
    return type(value) is int and 0 < value < 2**64


def canonical_id(value: object) -> bool:
    return (isinstance(value, str) and 0 < len(value.encode("utf-8")) <= 512
            and value.strip() == value and not any(unicodedata.category(c) == "Cc" for c in value))


def valid_fence(fence: object) -> bool:
    return (isinstance(fence, dict)
            and all(canonical_id(fence.get(k)) for k in ("brain_id", "shard_id", "generation_id", "authority_node_id"))
            and positive_revision(fence.get("placement_revision"))
            and positive_revision(fence.get("authority_epoch")))


# CurrentRemoteAuthorityStateV1 distinguishes an unavailable authority from incomplete evidence.
AUTHORITY_REASONS = (
    "registry_unavailable", "placement_unknown", "writer_authority_unpublished",
    "authority_unreachable", "authority_authentication_failed", "caller_authentication_failed",
    "enrollment_expired", "enrollment_revoked", "insufficient_capability", "scope_mismatch",
    "fence_unverified", "protocol_incompatible",
)


def valid_authority(authority: object) -> bool:
    if not isinstance(authority, dict):
        return False
    value = authority.get("value")
    if not isinstance(value, dict) or not timestamp(value.get("observed_at")):
        return False
    state = authority.get("state")
    if state == "available":
        return valid_fence(value.get("fence")) and positive_revision(value.get("credential_revision"))
    if state == "unavailable":
        return value.get("reason") in AUTHORITY_REASONS
    missing = value.get("missing")
    fence = value.get("known_fence")
    return (state == "partial" and isinstance(missing, list) and bool(missing)
            and all(reason in AUTHORITY_REASONS for reason in missing)
            and (fence is None or valid_fence(fence)))


def read_status(binary: str, data_dir: str | None) -> tuple[object | None, str | None]:
    env = dict(os.environ)
    if data_dir:
        env["TRACEDECAY_DATA_DIR"] = data_dir
        env["TRACEDECAY_GLOBAL_DB"] = str(Path(data_dir) / "global.db")
    try:
        completed = subprocess.run(
            [binary, "remote", "status", "--json"],
            env=env,
            capture_output=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return None, f"status read failed: {error}"
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout).decode("utf-8", "replace").strip().splitlines()[-1:] or [""]
        return None, f"tracedecay remote status exited {completed.returncode}: {detail[0]}"
    try:
        return parse_status(completed.stdout), None
    except (ValueError, RecursionError) as error:
        return None, f"status output is not JSON: {error}"


def evaluate(read: object) -> dict[str, object]:
    """Pure decision over one `remote status --json` value."""
    # With neither a listener nor registered nodes or grants the daemon emits
    # a unit variant. Reject extra fields that could conceal pending work.
    if read == {"kind": "unconfigured"}:
        return {"verdict": "unused", "reasons": ["Remote Brain is unconfigured"], "steps": []}
    if not isinstance(read, dict) or read.get("kind") != "observed":
        kind = read.get("kind") if isinstance(read, dict) else None
        return {"verdict": "unknown", "reasons": [f"status is not observed (kind={kind!r})"], "steps": []}
    status = read.get("status")
    spool = status.get("spool") if isinstance(status, dict) else None
    if read.get("coverage") != "complete" or not isinstance(spool, dict):
        return {"verdict": "unknown", "reasons": ["status coverage is not complete"], "steps": []}
    pending = spool.get("pending_count")
    quarantined = spool.get("quarantined_count")
    gap = spool.get("has_sequence_gap")
    flags = (
        gap, status.get("enrollment_configured"), status.get("replay_coverage_complete"),
        status.get("recovery_required"), status.get("failover_in_progress"),
    )
    if any(type(count) is not int or not 0 <= count < 2**64 for count in (pending, quarantined)):
        return {"verdict": "unknown", "reasons": ["missing or invalid spool counters"], "steps": []}
    if any(type(flag) is not bool for flag in flags):
        return {"verdict": "unknown", "reasons": ["missing or invalid status flags"], "steps": []}
    authority = status.get("authority")
    if (
        read.get("listener") not in ("serving", "disabled", "degraded")
        or not timestamp(status.get("observed_at"))
        or not valid_authority(authority)
    ):
        return {"verdict": "unknown", "reasons": ["missing or invalid operational status"], "steps": []}

    # Match RemoteOperationalStatusV1::compose. Pending frames alone do not change readiness.
    enrolled = status["enrollment_configured"]
    if status["recovery_required"]:
        expected = "recovery_required"
    elif not enrolled:
        expected = "unconfigured"
    elif (authority["state"] == "available" and not quarantined and not gap
          and status["replay_coverage_complete"] and not status["failover_in_progress"]):
        expected = "ready"
    else:
        expected = "partial"
    if status.get("readiness") != expected:
        return {"verdict": "unknown", "reasons": ["inconsistent operational readiness"], "steps": []}

    reasons: list[str] = []
    steps: list[str] = []
    if pending:
        reasons.append(f"{pending} spool frame(s) pending")
        steps.append(f"on a joined node, drain to the authority: {DRAIN}")
        steps.append(f"on the authority, replay what it holds: {REPLAY}")
    if quarantined:
        reasons.append(f"{quarantined} frame(s) quarantined; review them, never discard")
        steps.append(f"preserve every record, quarantined frames included, before review: {EXPORT}")
    if gap:
        reasons.append("the spool has a sequence gap")
    if status.get("replay_coverage_complete") is False:
        reasons.append("replay coverage is incomplete")
    if status.get("recovery_required"):
        reasons.append("recovery is required")
    if status.get("failover_in_progress"):
        reasons.append("a failover is in progress")
    if reasons:
        return {"verdict": "blocked", "reasons": reasons, "steps": steps}
    if not status.get("enrollment_configured"):
        return {"verdict": "unused", "reasons": ["no Remote Brain enrollment"], "steps": []}
    return {
        "verdict": "clear",
        "reasons": [],
        "steps": [
            f"export every record and keep the file: {EXPORT}. Its summary must report zero "
            "pending and zero quarantined spool frames",
            "if no caller still needs the listener, restart the daemon without the Remote Brain "
            f"listener flags. Replayed observations stay readable without it: {LEDGER}. Restart "
            "with the same flags to serve remote capture, replay and exact queries to nodes again",
        ],
    }


def summarize(read: object) -> dict[str, object]:
    if not isinstance(read, dict):
        return {}
    status = read.get("status") if isinstance(read.get("status"), dict) else {}
    authority = status.get("authority") if isinstance(status.get("authority"), dict) else {}
    value = authority.get("value") if isinstance(authority.get("value"), dict) else {}
    return {
        "listener": read.get("listener"),
        "readiness": status.get("readiness"),
        "enrollment_configured": status.get("enrollment_configured"),
        "authority_state": authority.get("state"),
        "authority_fence": value.get("fence"),
        "authority_reason": value.get("reason"),
        "spool": status.get("spool"),
        "status_digest": canonical_digest(read),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tracedecay", default="tracedecay", help="installed tracedecay binary")
    parser.add_argument(
        "--data-dir",
        action="append",
        default=[],
        help="profile data directory to read (repeatable); default is the current profile",
    )
    parser.add_argument(
        "--status-file",
        action="append",
        default=[],
        help="saved `tracedecay remote status --json` output to evaluate (repeatable)",
    )
    parser.add_argument("--manifest", type=Path, help="write the JSON report here")
    args = parser.parse_args(argv)

    sources: list[tuple[str, object | None, str | None]] = []
    for path in args.status_file:
        try:
            sources.append((f"file:{path}", parse_status(Path(path).read_bytes()), None))
        except (OSError, ValueError, RecursionError) as error:
            sources.append((f"file:{path}", None, f"status file unreadable: {error}"))
    if args.data_dir or not args.status_file:
        for data_dir in args.data_dir or [None]:
            read, error = read_status(args.tracedecay, data_dir)
            sources.append((data_dir or "current profile", read, error))

    profiles = []
    for name, read, error in sources:
        decision = (
            {"verdict": "unknown", "reasons": [error], "steps": []} if error else evaluate(read)
        )
        profiles.append({"profile": name, **decision, "observed": summarize(read)})

    verdicts = {profile["verdict"] for profile in profiles}
    code = EXIT_UNKNOWN if "unknown" in verdicts else EXIT_BLOCKED if "blocked" in verdicts else EXIT_CLEAR
    report = {
        "schema": "tracedecay.remote-brain-retirement-check.v1",
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "result": {EXIT_CLEAR: "clear", EXIT_BLOCKED: "blocked", EXIT_UNKNOWN: "unknown"}[code],
        "profiles": profiles,
        "retained_records": RETAINED,
    }
    text = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.manifest:
        args.manifest.write_text(text, encoding="utf-8")
    sys.stdout.write(text)
    return code


if __name__ == "__main__":
    sys.exit(main())

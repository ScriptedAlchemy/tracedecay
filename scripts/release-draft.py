#!/usr/bin/env python3
"""Fill a draft GitHub release, check what GitHub stored, then publish it once.

Release Please creates the tag and an empty draft. The release workflows call
this script to read that draft, upload the finished files and publish them.
A public release is only ever compared, never changed, with one exception: the
T3 companion is published after the release, so `attach` then adds its record.
That upload needs the repository's immutable releases setting to stay off.

  state    print `draft` or `published` and list the stored asset names
  upload   make the draft hold exactly the given files
  publish  check the stored files again, then make the release public
  attach   add t3-companion.json to a public release, never replacing other bytes

GitHub shows drafts only to a token with `contents: write`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

PAGE_SIZE = 100
TIMEOUT_SECONDS = 300
# The one file that a public release gains later. No draft may hold it.
COMPANION_ASSET = "t3-companion.json"


class GitHub:
    def __init__(self, repo: str) -> None:
        self.root = f"{os.environ.get('GITHUB_API_URL', 'https://api.github.com')}/repos/{repo}"
        self.token = os.environ["GH_TOKEN"]

    def call(self, method: str, path: str, body: Any = None, *, missing: bool = False) -> Any:
        """Call one endpoint. `body` is JSON, or an open file to upload."""
        url = path if path.startswith("http") else self.root + path
        headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self.token}",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if hasattr(body, "fileno"):
            headers["Content-Type"] = "application/octet-stream"
            headers["Content-Length"] = str(os.fstat(body.fileno()).st_size)
        elif body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                content = response.read()
        except urllib.error.HTTPError as error:
            if missing and error.code == 404:
                return None
            detail = error.read().decode(errors="replace")[:500]
            raise SystemExit(f"GitHub {method} {urllib.parse.urlsplit(url).path} failed ({error.code}): {detail}") from error
        except OSError as error:
            raise SystemExit(f"GitHub {method} {urllib.parse.urlsplit(url).path} failed: {error}") from error
        return json.loads(content) if content else None


def tag_commit(github: GitHub, tag: str) -> str:
    ref = github.call("GET", f"/git/ref/tags/{tag}", missing=True)
    if ref is None:
        raise SystemExit(f"tag {tag} does not exist")
    target = ref["object"]
    while target["type"] == "tag":
        target = github.call("GET", f"/git/tags/{target['sha']}")["object"]
    return target["sha"]


def find_release(github: GitHub, tag: str) -> dict[str, Any]:
    # The lookup by tag never returns drafts, so read the list.
    found: list[dict[str, Any]] = []
    page = 1
    while True:
        releases = github.call("GET", f"/releases?per_page={PAGE_SIZE}&page={page}")
        found += [release for release in releases if release["tag_name"] == tag]
        if len(releases) < PAGE_SIZE:
            break
        page += 1
    if not found:
        raise SystemExit(f"no release for {tag} is visible; reading a draft needs contents: write")
    if len(found) > 1:
        ids = ", ".join(str(release["id"]) for release in found)
        raise SystemExit(f"{len(found)} releases use {tag} (IDs {ids}); delete the extra drafts, then rerun")
    return found[0]


def require_source(github: GitHub, release: dict[str, Any], source_sha: str, prerelease: bool) -> None:
    """Refuse a release of the other channel, or one that no longer names its commit."""
    tag = release["tag_name"]
    if release["prerelease"] is not prerelease:
        raise SystemExit(f"{tag} belongs to the {'beta' if release['prerelease'] else 'stable'} channel")
    # Release Please records the release commit here, so a moved tag shows up
    # even if the workflow checked out the tag after the move.
    commits = {"tag": tag_commit(github, tag), "release": release["target_commitish"]}
    for name, commit in commits.items():
        if commit != source_sha:
            raise SystemExit(f"the {name} for {tag} points to {commit}, not the release source {source_sha}")


def describe(paths: list[Path]) -> dict[str, tuple[Path, int, str]]:
    files = {}
    for path in paths:
        with path.open("rb") as handle:
            digest = hashlib.file_digest(handle, "sha256").hexdigest()
        size = path.stat().st_size
        if not size:
            raise SystemExit(f"empty release file: {path}")
        # GitHub renames any other character on upload.
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", path.name) or path.name in files:
            raise SystemExit(f"unusable or repeated release file name: {path.name}")
        files[path.name] = (path, size, f"sha256:{digest}")
    return files


def matches(asset: dict[str, Any] | None, expected: tuple[Path, int, str]) -> bool:
    return asset is not None and (asset["state"], asset["size"], asset.get("digest")) == ("uploaded", *expected[1:])


def require_stored(release: dict[str, Any], files: dict[str, tuple[Path, int, str]]) -> None:
    stored = {asset["name"]: asset for asset in release["assets"]}
    wrong = sorted(name for name, expected in files.items() if not matches(stored.get(name), expected))
    later = set() if release["draft"] else {COMPANION_ASSET}
    wrong += sorted(stored.keys() - files.keys() - later)
    if wrong:
        kind = "draft" if release["draft"] else "public"
        raise SystemExit(f"{kind} release {release['tag_name']} differs from the verified files: {', '.join(wrong)}")


def upload(github: GitHub, release: dict[str, Any], files: dict[str, tuple[Path, int, str]]) -> None:
    stored = {asset["name"]: asset for asset in release["assets"]}
    unexpected = sorted(stored.keys() - files.keys())
    if unexpected:
        raise SystemExit(f"draft {release['tag_name']} holds unexpected files: {', '.join(unexpected)}")
    endpoint = release["upload_url"].partition("{")[0]
    for name, expected in files.items():
        asset = stored.get(name)
        if matches(asset, expected):
            print(f"kept {name}")
            continue
        # An interrupted upload leaves an unusable asset that blocks its name.
        if asset is not None:
            github.call("DELETE", f"/releases/assets/{asset['id']}")
        with expected[0].open("rb") as handle:
            github.call("POST", f"{endpoint}?{urllib.parse.urlencode({'name': name})}", handle)
        print(f"uploaded {name}")


def attach(github: GitHub, release: dict[str, Any], files: dict[str, tuple[Path, int, str]]) -> None:
    tag = release["tag_name"]
    if files.keys() != {COMPANION_ASSET}:
        raise SystemExit(f"attach adds only {COMPANION_ASSET}")
    if release["draft"]:
        raise SystemExit(f"{tag} is still a draft; publish it before its companion record")
    stored = {asset["name"]: asset for asset in release["assets"]}.get(COMPANION_ASSET)
    if stored is not None and stored["state"] == "uploaded" and not matches(stored, files[COMPANION_ASSET]):
        raise SystemExit(f"{tag} already has a different {COMPANION_ASSET}; ship a new version")
    # `upload` keeps an equal file and replaces only an interrupted upload.
    upload(github, {**release, "assets": [stored] if stored else []}, files)
    fresh = github.call("GET", f"/releases/{release['id']}")
    if not any(matches(asset, files[COMPANION_ASSET]) for asset in fresh["assets"] if asset["name"] == COMPANION_ASSET):
        raise SystemExit(f"GitHub stored a different {COMPANION_ASSET} for {tag}")


def takes_latest(github: GitHub, tag: str) -> bool:
    """A retried older stable release must not take `latest` from a newer one."""
    latest = github.call("GET", "/releases/latest", missing=True)
    versions = [re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", name) for name in (tag, latest["tag_name"] if latest else "")]
    if not all(versions):
        return True
    ours, theirs = (tuple(map(int, version.groups())) for version in versions)
    return ours >= theirs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("state", "upload", "publish", "attach"))
    parser.add_argument("--repo", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--profile", choices=("stable", "beta"), required=True)
    parser.add_argument("--asset-names", type=Path, help="state: write the usable stored names here")
    parser.add_argument("--files", nargs="+", type=Path, default=[],
                        help="upload, publish: every file the release must hold; attach: the companion record")
    args = parser.parse_args()
    if (args.asset_names is not None, bool(args.files)) != (args.command == "state", args.command != "state"):
        parser.error("state takes --asset-names; the other commands take --files")

    github = GitHub(args.repo)
    beta = args.profile == "beta"

    files = describe(args.files)
    release = find_release(github, args.tag)
    require_source(github, release, args.source_sha, beta)

    if args.command == "state":
        names = [asset["name"] for asset in release["assets"] if asset["state"] == "uploaded"]
        args.asset_names.write_text("".join(f"{name}\n" for name in names), encoding="utf-8")
        print("draft" if release["draft"] else "published")
        return

    if args.command == "attach":
        attach(github, release, files)
        return

    def reread() -> dict[str, Any]:
        fresh = github.call("GET", f"/releases/{release['id']}")
        require_source(github, fresh, args.source_sha, beta)
        require_stored(fresh, files)
        return fresh

    if not release["draft"]:
        require_stored(release, files)
        print(f"{args.tag} is already public and complete; nothing changed")
        return
    if args.command == "upload":
        upload(github, release, files)
        reread()
        print(f"draft {args.tag} holds all {len(files)} verified files")
        return
    require_stored(release, files)
    github.call("PATCH", f"/releases/{release['id']}",
                {"draft": False, "prerelease": beta,
                 "make_latest": "true" if not beta and takes_latest(github, args.tag) else "false"})
    release = reread()
    if release["draft"]:
        raise SystemExit(f"GitHub did not publish {args.tag}")
    print(f"published {args.tag} with {len(files)} files (immutable: {release.get('immutable', False)})")


if __name__ == "__main__":
    main()

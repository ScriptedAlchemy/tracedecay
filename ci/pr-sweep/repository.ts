import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export const repo = "ScriptedAlchemy/tracedecay";
const origin = "https://github.com/" + repo + ".git";
const exec = promisify(execFile);
const oid = /^[0-9a-f]{40}$/;

// Operator configuration (signing, autocrlf, rename detection, filters, hooks), inherited
// repository locations and injected config must not change fetched refs, merge trees, scope
// diffs or merge ids. Transport settings such as GIT_SSL_CAINFO and proxies still apply.
const redirected = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(_.*)?|(AUTHOR|COMMITTER)_.*|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|GRAFT_FILE|SHALLOW_FILE|QUARANTINE_PATH)$/;
const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !redirected.test(key)));
Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" });

/** Runs `use` while no other process on this machine holds the lock. The kernel releases it if this process dies. */
async function exclusive<T>(lock: string, signal: AbortSignal, use: () => Promise<T>) {
  const holder = spawn("flock", [lock, "sh", "-c", "echo; exec cat"], { stdio: ["pipe", "pipe", "inherit"] });
  const ended = once(holder, "close");
  ended.catch(() => {});
  try {
    const held = await Promise.race([once(holder.stdout, "data", { signal }), ended]);
    if (!Buffer.isBuffer(held[0])) throw Error("Cannot lock " + lock);
    return await use();
  } finally {
    holder.stdin.destroy();
    holder.stdout.destroy();
  }
}

interface GitOptions { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }
async function git(args: string[], { cwd, env, signal }: GitOptions = {}) {
  // A Span workspace can be owned by the submitter's UID. Trust only the directory we created.
  const argv = cwd ? ["-c", "safe.directory=" + cwd, ...args] : args;
  const { stdout } = await exec("git", argv, { cwd, env: { ...gitEnv, ...env }, signal, maxBuffer: 32 << 20 });
  return stdout.replace(/\n$/, "");
}

/** Reads the exact remote tips of `names`; ls-remote patterns match by suffix, so keep only exact names. */
async function advertised(remote: string, names: readonly string[], signal: AbortSignal, cwd?: string) {
  const tips = new Map<string, string>();
  if (!names.length) return tips;
  const wanted = new Set(names);
  for (const line of (await git(["ls-remote", "--refs", remote, ...wanted], { cwd, signal })).split("\n")) {
    if (!line) continue;
    const [sha, ref] = line.split("\t");
    if (!oid.test(sha) || !ref || tips.has(ref)) throw Error("Invalid ls-remote output");
    if (wanted.has(ref)) tips.set(ref, sha);
  }
  return tips;
}

export interface Pull {
  number: number;
  head: string;
  branch: string;
  base: string;
  /** Tip of `base` pinned with ls-remote; REST `base.sha` is only the tip at the PR's last push. */
  target: string;
  draft: boolean;
  fork: boolean;
}

export interface ListOptions {
  remote?: string;
  request?: typeof fetch;
}

export async function listOpen(signal: AbortSignal, { remote = origin, request = fetch }: ListOptions = {}) {
  const rows: Omit<Pull, "target">[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const response = await request(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, {
      signal, cache: "no-store", headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) throw Error(`GitHub returned ${response.status}`);
    const listing = await response.json();
    if (!Array.isArray(listing)) throw Error("Invalid GitHub response");
    for (const row of listing) {
      if (!Number.isSafeInteger(row?.number) || typeof row.draft !== "boolean" || !oid.test(row.head?.sha) ||
          typeof row.base?.ref !== "string" || !row.base.ref || typeof row.head.ref !== "string" || !row.head.ref ||
          seen.has(row.number)) throw Error("Invalid or moving PR listing");
      seen.add(row.number);
      rows.push({ number: row.number, head: row.head.sha, branch: row.head.ref, base: row.base.ref,
        draft: row.draft, fork: row.head.repo?.full_name !== repo });
    }
    if (listing.length < 100) break;
  }
  const tips = await advertised(remote, rows.map(p => "refs/heads/" + p.base), signal);
  const pulls = new Map<number, Pull>();
  for (const row of rows) {
    const target = tips.get("refs/heads/" + row.base);
    if (!target) throw Error(`Target branch ${row.base} of #${row.number} is missing`);
    pulls.set(row.number, { ...row, target });
  }
  return pulls;
}

export const refs = (p: Pull) => [`refs/pull/${p.number}/head`, "refs/heads/" + p.base];
export function fresh(p: Pull, live: Pull | undefined, tips: Map<string, string>) {
  const [head, base] = refs(p);
  return live?.head === p.head && live.target === p.target && live.base === p.base &&
    live.branch === p.branch && live.draft === p.draft && live.fork === p.fork &&
    tips.get(head) === p.head && tips.get(base) === p.target;
}

/** Reads GitHub and Git again, and tells whether a planned pull request is still what they show. */
export async function snapshot(pulls: readonly Pull[], signal: AbortSignal, options: ListOptions = {}) {
  const [live, tips] = await Promise.all([listOpen(signal, options), advertised(options.remote ?? origin, [...new Set(pulls.flatMap(refs))], signal)]);
  return (p: Pull) => fresh(p, live.get(p.number), tips);
}

/** Names the statuses that branch protection requires on the default branch. Rulesets are not listed here. */
export async function required(signal: AbortSignal, request = fetch): Promise<string[]> {
  const response = await request(`https://api.github.com/repos/${repo}/branches/master`, {
    signal, cache: "no-store", headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!response.ok) throw Error(`GitHub returned ${response.status}`);
  const names = (await response.json())?.protection?.required_status_checks?.contexts ?? [];
  if (!Array.isArray(names) || !names.every(name => typeof name === "string")) throw Error("Invalid branch protection");
  return names;
}

export function repository(directory: string, signal: AbortSignal, remote = origin) {
  const local = (args: string[], cwd = directory, env?: NodeJS.ProcessEnv) => git(args, { cwd, env, signal });
  const names = (pulls: Pull[]) => [...new Set(pulls.flatMap(refs))];
  const init = async () => {
    await mkdir(directory, { recursive: true });
    await local(["init", "--bare", "--quiet", "--template=", "--object-format=sha1"]);
  };
  const download = (specs: string[]) => local(["fetch", "--no-auto-maintenance", "--no-write-fetch-head", "--no-tags",
    "--no-recurse-submodules", "--atomic", remote, ...specs]);
  return {
    /** Pins every head and target with ls-remote, fetches them, and fails closed if any moved in between. */
    async fetch(pulls: Pull[]) {
      const wanted = names(pulls);
      await init();
      const pinned = await advertised(remote, wanted, signal, directory);
      const missing = wanted.filter(ref => !pinned.has(ref));
      if (missing.length) throw Error("Missing remote refs: " + missing.join(" "));
      await download(wanted.map(ref => `+${ref}:${ref}`));
      const fetched = (await local(["rev-parse", ...wanted])).split("\n");
      const moved = wanted.filter((ref, i) => fetched[i] !== pinned.get(ref));
      if (moved.length) throw Error("Remote refs moved during fetch: " + moved.join(" "));
      return pinned;
    },
    /**
     * Brings one planned pull request to this machine by its pinned commits and repeats its test merge. The merge
     * depends only on those commits, so another result means that this machine would test something else.
     */
    async adopt(p: Pull, merge: string) {
      await mkdir(directory, { recursive: true });
      await exclusive(directory + "/adopt.lock", signal, async () => {
        await init();
        const [head, base] = refs(p);
        await download([`+${p.head}:${head}`, `+${p.target}:${base}`]);
        const repeated = await this.merge(p);
        if (repeated !== merge) throw Error(`Test merge of #${p.number} is ${repeated} here, but ${merge} was planned`);
      });
    },
    async merge(p: Pull) {
      const [head, base] = (await local(["rev-parse", ...refs(p)])).split("\n");
      if (head !== p.head) throw Error(`Head of #${p.number} moved: listed ${p.head}, fetched ${head}`);
      if (base !== p.target) throw Error(`Target ${p.base} moved: listed ${p.target}, fetched ${base}`);
      if (base === head) throw Error("Head already equals target");
      const tree = await local(["merge-tree", "--write-tree", "--name-only", base, head]).catch(error => {
        if (error.code !== 1) throw error;
        const files = String(error.stdout).split("\n\n")[0].split("\n").slice(1).filter(Boolean);
        throw Error("Merge conflict in " + (files.join(", ") || "unknown files"));
      });
      const stamp = await local(["show", "-s", "--format=%cI", head]);
      const env: NodeJS.ProcessEnv = {};
      for (const role of ["AUTHOR", "COMMITTER"]) {
        env[`GIT_${role}_NAME`] = "Fabric CI";
        env[`GIT_${role}_EMAIL`] = "ci@localhost";
        env[`GIT_${role}_DATE`] = stamp;
      }
      const merge = await local(["commit-tree", "--no-gpg-sign", tree, "-p", base, "-p", head, "-m", `Test PR #${p.number}`], directory, env);
      await local(["update-ref", `refs/ci/${p.number}`, merge]);
      return merge;
    },
    read: (merge: string, file: string) => local(["cat-file", "blob", merge + ":" + file]),
    async scope(p: Pull, policy: string) {
      const file = "scripts/ci-change-scope.py";
      const entry = await local(["ls-tree", p.target, "--", file]);
      if (p.fork || !entry || entry.split(/\s+/)[2] !== await local(["hash-object", "--no-filters", "--", policy]))
        return { bazel: true, grammar: true };
      const diff = await local(["diff", "--name-only", "--no-renames", "-z", p.target + "..." + p.head]);
      const child = exec("python3", ["-I", "-c", `
import json, runpy, sys
scope = runpy.run_path(sys.argv[1])
paths = [(p, "") for p in sys.stdin.read().split(chr(0)) if p]
grammar = scope.get("changed_paths_reach_grammar_profiles")
print(json.dumps(dict(bazel=scope["changed_paths_reach_bazel"](paths, len(paths)), grammar=bool(grammar and grammar(paths, len(paths))))))
`, policy], { signal });
      // An early interpreter exit surfaces through the rejected child, not an unhandled EPIPE.
      child.child.stdin!.on("error", () => {});
      child.child.stdin!.end(diff);
      const result = JSON.parse((await child).stdout);
      if (typeof result?.bazel !== "boolean" || typeof result.grammar !== "boolean") throw Error("Invalid scope result");
      return result as { bazel: boolean; grammar: boolean };
    },
    /**
     * Gives each check a repository of its own, so its Git settings, hooks and refs cannot reach another check. Only the
     * fetched objects are shared, through an alternate.
     * Cleanup failures go to `report`, because they must not replace the check's own result or error.
     */
    async worktree<T>(dir: string, p: Pull, merge: string, run: (cwd: string) => Promise<T>, report: (message: string) => void = console.error) {
      const cwd = join(dir, "src");
      try {
        await local(["init", "--quiet", "--template=", "--object-format=sha1", cwd]);
        await writeFile(join(cwd, ".git/objects/info/alternates"), join(directory, "objects") + "\n");
        await local(["checkout", "--quiet", "--detach", merge], cwd);
        const [head, base] = refs(p);
        await local(["update-ref", head, p.head], cwd);
        await local(["update-ref", base, p.target], cwd);
        if (await local(["show", "-s", "--format=%H %P", "HEAD"], cwd) !== [merge, p.target, p.head].join(" "))
          throw Error("Test merge or parents changed");
        return await run(cwd);
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(error => report("Worktree cleanup failed: " + error));
      }
    },
  };
}
export type Repository = ReturnType<typeof repository>;

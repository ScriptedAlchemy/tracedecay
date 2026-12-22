import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fresh, listOpen, repository, required, snapshot } from "./repository.ts";
import type { Pull } from "./repository.ts";

const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Author", GIT_AUTHOR_EMAIL: "author@example.com", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Author", GIT_COMMITTER_EMAIL: "author@example.com", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const signal = new AbortController().signal;
const policyText = `
def changed_paths_reach_bazel(paths, count):
    return count > 0 and any(path.endswith(".rs") for path, _ in paths)

def changed_paths_reach_grammar_profiles(paths, count):
    return any(path.startswith("grammars/") for path, _ in paths)
`;

/** A bare GitHub stand-in with a scratch clone for authoring branches and pull refs. */
async function origin(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "pr-sweep-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "--quiet", "--bare", "--initial-branch=master", remote);
  git(root, "init", "--quiet", "--initial-branch=master", work);
  async function commit(branch: string, from: string | null, files: Record<string, string>) {
    git(work, "checkout", "--quiet", ...(from ? ["-B", branch, from] : ["--orphan", branch]));
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), text);
    }
    git(work, "add", "--all");
    git(work, "commit", "--quiet", "--message", branch + " " + Object.keys(files).join(" "));
    return git(work, "rev-parse", "HEAD");
  }
  const push = (sha: string, ref: string) => git(work, "push", "--quiet", "--force", remote, `${sha}:${ref}`);
  const pull = (number: number, head: string, base: string, target: string, extra: Partial<Pull> = {}): Pull =>
    ({ number, head, branch: "pr-" + number, base, target, draft: false, fork: false, ...extra });
  const policy = join(root, "policy.py");
  await writeFile(policy, policyText);
  const master = await commit("master", null, { "README.md": "base\n", "scripts/ci-change-scope.py": policyText, "shared.txt": "one\n" });
  push(master, "refs/heads/master");
  return { root, remote, work, commit, push, pull, policy, master, directory: join(root, "sweep.git") };
}

test("listOpen pins each target to the live branch tip instead of the REST base.sha", async t => {
  const o = await origin(t);
  const stale = o.master;
  const tip = await o.commit("master", o.master, { "later.txt": "later\n" });
  o.push(tip, "refs/heads/master");
  const feature = await o.commit("feature", tip, { "f.txt": "f\n" });
  o.push(feature, "refs/heads/feature");
  const row = (number: number, base: string, baseSha: string) => ({
    number, draft: number === 7, head: { sha: feature, ref: "pr-" + number, repo: { full_name: number === 8 ? "someone/fork" : "ScriptedAlchemy/tracedecay" } },
    base: { sha: baseSha, ref: base },
  });
  const pages = [[...Array.from({ length: 99 }, (_, i) => row(100 + i, "master", stale)), row(7, "master", stale)], [row(8, "feature", feature)]];
  const requests: { url: string; init?: RequestInit }[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return new Response(JSON.stringify(pages[requests.length - 1] ?? []));
  }) as unknown as typeof fetch;
  const pulls = await listOpen(signal, { remote: o.remote, request });
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /[?&]page=2(&|$)/);
  assert.equal(requests[0].init?.cache, "no-store");
  assert.equal(pulls.size, 101);
  assert.deepEqual(pulls.get(7), { number: 7, head: feature, branch: "pr-7", base: "master", target: tip, draft: true, fork: false });
  assert.deepEqual(pulls.get(8), { number: 8, head: feature, branch: "pr-8", base: "feature", target: feature, draft: false, fork: true });
  assert.ok([...pulls.values()].every(p => p.target !== stale));
});

test("listOpen fails closed on duplicate rows, bad responses and missing target branches", async t => {
  const o = await origin(t);
  const row = (number: number, base = "master") => ({ number, draft: false, head: { sha: o.master, ref: "x", repo: null }, base: { sha: o.master, ref: base } });
  const serve = (...pages: unknown[]) => {
    let page = 0;
    return (async () => new Response(JSON.stringify(pages[page++] ?? []))) as unknown as typeof fetch;
  };
  await assert.rejects(listOpen(signal, { remote: o.remote, request: serve([row(1), row(1)]) }), /Invalid or moving PR listing/);
  await assert.rejects(listOpen(signal, { remote: o.remote, request: serve({ message: "rate limited" }) }), /Invalid GitHub response/);
  await assert.rejects(listOpen(signal, { remote: o.remote, request: serve([{ ...row(2), head: { sha: "nope", ref: "x" } }]) }), /Invalid or moving/);
  await assert.rejects(listOpen(signal, { remote: o.remote, request: serve([row(3, "gone")]) }), /Target branch gone of #3 is missing/);
  const denied = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(listOpen(signal, { remote: o.remote, request: denied }), /GitHub returned 403/);
  assert.equal((await listOpen(signal, { remote: o.remote, request: serve([]) })).size, 0);
});

test("fetch pins heads and targets, and merges are deterministic two-parent commits", async t => {
  const o = await origin(t);
  const head = await o.commit("pr-1", o.master, { "feature.rs": "fn main() {}\n" });
  o.push(head, "refs/pull/1/head");
  const p = o.pull(1, head, "master", o.master);
  const db = repository(o.directory, signal, o.remote);
  const pinned = await db.fetch([p]);
  assert.deepEqual(Object.fromEntries(pinned), { "refs/pull/1/head": head, "refs/heads/master": o.master });
  const merge = await db.merge(p);
  assert.equal(git(o.directory, "show", "-s", "--format=%P %an <%ae> %s", merge), `${o.master} ${head} Fabric CI <ci@localhost> Test PR #1`);
  assert.equal(git(o.directory, "rev-parse", "refs/ci/1"), merge);
  assert.equal(await db.read(merge, "feature.rs"), "fn main() {}");
  assert.equal(await db.read(merge, "README.md"), "base");
  await assert.rejects(db.read(merge, "missing.txt"));

  // A second, independent sweep directory derives the identical merge commit.
  const other = repository(join(o.root, "other.git"), signal, o.remote);
  await other.fetch([p]);
  assert.equal(await other.merge(p), merge);
});

test("fetch rejects refs the remote does not advertise", async t => {
  const o = await origin(t);
  const db = repository(o.directory, signal, o.remote);
  await assert.rejects(db.fetch([o.pull(4, o.master, "master", o.master)]), /Missing remote refs: refs\/pull\/4\/head/);
});

test("fetch fails closed when a pinned ref moves before the objects arrive", async t => {
  const o = await origin(t);
  const head = await o.commit("pr-2", o.master, { "two.txt": "2\n" });
  o.push(head, "refs/pull/2/head");
  const newer = await o.commit("master", o.master, { "newer.txt": "n\n" });
  o.push(newer, "refs/heads/staging");
  // The second upload-pack session (the fetch, after the ls-remote pin) observes a moved master.
  const script = join(o.root, "upload-pack.sh");
  const counter = join(o.root, "sessions");
  await writeFile(script, `#!/bin/sh
count=$(cat '${counter}' 2>/dev/null || echo 0)
echo $((count + 1)) > '${counter}'
if [ "$count" = 1 ]; then git --git-dir='${o.remote}' update-ref refs/heads/master ${newer}; fi
exec git upload-pack "$@"
`);
  await chmod(script, 0o755);
  git(o.root, "init", "--quiet", "--bare", o.directory);
  git(o.directory, "config", "remote.upstream.url", o.remote);
  git(o.directory, "config", "remote.upstream.uploadpack", script);
  const db = repository(o.directory, signal, "upstream");
  await assert.rejects(db.fetch([o.pull(2, head, "master", o.master)]), /Remote refs moved during fetch: refs\/heads\/master/);
  assert.equal((await readFile(counter, "utf8")).trim(), "2");
  assert.throws(() => git(o.directory, "rev-parse", "--verify", "--quiet", "refs/ci/2"));
});

test("merge blocks a head or target that moved after listing", async t => {
  const o = await origin(t);
  const head = await o.commit("pr-3", o.master, { "three.txt": "3\n" });
  o.push(head, "refs/pull/3/head");
  const db = repository(o.directory, signal, o.remote);
  await db.fetch([o.pull(3, head, "master", o.master)]);
  const listedHead = o.pull(3, o.master, "master", o.master);
  await assert.rejects(db.merge(listedHead), new RegExp(`Head of #3 moved: listed ${o.master}, fetched ${head}`));
  const listedTarget = o.pull(3, head, "master", head);
  await assert.rejects(db.merge(listedTarget), new RegExp(`Target master moved: listed ${head}, fetched ${o.master}`));
  o.push(o.master, "refs/pull/5/head");
  await db.fetch([o.pull(5, o.master, "master", o.master)]);
  await assert.rejects(db.merge(o.pull(5, o.master, "master", o.master)), /Head already equals target/);
});

test("merge reports conflicting files without writing a test merge", async t => {
  const o = await origin(t);
  const tip = await o.commit("master", o.master, { "shared.txt": "master\n", "other.txt": "m\n" });
  o.push(tip, "refs/heads/master");
  const head = await o.commit("pr-6", o.master, { "shared.txt": "pull\n", "other.txt": "p\n" });
  o.push(head, "refs/pull/6/head");
  const p = o.pull(6, head, "master", tip);
  const db = repository(o.directory, signal, o.remote);
  await db.fetch([p]);
  await assert.rejects(db.merge(p), /^Error: Merge conflict in other\.txt, shared\.txt$/);
  assert.throws(() => git(o.directory, "rev-parse", "--verify", "--quiet", "refs/ci/6"));
});

test("stacked pulls merge into their parent branch and scope only their own changes", async t => {
  const o = await origin(t);
  const lower = await o.commit("feature-a", o.master, { "engine.rs": "fn a() {}\n" });
  o.push(lower, "refs/heads/feature-a");
  o.push(lower, "refs/pull/10/head");
  const upper = await o.commit("feature-b", lower, { "docs.md": "b\n", "grammars/x.scm": "(x)\n" });
  o.push(upper, "refs/pull/11/head");
  const bottom = o.pull(10, lower, "master", o.master);
  const top = o.pull(11, upper, "feature-a", lower);
  const db = repository(o.directory, signal, o.remote);
  await db.fetch([bottom, top]);
  const [first, second] = [await db.merge(bottom), await db.merge(top)];
  assert.equal(git(o.directory, "show", "-s", "--format=%P", second), `${lower} ${upper}`);
  assert.notEqual(first, second);
  assert.deepEqual(await db.scope(bottom, o.policy), { bazel: true, grammar: false });
  assert.deepEqual(await db.scope(top, o.policy), { bazel: false, grammar: true });

  // Untrusted or unverifiable policy falls back to the full scope.
  assert.deepEqual(await db.scope({ ...top, fork: true }, o.policy), { bazel: true, grammar: true });
  const changed = join(o.root, "changed-policy.py");
  await writeFile(changed, policyText + "\n");
  assert.deepEqual(await db.scope(top, changed), { bazel: true, grammar: true });

  // The parent branch advancing after listing blocks only the stacked pull.
  const advanced = await o.commit("feature-a", lower, { "engine2.rs": "fn b() {}\n" });
  o.push(advanced, "refs/heads/feature-a");
  const rows = [bottom, top].map(p => ({ number: p.number, draft: false, base: { ref: p.base },
    head: { sha: p.head, ref: p.branch, repo: { full_name: "ScriptedAlchemy/tracedecay" } } }));
  const current = await snapshot([bottom, top], signal, { remote: o.remote, request: async () => Response.json(rows) });
  assert.equal(current(bottom), true);
  assert.equal(current(top), false);
  await db.fetch([bottom, top]);
  await db.merge(bottom);
  await assert.rejects(db.merge(top), /Target feature-a moved/);
});

test("scope reports policy failures instead of guessing", async t => {
  const o = await origin(t);
  for (const [number, broken, error] of [
    [12, "def changed_paths_reach_bazel(paths, count):\n    return 'yes'\n", /Invalid scope result/],
    [13, "raise SystemExit(3)\n", /Command failed/],
  ] as const) {
    const tip = await o.commit("master", o.master, { "scripts/ci-change-scope.py": broken });
    o.push(tip, "refs/heads/master");
    const head = await o.commit("pr-" + number, tip, { "x.rs": "\n" });
    o.push(head, `refs/pull/${number}/head`);
    const p = o.pull(number, head, "master", tip);
    const policy = join(o.root, number + ".py");
    await writeFile(policy, broken);
    const db = repository(o.directory, signal, o.remote);
    await db.fetch([p]);
    await assert.rejects(db.scope(p, policy), error);
  }
});

test("fresh compares the listing and the advertised tips", () => {
  const p: Pull = { number: 1, head: "a".repeat(40), branch: "b", base: "master", target: "c".repeat(40), draft: false, fork: false };
  const tips = new Map([["refs/pull/1/head", p.head], ["refs/heads/master", p.target]]);
  assert.equal(fresh(p, { ...p }, tips), true);
  assert.equal(fresh(p, undefined, tips), false);
  for (const change of [{ head: "d".repeat(40) }, { target: "d".repeat(40) }, { base: "main" }, { branch: "x" }, { draft: true }, { fork: true }])
    assert.equal(fresh(p, { ...p, ...change }, tips), false, JSON.stringify(change));
  assert.equal(fresh(p, p, new Map([["refs/pull/1/head", p.head]])), false);
  assert.equal(fresh(p, p, new Map([["refs/pull/1/head", p.head], ["refs/heads/master", p.head]])), false);
});

test("worktree runs in the verified merge and always removes its checkout", async t => {
  const o = await origin(t);
  const head = await o.commit("pr-20", o.master, { "pr.txt": "pr\n" });
  o.push(head, "refs/pull/20/head");
  const p = o.pull(20, head, "master", o.master);
  const db = repository(o.directory, signal, o.remote);
  await db.fetch([p]);
  const merge = await db.merge(p);
  const work = join(o.root, "w1");
  await mkdir(work);
  const seen = await db.worktree(work, p, merge, async cwd => {
    assert.equal(cwd, join(work, "src"));
    return (await readdir(cwd)).filter(name => name !== ".git").sort();
  });
  assert.deepEqual(seen, ["README.md", "pr.txt", "scripts", "shared.txt"]);
  assert.deepEqual(await readdir(work), []);
  assert.equal(git(o.directory, "worktree", "list", "--porcelain").split("\n\n").length, 1);

  await assert.rejects(db.worktree(work, p, merge, async () => { throw Error("step failed"); }), /step failed/);
  assert.deepEqual(await readdir(work), []);

  // A mount point cannot be removed. The check's own outcome must survive that.
  for (const [name, outcome] of [["failed", async () => 7], ["threw", async () => { throw Error("step failed"); }]] as const) {
    const dir = join(o.root, name), reports: string[] = [];
    await mkdir(dir);
    const done = db.worktree(dir, p, merge, async cwd => {
      await mkdir(join(cwd, "held"));
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", join(cwd, "held")]);
      return outcome();
    }, message => reports.push(message));
    if (name === "failed") assert.equal(await done, 7);
    else await assert.rejects(done, /step failed/);
    execFileSync("umount", [join(dir, "src/held")]);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /Worktree cleanup failed/);
  }

  // A commit whose parents are not [target, head] is not the verified test merge.
  await assert.rejects(db.worktree(work, p, head, async () => assert.fail("must not run")), /Test merge or parents changed/);
  assert.deepEqual(await readdir(work), []);
});

test("a check's Git settings, hooks and refs do not reach another check", async t => {
  const o = await origin(t);
  const head = await o.commit("pr-30", o.master, { "text.txt": "one\ntwo\n" });
  o.push(head, "refs/pull/30/head");
  const p = o.pull(30, head, "master", o.master);
  const db = repository(o.directory, signal, o.remote);
  await db.fetch([p]);
  const merge = await db.merge(p);
  const objects = () => readdir(join(o.directory, "objects"), { recursive: true }).then(names => names.sort());
  const before = await objects();
  const state = (cwd: string) => [git(cwd, "config", "--list", "--local"), git(cwd, "for-each-ref"), git(cwd, "worktree", "list").split("\n").length];
  const hooks = async (cwd: string) => readdir(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "hooks")).catch(() => []);
  const [a, b, c] = ["a", "b", "c"].map(name => join(o.root, name));
  for (const dir of [a, b, c]) await mkdir(dir);

  await db.worktree(b, p, merge, async other => {
    const clean = state(other);
    await db.worktree(a, p, merge, async cwd => {
      // The check can still read the history that GitHub's checkout has.
      assert.equal(git(cwd, "rev-parse", "HEAD", "refs/heads/master", "refs/pull/30/head"), [merge, o.master, head].join("\n"));
      assert.equal(git(cwd, "diff", "--name-only", o.master + "..." + head), "text.txt");
      assert.equal(git(cwd, "status", "--porcelain"), "");
      git(cwd, "commit", "--quiet", "--allow-empty", "--message", "extra");
      git(cwd, "config", "core.autocrlf", "true");
      git(cwd, "config", "extensions.worktreeConfig", "true");
      git(cwd, "config", "--worktree", "core.sparseCheckout", "true");
      git(cwd, "update-ref", "refs/heads/master", head);
      git(cwd, "tag", "left-behind");
      const directory = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "post-checkout"), "#!/bin/sh\necho hooked >hooked\n", { mode: 0o755 });
    });
    assert.deepEqual(state(other), clean);
    assert.deepEqual(await hooks(other), []);
    await db.worktree(c, p, merge, async cwd => {
      assert.equal(await readFile(join(cwd, "text.txt"), "utf8"), "one\ntwo\n");
      assert.ok(!(await readdir(cwd)).includes("hooked"));
      assert.deepEqual(state(cwd), clean);
      assert.deepEqual(await hooks(cwd), []);
    });
  });
  assert.equal(await db.merge(p), merge);
  assert.deepEqual(await objects(), before);
});

test("Git can operate in a session-owned object database", async t => {
  const o = await origin(t);
  const head = await o.commit("feature", o.master, { "file.txt": "feature" });
  o.push(head, "refs/pull/7/head");
  const p = o.pull(7, head, "master", o.master);
  const db = repository(o.directory, signal, o.remote);
  await mkdir(o.directory);
  if (process.getuid?.() === 0) await chown(o.directory, 501, 501);
  await db.fetch([p]);
  const merge = await db.merge(p);
  await db.worktree(join(o.root, "check"), p, merge, async cwd => {
    assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "feature");
  });
});

test("another machine repeats the planned merge from the pinned commits, whatever moved since", async t => {
  const o = await origin(t);
  const planner = repository(o.directory, signal, o.remote);
  const pulls: Pull[] = [];
  for (const number of [1, 2]) {
    const head = await o.commit("pr-" + number, o.master, { [`f${number}.txt`]: "f\n" });
    o.push(head, `refs/pull/${number}/head`);
    pulls.push(o.pull(number, head, "master", o.master));
  }
  await planner.fetch(pulls);
  const merges = await Promise.all(pulls.map(p => planner.merge(p)));
  // Both branches move on after planning.
  o.push(await o.commit("pr-1", o.master, { "f1.txt": "moved\n" }), "refs/pull/1/head");
  o.push(await o.commit("master", o.master, { "later.txt": "later\n" }), "refs/heads/master");
  const member = join(o.root, "member", "repository.git");
  // The checks of one machine start together and share its repository.
  await Promise.all([0, 0, 1, 1].map(i => repository(member, signal, o.remote).adopt(pulls[i], merges[i])));
  assert.deepEqual(merges.map((_, i) => git(member, "rev-parse", "refs/ci/" + (i + 1))), merges);
  await assert.rejects(repository(member, signal, o.remote).adopt(pulls[0], merges[1]), /is [0-9a-f]{40} here, but/);
});

test("the required statuses come from branch protection, and an unreadable answer is an error", async () => {
  const reply = (body: unknown, status = 200) => async () => Response.json(body, { status });
  assert.deepEqual(await required(signal, reply({ protection: { required_status_checks: { contexts: ["Test macOS"] } } })), ["Test macOS"]);
  // Rules can move to a ruleset, which this answer does not show. The caller reports an empty list as unknown.
  for (const body of [{}, { protection: { enabled: false, required_status_checks: { contexts: [] } } }]) assert.deepEqual(await required(signal, reply(body)), []);
  await assert.rejects(required(signal, reply({ protection: { required_status_checks: { contexts: [1] } } })), /Invalid branch protection/);
  await assert.rejects(required(signal, reply({}, 403)), /GitHub returned 403/);
});

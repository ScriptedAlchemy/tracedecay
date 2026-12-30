import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const sdk = resolve(import.meta.dirname, "..");
const application = process.env.TD_STANDALONE_TARBALL;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === "win32"
  ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
const dashboard = process.env.TD_DASHBOARD_TARBALL;

// The server closes idle connections. A kept one can close just as the next request takes it.
const fetch = (url, options) => globalThis.fetch(url, { ...options, headers: { ...options?.headers, Connection: "close" } });

// Git opens core.excludesFile before info/exclude when listing untracked files.
// Opening the first FIFO proves admission. Git can skip reading a zero-size
// exclude file, so a second unopened FIFO holds it through withdrawal.
async function withdrawDuring(name, read, admission, exclude, withdraw) {
  execFileSync("mkfifo", [admission, exclude]);
  let answered = false;
  const answer = read();
  const settled = () => { answered = true; };
  answer.then(settled, settled);
  async function release(pipe) {
    while (!answered) {
      let writer;
      try {
        writer = await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code !== "ENXIO") throw error;
        await sleep(20);
        continue;
      }
      // Subsequent Git calls in this read should see no excludes.
      try { await rm(pipe); } finally { await writer.close(); }
      return;
    }
    const response = await answer;
    assert.fail(name + " answered before " + pipe + " opened: " + response.status + " " + await response.text());
  }
  await release(admission);
  await withdraw();
  await release(exclude);
  return answer;
}

for (const linked of dashboard ? [false, true] : [false])
test(dashboard ? "installed SDK and dashboard share cited decisions across " + (linked ? "linked worktrees" : "separate repositories") :
  "installed SDK shares CLI decisions and dashboard requires a separate install", async t => {
  assert.ok(application, "Set TD_STANDALONE_TARBALL to the packed standalone application");
  const home = await realpath(await mkdtemp(join(tmpdir(), "tracedecay-consumer-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "checkout");
  const history = join(home, "private.sqlite");
  const file = join(root, "lib.rs");
  await mkdir(root);
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    CODEX_HOME: home, XDG_CONFIG_HOME: home, TMPDIR: home, TEMP: home, TMP: home,
    npm_config_cache: join(home, ".npm"), npm_config_userconfig: join(home, "npmrc"),
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const run = (command, args, cwd = home) => execFileSync(command, args, { cwd, env, encoding: "utf8" });
  const npm = (...args) => run(process.execPath,
    [npmCli, ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
  const artifact = process.env.TRACEDECAY_SDK_TARBALL
    ? resolve(process.env.TRACEDECAY_SDK_TARBALL)
    : join(home, npm("pack", sdk, "--silent").trim());
  await writeFile(join(home, "package.json"), '{"private":true,"type":"module"}');
  npm("install", artifact, resolve(application), ...(dashboard ? [resolve(dashboard)] : []));
  const modules = join(home, "node_modules", "@tracedecay");
  const app = join(modules, "standalone");
  const manifest = JSON.parse(await readFile(join(app, "package.json"), "utf8"));
  const cli = join(app, manifest.bin.tracedecay);
  const git = (...args) => run("git", args, root);
  git("init", "-q", "-b", "main", "--template=");
  const declaration = "pub fn target() {}\n";
  const source = declaration + "pub fn caller() { target(); }\n#[test]\nfn reaches() { caller(); }\n";
  await writeFile(file, source);
  git("add", "lib.rs");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");

  await copyFile(join(import.meta.dirname, "probe.ts"), join(home, "probe.ts"));
  const decision = JSON.parse(run(process.execPath, ["probe.ts", root, history]));
  const reopen = () => JSON.parse(run(process.execPath, [cli, root, "lib.rs", "target", "--history", history]));
  assert.equal(reopen().decisions[0].note, "SDK decision");
  if (process.argv.includes("--preview")) await copyFile(artifact, join(sdk, "sdk-preview.tgz"));
  if (!dashboard) {
    assert.throws(() => run(process.execPath, [cli, root, "--dashboard"]),
      error => error.status === 1 && JSON.parse(error.stdout).state === "unavailable");
    return;
  }

  const quiet = join(home, "quiet");
  if (linked) git("worktree", "add", "-q", "-b", "quiet", quiet);
  else git("init", "-q", "-b", "quiet", "--template=", quiet);
  const quietSource = "pub fn quiet_target() {}\npub fn quiet_caller() { quiet_target(); }\n";
  const moduleSource = "export function beta() {}\n";
  await writeFile(join(quiet, "lib.rs"), quietSource);
  await writeFile(join(quiet, "alpha.ts"), 'import { beta } from "./beta";\nexport function alpha() { beta(); }\n');
  await writeFile(join(quiet, "beta.ts"), moduleSource);
  git("-C", quiet, "add", "lib.rs", "alpha.ts", "beta.ts");
  git("-C", quiet, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "quiet fixture");
  await writeFile(join(quiet, "broken.bin"), Buffer.from([0, 255, 0]));
  await symlink(file, join(quiet, "foreign.rs"), "file");
  await Promise.all(Array.from({ length: 11 }, (_, index) => writeFile(join(quiet, "note-" + index + ".txt"), "Quiet\n")));
  const registry = join(home, "projects.json");
  const grant = { root: quiet, state: "active" };
  await writeFile(registry, JSON.stringify([grant, { root: join(home, "archived"), state: "archived" }]));
  const server = spawn(process.execPath, [cli, root, "--dashboard", "--history", history, "--dashboard-projects", registry], { cwd: home, env });
  const closed = once(server, "close");
  t.after(async () => { server.kill(); await closed; });
  server.stderr.pipe(process.stderr);
  const lines = createInterface({ input: server.stdout });
  const [line] = await Promise.race([once(lines, "line"), closed.then(() => assert.fail("Dashboard failed to open"))]);
  const url = new URL(JSON.parse(line).url);
  assert.equal(url.hostname, "127.0.0.1");
  const assets = join(modules, "dashboard", "app-dist");
  const inventory = JSON.parse(await readFile(join(assets, "asset-manifest.json"), "utf8"));
  for (const name of inventory.allFiles) {
    if (name.endsWith(".gz") || name === "index.html") continue;
    const response = await fetch(new URL(name, url.origin));
    assert.equal(response.status, 200, name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(assets, name)), name);
  }
  const headers = { Origin: url.origin, Authorization: "Bearer " + url.hash.slice(1), "Content-Type": "application/json" };
  const post = (name, input, override) => fetch(url.origin + "/api/" + name, {
    method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(input),
  });
  assert.equal((await post("remember", decision, { Authorization: "" })).status, 403);
  assert.equal((await post("remember", decision, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await post("tracedecay_source_body", {})).status, 404);
  assert.equal((await post("survey", {})).status, 404);
  assert.equal((await post("fileImpact", { path: "../foreign" })).status, 400);

  const answer = async (name, input, code = 200) => {
    const response = await post(name, input);
    const body = await response.json();
    assert.equal(response.status, code, JSON.stringify(body));
    return body;
  };
  const [main, other] = await answer("projects", {});
  assert.deepEqual((await answer("projects", {})).map(row => row.label), ["checkout", "quiet"]);
  assert.equal(main.primary, true);
  assert.equal(other.primary, false);
  assert.equal(main.projectId === other.projectId, linked);
  assert.notEqual(main.checkoutId, other.checkoutId);
  const address = ({ projectId, checkoutId }) => ({ projectId, checkoutId });
  const directory = (row, next = { offset: 0 }) => ({ ...address(row), branches: false, directory: "", ...next });
  const page = await answer("directory", directory(other));
  assert.deepEqual(address(page), address(other));
  const mainHead = git("rev-parse", "HEAD").trim();
  assert.equal(page.head, git("-C", quiet, "rev-parse", "HEAD").trim());
  assert.notEqual(page.head, mainHead);
  t.diagnostic("Fixture revisions: " + mainHead + " (checkout), " + page.head + " (quiet)");
  assert.equal(page.branch, "quiet");
  assert.match(page.generation, /^[a-f0-9]{64}$/);
  assert.equal(page.entries.length, 12);
  assert.equal(page.coverage.files, 16);
  assert.equal(page.count, page.coverage.files);
  assert.equal(page.total, page.coverage.entries);
  assert.ok(page.tips.every(tip => tip.worktree === null && tip.checkoutId === (tip.current ? other.checkoutId : null)));
  const nextPage = await answer("directory", directory(other, page.next));
  const locate = { ...directory(other), locate: nextPage.entries[1].path };
  const located = await answer("directory", locate);
  assert.equal(located.entries[1].ordinal, 13);
  assert.deepEqual(located.current, page.next);
  assert.deepEqual((await answer("directory", directory(other, located.current))).entries, nextPage.entries);
  assert.equal(nextPage.generation, page.generation);
  assert.equal(nextPage.entries.length, 4);
  assert.equal(nextPage.next, null);
  assert.deepEqual(await answer("directory", directory(main, page.next), 409), { state: "stale" });
  const routeQuery = { ...address(other), head: page.head, paths: ["lib.rs"] };
  assert.deepEqual(await answer("routes", { ...routeQuery, head: mainHead }, 409), { state: "stale" });
  assert.deepEqual(await answer("routes", { ...routeQuery, paths: ["note-1.txt"] }, 409), { state: "unavailable" });
  assert.deepEqual(await answer("routes", { ...routeQuery, projectId: "0".repeat(64) }, 403), { state: "denied" });
  assert.deepEqual(await answer("routes", { ...routeQuery, paths: Array(13).fill("lib.rs") }, 400), { state: "invalid-input" });
  const route = await answer("routes", routeQuery);
  const sourceInput = { ...address(other), head: page.head, path: "lib.rs", startLine: 1, endLine: 2 };
  const room = { ...address(other), head: page.head, path: "alpha.ts" };
  const symbols = await answer("places", room);
  assert.equal(symbols.state, "page");
  assert.deepEqual(address(symbols), address(other));
  const alpha = await answer("file", { ...sourceInput, path: room.path });
  const excerpt = { ...room, source: true, digest: alpha.digest, startLine: 2, endLine: 2 };
  assert.equal((await answer("places", excerpt)).text, "export function alpha() { beta(); }\n");
  assert.equal((await answer("places", { ...excerpt, digest: "0".repeat(64) })).state, "stale");
  assert.equal((await answer("places", { ...room, head: mainHead })).state, "stale");
  // The room names the link and never opens its target.
  const [link] = JSON.parse(Buffer.from((await answer("places", { ...room, path: "foreign.rs" })).data, "base64")).files;
  assert.match(link.limitations[0], /^This is a symbolic link to .+ The link is not followed\.$/);
  assert.deepEqual([link.read, link.definitions], [false, []]);
  assert.equal((await answer("places", { ...room, projectId: linked ? "0".repeat(64) : main.projectId }, 403)).state, "denied");
  assert.equal((await answer("places", { ...room, environmentId: "foreign" }, 400)).state, "invalid-input");
  const opened = await answer("file", sourceInput);
  const primaryFile = await answer("file", { ...sourceInput, ...address(main), head: mainHead });
  assert.equal(primaryFile.text, declaration + "pub fn caller() { target(); }\n");
  assert.equal(opened.text, quietSource);
  assert.equal(opened.digest, createHash("sha256").update(quietSource).digest("hex"));
  assert.equal(opened.coverage.state, "indexed");
  const [callee, caller] = ["quiet_target", "quiet_caller"].map(name => opened.symbols.find(row => row.qualifiedName.endsWith(name)));
  assert.match(callee.identity, /^(sha256:)?[a-f0-9]{64}$/);
  assert.deepEqual([callee.startLine, callee.endLine, caller.startLine, caller.endLine], [1, 1, 2, 2]);
  const edge = route.edges.find(row => row.source === caller.id && row.target === callee.id && row.kind === "calls");
  assert.ok(edge, JSON.stringify(route));
  assert.match(edge.authority, /^(syntax_exact|name_resolved|compiler_or_lsp_resolved)$/);
  assert.equal(route.edges.some(row => row.source === callee.id && row.target === caller.id), false);
  assert.match(route.coverage.limitations.join(" "), /Partial native graph/);
  const routeProof = { head: page.head, paths: routeQuery.paths, generation: route.generation, edgeId: edge.id };
  assert.equal((await answer("file", { ...sourceInput, route: routeProof })).digest, opened.digest);
  assert.deepEqual(await answer("file", { ...sourceInput, route: { ...routeProof, edgeId: "0".repeat(64) } }, 409), { state: "stale" });
  const paths = ["alpha.ts", "beta.ts"];
  const cross = await answer("routes", { ...routeQuery, paths });
  const endpoints = new Map(cross.nodes.map(node => [node.id, node.path]));
  const relation = cross.edges.find(row => row.kind === "imports" &&
    endpoints.get(row.source) === "alpha.ts" && endpoints.get(row.target) === "beta.ts");
  assert.ok(relation, JSON.stringify(cross));
  const connection = { head: page.head, paths, generation: cross.generation, edgeId: relation.id };
  assert.equal((await answer("file", { ...sourceInput, path: "beta.ts", route: connection })).text, moduleSource);
  assert.deepEqual(await answer("file", { ...sourceInput, path: "alpha.ts", route: connection }, 409), { state: "stale" });
  assert.deepEqual(await answer("file", { ...sourceInput, path: "foreign.rs" }), {
    ...address(other), state: "boundary", reason: "outside", path: "foreign.rs", head: page.head,
  });
  assert.equal((await answer("file", { ...sourceInput, path: "broken.bin" })).reason, "binary");
  assert.equal((await answer("file", { ...sourceInput, path: "note-1.txt" })).coverage.state, "unsupported");

  const require = createRequire(resolve(sdk, "../../dashboard/package.json"));
  const { JSDOM } = require("jsdom");
  const delivered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  let intercept = true;
  const dom = await JSDOM.fromURL(url.href, {
    resources: "usable", runScripts: "dangerously",
    beforeParse(window) {
      window.AbortController = AbortController;
      window.fetch = async (path, options) => {
        const response = await fetch(new URL(path, url), {
          ...options, headers: { ...options.headers, Origin: window.location.origin },
        });
        if (path === "/api/file" && intercept) {
          intercept = false;
          delivered.resolve();
          await delayed.promise;
        }
        return response;
      };
    },
  });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  if (document.readyState !== "complete") await once(dom.window, "load");
  const element = id => document.getElementById(id);
  const rendered = predicate => new Promise((resolve, reject) => {
    const stop = () => { observer.disconnect(); clearTimeout(timeout); };
    const check = () => { if (predicate()) { stop(); resolve(); } };
    const observer = new dom.window.MutationObserver(check);
    const timeout = setTimeout(() => { stop(); reject(new Error(element("status").textContent)); }, 15_000);
    observer.observe(document.body, { childList: true, attributes: true, subtree: true });
    check();
  });
  const switchTo = row => {
    element("checkout").value = row.checkoutId;
    element("checkout").dispatchEvent(new dom.window.Event("change"));
  };
  const door = name => [...element("entries").querySelectorAll("button")].find(button => button.textContent === name);
  await rendered(() => !element("browse").hidden && !!door("lib.rs"));
  switchTo(other);
  await rendered(() => !element("browse").hidden && !!door("lib.rs"));
  const previous = door("lib.rs").onclick();
  await Promise.race([delivered.promise, previous.then(() => assert.fail("File response was not intercepted"))]);
  switchTo(main);
  assert.equal(element("entries").childElementCount, 0);
  assert.equal(element("directory").textContent, "");
  await rendered(() => !element("browse").hidden && !!door("lib.rs"));
  delayed.resolve();
  await previous;
  assert.equal(element("file-reading").hidden, true);
  assert.equal(element("file-source").textContent, "");
  await door("lib.rs").onclick();
  assert.match(element("file-source").textContent, /fn target/);
  assert.doesNotMatch(element("file-source").textContent, /quiet_target/);
  switchTo(other);
  await rendered(() => !element("browse").hidden && !!door("lib.rs"));
  await element("read-routes").onclick();
  const destination = [...element("routes").querySelectorAll("button")].find(button =>
    /alpha\.ts \[.* → beta\.ts \[.* · imports/.test(button.textContent));
  assert.ok(destination, element("route-coverage").textContent);
  await destination.onclick();
  assert.equal(element("file-source").textContent, moduleSource);
  if (process.env.TD_STANDALONE_BROWSER === "1") {
    const { walkDashboard } = await import("./installed-world.mjs");
    await walkDashboard(require("@playwright/test").chromium, url.href, other.checkoutId, registry, grant);
  }
  await writeFile(join(quiet, "lib.rs"), "pub fn quiet_target() {}\npub fn quiet_caller() { }\n");
  assert.deepEqual(await answer("routes", { ...routeQuery, generation: route.generation }, 409), { state: "stale" });
  assert.deepEqual(await answer("file", { ...sourceInput, digest: opened.digest }, 409), { state: "stale" });
  const updated = await answer("routes", routeQuery);
  assert.notEqual(updated.generation, route.generation);
  assert.equal(updated.edges.some(row => row.kind === "calls"), false);
  const edited = await answer("file", sourceInput);
  assert.notEqual(edited.digest, opened.digest);
  const editedTarget = edited.symbols.find(row => row.qualifiedName.endsWith("quiet_target"));
  assert.equal(editedTarget.identity, callee.identity);
  assert.notEqual(editedTarget.id, callee.id);
  if (process.platform !== "win32") {
    const active = await readFile(registry);
    const archived = JSON.stringify([{ ...grant, state: "archived" }]);
    const common = join(linked ? root : quiet, ".git");
    const admission = join(common, "admission");
    const exclude = join(common, "info", "exclude");
    await mkdir(dirname(exclude), { recursive: true });
    await rm(exclude, { force: true });
    git("-C", quiet, "config", "core.excludesFile", admission);
    for (const [name, input] of [["directory", directory(other)], ["routes", routeQuery], ["file", sourceInput], ["places", room],
      ["land", { ...address(other), more: true }]]) {
      assert.equal((await post(name, input)).status, 200, name);
      const response = await withdrawDuring(name, () => post(name, input), admission, exclude, () => writeFile(registry, archived));
      assert.deepEqual([name, response.status, await response.json()], [name, 403, { state: "denied" }]);
      await writeFile(registry, active);
    }
  }
  await writeFile(join(quiet, "new-door.txt"), "New\n");
  assert.deepEqual(await answer("directory", directory(other, page.next), 409), { state: "stale" });
  await writeFile(registry, JSON.stringify([{ ...grant, state: "archived" }]));
  assert.deepEqual(await answer("routes", routeQuery, 403), { state: "denied" });
  assert.deepEqual(await answer("file", sourceInput, 403), { state: "denied" });
  assert.deepEqual(await answer("places", excerpt, 403), { state: "denied" });
  await door("lib.rs").onclick();
  assert.equal(element("checkout").value, main.checkoutId);
  assert.equal(element("file-reading").hidden, true);
  assert.equal(element("file-source").textContent, "");
  await writeFile(registry, "[]");
  assert.deepEqual(await answer("directory", directory(other), 403), { state: "denied" });
  assert.deepEqual(await answer("projects", {}), [main]);
  const submit = async id => {
    const form = element(id);
    const button = form.querySelector("button");
    form.requestSubmit();
    assert.equal(button.disabled, true);
    await new Promise(resolve => {
      const observer = new dom.window.MutationObserver(() => {
        if (!button.disabled) { observer.disconnect(); resolve(); }
      });
      observer.observe(button, { attributes: true });
    });
    assert.equal(document.querySelector("article").hidden, false, element("status").textContent);
  };
  element("lookup").elements.path.value = "lib.rs";
  element("lookup").elements.symbol.value = "target";
  await submit("lookup");
  assert.equal(element("source").textContent, declaration);
  assert.match(element("callers").textContent, /caller · lib.rs:2/);
  assert.match(element("tests").textContent, /reaches/);
  assert.match(element("decisions").textContent, /SDK decision.*matching/);
  element("save").elements.note.value = "Dashboard decision";
  await submit("save");
  assert.match(element("decisions").textContent, /Dashboard decision.*matching/);
  assert.deepEqual(reopen().decisions.map(item => item.note), ["Dashboard decision", "SDK decision"]);
  await writeFile(file, source + "// saved edit\n");
  const stale = await post("remember", { ...decision, projectRevision: 2 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).state, "stale");
  const changed = reopen();
  assert.equal(changed.projectRevision, 2);
  assert.equal(changed.decisions[0].source, "changed");

  const refuseBeforeListen = async state => {
    const child = spawn(process.execPath, [cli, root, "--dashboard"], { cwd: home, env });
    const exited = once(child, "close");
    const output = createInterface({ input: child.stdout });
    try {
      const [line] = await once(output, "line");
      assert.deepEqual(JSON.parse(line), { state });
      assert.deepEqual(await exited, [1, null]);
    } finally {
      child.kill();
    }
  };
  const servedPage = await (await fetch(url.origin)).text();
  await writeFile(join(assets, "index.html"), "<title>replaced</title>");
  assert.equal(await (await fetch(url.origin)).text(), servedPage);
  await refuseBeforeListen("invalid-record");
  const metadata = join(modules, "dashboard", "package.json");
  const installed = JSON.parse(await readFile(metadata, "utf8"));
  await writeFile(metadata, JSON.stringify({ ...installed, version: "0.0.0" }));
  await refuseBeforeListen("incompatible");
});

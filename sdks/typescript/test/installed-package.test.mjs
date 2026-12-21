import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const sdk = resolve(import.meta.dirname, "..");
const application = process.env.TD_STANDALONE_TARBALL;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === "win32"
  ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
const dashboard = process.env.TD_DASHBOARD_TARBALL;

test(dashboard ? "installed SDK and dashboard share cited decisions" :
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

  const server = spawn(process.execPath, [cli, root, "--dashboard", "--history", history], { cwd: home, env });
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

  const require = createRequire(resolve(sdk, "../../dashboard/package.json"));
  const { JSDOM } = require("jsdom");
  const dom = await JSDOM.fromURL(url.href, {
    resources: "usable", runScripts: "dangerously",
    beforeParse(window) {
      window.fetch = (path, options) => fetch(new URL(path, url), {
        ...options, headers: { ...options.headers, Origin: window.location.origin },
      });
    },
  });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  if (document.readyState !== "complete") await once(dom.window, "load");
  const element = id => document.getElementById(id);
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
  const page = await (await fetch(url.origin)).text();
  await writeFile(join(assets, "index.html"), "<title>replaced</title>");
  assert.equal(await (await fetch(url.origin)).text(), page);
  await refuseBeforeListen("invalid-record");
  const metadata = join(modules, "dashboard", "package.json");
  const installed = JSON.parse(await readFile(metadata, "utf8"));
  await writeFile(metadata, JSON.stringify({ ...installed, version: "0.0.0" }));
  await refuseBeforeListen("incompatible");
});

// pkg.pr.new rewrites optionalDependencies only when given directories. Reuse
// the release stager and the exact addon bytes exercised by each matrix job.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const [command, input, output] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const targets = read(new URL("../../../.github/release-targets.json", import.meta.url)).include;
const sdk = read(new URL("../package.json", import.meta.url));
const facade = path.join(output, "sdk");

function checkedFile(directory, name, expected) {
  const file = path.join(directory, name);
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), expected.sha256, file);
  return file;
}

if (command === "stage") {
  assert.deepEqual(readdirSync(input).sort(), targets.map(({ target }) => `sdk-preview-${target}`).sort());
  mkdirSync(output);
  const dependencies = {};
  for (const { target } of targets) {
    const directory = path.join(input, `sdk-preview-${target}`);
    const receipt = read(path.join(directory, "receipt.json"));
    assert.equal(receipt.target, target);
    const addon = checkedFile(directory, "tracedecay_sdk_node.node", receipt.addon);
    const native = path.join(output, target);
    execFileSync(process.execPath, [
      path.join(import.meta.dirname, "native-packages.mjs"), "stage",
      "--target", target, "--addon", addon, "--out", native,
    ]);
    const manifest = read(path.join(native, "package.json"));
    assert.deepEqual(manifest.os, [receipt.platform]);
    assert.deepEqual(manifest.cpu, [receipt.architecture]);
    assert(!Object.hasOwn(dependencies, manifest.name));
    dependencies[manifest.name] = manifest.version;
    if (target === "x86_64-unknown-linux-gnu") {
      const archive = checkedFile(directory, "facade.tgz", receipt.facade_package);
      mkdirSync(facade);
      execFileSync("tar", ["-xzf", archive, "-C", facade, "--strip-components=1"]);
    }
  }
  const file = path.join(facade, "package.json");
  const manifest = read(file);
  assert.equal(manifest.name, "@tracedecay/sdk");
  assert.equal(manifest.version, sdk.version);
  assert.deepEqual(manifest.optionalDependencies, dependencies);
  delete manifest.scripts;
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
} else if (command === "report") {
  const { packages } = read(input);
  const expected = [sdk.name, ...Object.keys(read(path.join(facade, "package.json")).optionalDependencies)];
  assert.deepEqual(packages.map(({ name }) => name).sort(), expected.sort());
  console.log("## TraceDecay SDK preview\n");
  for (const { name, url, shasum } of packages) {
    assert.equal(url, `https://pkg.pr.new/${process.env.GITHUB_REPOSITORY}/${name}@${process.env.PR_HEAD_SHA}`);
    assert.match(shasum, /^[0-9a-f]{40}$/);
    console.log(`- [${name}](${url}) · SHA-1 \`${shasum}\``);
    if (name === sdk.name) console.log(`\n  \`npm install ${url}\`\n`);
  }
} else {
  throw new Error("expected stage or report");
}

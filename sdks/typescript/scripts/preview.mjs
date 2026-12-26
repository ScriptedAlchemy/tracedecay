// Prepare tested packages for a pkg.pr.new preview, then list their install
// URLs. The run builds one platform, so the CLI preview is Linux x64 only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const engine = "@tracedecay/standalone-linux-x64-gnu";
const names = ["@tracedecay/sdk", "@tracedecay/standalone", engine];
const [command, input, output] = process.argv.slice(2);

function unpack() {
  mkdirSync(output);
  const files = readdirSync(input, { recursive: true }).filter(file => file.endsWith(".tgz"));
  assert.equal(files.length, names.length);
  for (const file of files) {
    const directory = resolve(output, file.split(/[\\/]/).at(-1).replace(/\.tgz$/, ""));
    mkdirSync(directory);
    execFileSync("tar", ["-xzf", resolve(input, file), "-C", directory, "--strip-components=1"]);
    const path = join(directory, "package.json");
    const { scripts: _, ...manifest } = JSON.parse(readFileSync(path, "utf8"));
    assert.ok(names.includes(manifest.name), manifest.name);
    // pkg-pr-new points a dependency at its preview only when both are published.
    if (manifest.optionalDependencies)
      manifest.optionalDependencies = { [engine]: manifest.optionalDependencies[engine] };
    writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
  }
}

function report() {
  const { packages } = JSON.parse(readFileSync(input, "utf8"));
  assert.deepEqual(packages.map(({ name }) => name).sort(), names);
  console.log("## TraceDecay previews\n");
  for (const { name, url, shasum } of packages) {
    assert.equal(url, `https://pkg.pr.new/${process.env.GITHUB_REPOSITORY}/${name}@${process.env.PR_HEAD_SHA}`);
    assert.match(shasum, /^[0-9a-f]{40}$/);
    if (name === engine) continue;
    console.log(`- [${name}](${url}) · SHA-1 \`${shasum}\``);
    console.log(name === "@tracedecay/standalone"
      ? `\n  Linux x64 with glibc only: \`npx ${url} --help\`\n` : `\n  \`npm install ${url}\`\n`);
  }
}

assert.ok(command === "unpack" ? output : command === "report" && input,
  "Usage: preview.mjs <unpack <packages> <new-directory> | report <preview.json>>");
(command === "unpack" ? unpack : report)();

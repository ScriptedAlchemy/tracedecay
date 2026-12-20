import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const { packages } = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert.deepEqual(packages.map(({ name }) => name), [manifest.name]);
console.log("## TraceDecay SDK preview\n");
for (const { name, url, shasum } of packages) {
  assert.equal(url, `https://pkg.pr.new/${process.env.GITHUB_REPOSITORY}/${name}@${process.env.PR_HEAD_SHA}`);
  assert.match(shasum, /^[0-9a-f]{40}$/);
  console.log(`- [${name}](${url}) · SHA-1 \`${shasum}\``);
  console.log(`\n  \`npm install ${url}\`\n`);
}

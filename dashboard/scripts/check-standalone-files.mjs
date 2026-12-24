// The standalone CLI serves a dashboard only when every built file is one it
// names. Check the real production build against that same reader, so a new
// asset that the reader does not name fails here rather than in an installed
// package.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { refusedDashboardFiles } from "../../plugin/t3/src/core/dashboard.mjs";

const [bundle] = process.argv.slice(2);
assert.ok(bundle, "Pass the built app-dist directory");
const manifest = JSON.parse(await readFile(path.join(bundle, "asset-manifest.json"), "utf8"));
assert.ok(manifest.allFiles.length > 0, "The dashboard build listed no files");
assert.deepEqual(refusedDashboardFiles(manifest), [],
  "The standalone dashboard reader in plugin/t3/src/core/dashboard.mjs refuses these built files");
console.log(`The standalone reader accepts all ${manifest.allFiles.length} built dashboard files.`);

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("a root archive is used only when it is the one the release was built for", async t => {
  const directory = await mkdtemp(join(tmpdir(), "release-lock-"));
  const saved = process.env.TRACEDECAY_CI_ROOT;
  t.after(async () => {
    if (saved === undefined) delete process.env.TRACEDECAY_CI_ROOT; else process.env.TRACEDECAY_CI_ROOT = saved;
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, "root.tar");
  await writeFile(root, "the image");
  const digest = "sha256:" + createHash("sha256").update("the image").digest("hex");
  // The module reads the release that lies beside it.
  await copyFile(new URL("release-lock.ts", import.meta.url), join(directory, "release-lock.ts"));
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  await writeFile(join(directory, "release.json"), JSON.stringify({ images: { "linux/arm64": digest }, ci: { artifactManifest: "a".repeat(64) } }));
  process.env.TRACEDECAY_CI_ROOT = root;
  const { imageOptions } = await import(pathToFileURL(join(directory, "release-lock.ts")).href);
  assert.deepEqual(await imageOptions("linux/arm64"), { root });
  await writeFile(root, "another image");
  await assert.rejects(imageOptions("linux/arm64"), /Wrong CI root archive/);
  await assert.rejects(imageOptions("linux/amd64"), /no image/);
});

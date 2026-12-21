import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const directory = join(import.meta.dirname, "dist");
export const release = JSON.parse(await readFile(join(import.meta.dirname, "release.json"), "utf8"));
if (!/^sha256:[a-f0-9]{64}$/.test(release.image) || !/^[a-f0-9]{64}$/.test(release.ci.artifactManifest)) {
  throw Error("Invalid image or application pin");
}

// A prepared image can also be kept as an exported root archive on a Docker-free submitter.
export async function imageOptions() {
  const root = process.env.TRACEDECAY_CI_ROOT;
  if (!root) return { image: release.image };
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(root)) hash.update(chunk);
  if ("sha256:" + hash.digest("hex") !== release.image) throw Error("Wrong CI root archive");
  return { root };
}

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Platform } from "./sessions.ts";

export const directory = join(import.meta.dirname, "dist");
export const release = JSON.parse(await readFile(join(import.meta.dirname, "release.json"), "utf8"));
const images: Partial<Record<Platform, string>> = release.images;
if (!Object.keys(images).length || !Object.values(images).every(image => /^sha256:[a-f0-9]{64}$/.test(image)) ||
    !/^[a-f0-9]{64}$/.test(release.ci.artifactManifest)) throw Error("Invalid image or application pin");
export const platforms = Object.keys(images) as Platform[];

// A prepared image can also be kept as an exported root archive on a Docker-free submitter.
const roots = { "linux/arm64": process.env.TRACEDECAY_CI_ROOT, "linux/amd64": process.env.TRACEDECAY_CI_ROOT_AMD64 };
export async function imageOptions(platform: Platform) {
  const image = images[platform], root = roots[platform];
  if (!image) throw Error("This release has no image for " + platform);
  if (!root) return { image };
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(root)) hash.update(chunk);
  if ("sha256:" + hash.digest("hex") !== image) throw Error("Wrong CI root archive for " + platform);
  return { root };
}

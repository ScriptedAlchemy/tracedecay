import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expose } from "@fabric/application/expose";
import { CI } from "./contract.ts";
import { controller } from "./results.ts";

declare const __RUNNER__: string;
declare const __IMAGES__: Record<string, string | undefined>;
declare const __POLICY__: string;
declare const __WORKER__: string;

export const { descriptor, open } = expose(CI, async ({ signal, resources, configuration }) => {
  const root = resources?.workspace;
  if (typeof root !== "string") throw Error("Missing session workspace");
  const image = __IMAGES__["linux/" + (process.arch === "x64" ? "amd64" : process.arch)];
  if (!image) throw Error("This release has no image for " + process.arch);
  const policy = join(root, "ci-change-scope.py");
  await writeFile(policy, __POLICY__);
  const worker = join(root, "check-worker.cjs");
  await writeFile(worker, __WORKER__);
  const reserved = (configuration as { reserved?: boolean } | undefined)?.reserved === true;
  return controller({ root, policy, runner: __RUNNER__, image, worker, reserved }, signal);
});

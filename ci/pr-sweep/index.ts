import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expose } from "@fabric/application/expose";
import { CI } from "./contract.ts";
import { controller } from "./results.ts";

declare const __RUNNER__: string;
declare const __IMAGES__: Record<string, string | undefined>;
declare const __POLICY__: string;

export const { descriptor, open } = expose(CI, async ({ signal, resources }) => {
  const root = resources?.workspace;
  if (typeof root !== "string") throw Error("Missing session workspace");
  const image = __IMAGES__["linux/" + (process.arch === "x64" ? "amd64" : process.arch)];
  if (!image) throw Error("This release has no image for " + process.arch);
  const policy = join(root, "ci-change-scope.py");
  await writeFile(policy, __POLICY__);
  return controller({ root, policy, runner: __RUNNER__, image }, signal);
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expose } from "@fabric/application/expose";
import { CI } from "./contract.ts";
import { controller } from "./results.ts";

declare const __RUNNER__: string;
declare const __IMAGE__: string;
declare const __POLICY__: string;

export const { descriptor, open } = expose(CI, async ({ signal, resources }) => {
  const root = resources?.workspace;
  if (typeof root !== "string") throw Error("Missing session workspace");
  const policy = join(root, "ci-change-scope.py");
  await writeFile(policy, __POLICY__);
  return controller({ root, policy, runner: __RUNNER__, image: __IMAGE__ }, signal);
});

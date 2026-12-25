import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { standaloneDeclarations } from "./standalone.mjs";

const name = "sdks/typescript/src/standalone.d.ts";
const file = resolve(import.meta.dirname, "../../..", name);
const declarations = standaloneDeclarations();

if (!process.argv.includes("--check")) {
  writeFileSync(file, declarations);
  process.stdout.write(`wrote ${name}\n`);
} else if (existsSync(file) && readFileSync(file, "utf8") === declarations) {
  process.stdout.write("contracts up to date\n");
} else {
  process.stderr.write(`stale contracts output: ${name}\n`);
  process.stderr.write("Run `pnpm --dir dashboard run contracts:generate` and commit the result.\n");
  process.exitCode = 1;
}

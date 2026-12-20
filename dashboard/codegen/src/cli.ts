import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  existsSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { standaloneDeclarations } from "./standalone.mjs";
import { checkContractTypes } from "./typecheck.ts";
import { generateContracts, OUTPUT_FILES, type JsonSchema } from "./generate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = resolve(HERE, "..", "..");
const REPOSITORY_ROOT = resolve(DASHBOARD_ROOT, "..");

/** Validate decoder implementations once at generation, outside dashboard checks. */
function checkDecoderTypes(files: Record<string, string>): void {
  // Keep staging beneath dashboard so zod resolves from the same installation.
  const directory = mkdtempSync(join(DASHBOARD_ROOT, ".contract-check-"));
  try {
    for (const file of Object.values(OUTPUT_FILES)) {
      const source = files[file];
      if (source === undefined) throw new Error(`missing generated contract: ${file}`);
      writeFileSync(join(directory, basename(file)), source.replace("// @ts-nocheck\n", ""));
    }
    checkContractTypes(directory, ["decoders.ts", "generated.ts"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Every generated output, keyed by its repository-relative path. */
function generatedOutputs(): Record<string, string> {
  const schema = join(DASHBOARD_ROOT, "codegen/schemas/dashboard-contracts.schema.json");
  const { files } = generateContracts([JSON.parse(readFileSync(schema, "utf8")) as JsonSchema]);
  checkDecoderTypes(files);
  const outputs: Record<string, string> = { "sdks/typescript/src/standalone.d.ts": standaloneDeclarations() };
  for (const [rel, content] of Object.entries(files)) outputs[`dashboard/${rel}`] = content;
  return outputs;
}

function run(): number {
  const mode = process.argv.includes("--check") ? "check" : "generate";
  const files = generatedOutputs();

  if (mode === "check") {
    let stale = false;
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(REPOSITORY_ROOT, rel);
      const current = existsSync(abs) ? readFileSync(abs, "utf8") : null;
      if (current !== content) {
        stale = true;
        process.stderr.write(`stale contracts output: ${rel}\n`);
      }
    }
    if (stale) {
      process.stderr.write("Run `pnpm --dir dashboard run contracts:generate` and commit the result.\n");
      return 1;
    }
    process.stdout.write("contracts up to date\n");
    return 0;
  }

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(REPOSITORY_ROOT, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    process.stdout.write(`wrote ${rel}\n`);
  }
  return 0;
}

process.exit(run());

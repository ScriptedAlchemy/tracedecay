import { createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { programSchema } from '../../src/workspaces/agents/squad/village/program.ts';
import { readRepository } from './repository.mjs';
import { scriptProgram } from './scripts.mjs';

function* verifiedJson({ files, ...header }) {
  const metadata = programSchema.omit({ files: true }).parse(header);
  yield `${JSON.stringify(metadata).slice(0, -1)},"files":[\n`;
  const fileSchema = programSchema.shape.files.element;
  for (const [index, file] of files.entries()) {
    yield `${index ? ',' : ''}${JSON.stringify(fileSchema.parse(file))}\n`;
  }
  yield ']}\n';
}

async function main() {
  const { positionals: [checkout, output, ...extra], values } = parseArgs({ allowPositionals: true, options: { addon: { type: 'string' } } });
  const addon = values.addon ?? process.env.TRACEDECAY_ENGINE_ADDON;
  if (!checkout || !output || extra.length || !addon) {
    throw new Error('Usage: node scripts/bramblewick-index/index.mjs REPO OUTPUT.json --addon ENGINE.node');
  }
  const { sources, ...options } = await readRepository(checkout);
  const { CodeEngine, catalog } = createRequire(import.meta.url)(resolve(addon));
  const engine = new CodeEngine('bramblewick', 'index');
  const program = await scriptProgram(engine, sources, { ...options, engineRevision: catalog().revision })
    .finally(() => engine.close());
  const outputPath = resolve(output);
  const staging = await mkdtemp(join(dirname(outputPath), '.bramblewick-index-'));
  try {
    const temporary = join(staging, 'program.json');
    await pipeline(Readable.from(verifiedJson(program)), createWriteStream(temporary));
    await rename(temporary, outputPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.stderr?.toString().trim() || error.message);
    process.exitCode = 1;
  });
}

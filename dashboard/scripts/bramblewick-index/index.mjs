import { createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { programSchema } from '../../src/workspaces/agents/squad/village/program.ts';
import { analyze } from './analyze.mjs';
import { readRepository } from './repository.mjs';

export { analyze };

function* verifiedJson({ files, ...header }) {
  const metadata = programSchema.omit({ files: true }).parse(header);
  yield `${JSON.stringify(metadata).slice(0, -1)},"files":[\n`;
  const fileSchema = programSchema.shape.files.element;
  for (const [index, file] of files.entries()) {
    yield `${index ? ',' : ''}${JSON.stringify(fileSchema.parse(file))}\n`;
  }
  yield ']}\n';
}

async function main([checkout, output, ...extra]) {
  if (!checkout || !output || extra.length) {
    throw new Error('Usage: node scripts/bramblewick-index/index.mjs REPO OUTPUT.json');
  }
  const { sources, ...options } = await readRepository(checkout);
  const program = analyze(sources, options);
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.stderr?.toString().trim() || error.message);
    process.exitCode = 1;
  });
}

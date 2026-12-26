import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(import.meta.dirname);
const cli = join(dirname(fileURLToPath(import.meta.resolve('@rstest/core/package.json'))), 'bin/rstest.js');

export function rstestArgs(file: string) {
  return [cli, 'run', '--root', root, '--include', relative(root, file).replaceAll('\\', '/')];
}

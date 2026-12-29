#!/usr/bin/env node
// Prints a cache key for the native engine: key.mjs <target> <config> [test].
// It covers every file that can change the compiled bytes. The product version
// is left out, because no Rust source reads it and each release changes it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const inputs = ['.github/actions/build-engine', 'crates', 'engine', 'patches', 'scripts/bazel', 'scripts/BUILD.bazel', 'BUILD.bazel', 'MODULE.bazel', 'MODULE.bazel.lock',
  '.bazelrc', '.bazelversion', '.cargo', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'];
const version = readFileSync('version.txt', 'utf8').trim();
const files = execFileSync('git', ['ls-files', '-z', '--', ...inputs], { encoding: 'utf8' }).split('\0').filter(Boolean).sort();
const reads = /CARGO_PKG_VERSION/;
const hash = createHash('sha256');
for (const file of files) {
  const text = readFileSync(file, 'latin1');
  if (file.endsWith('.rs') && reads.test(text)) throw new Error(`${file} reads the version, so the engine key must include it.`);
  hash.update(`${file}\0${text.replaceAll(version, 'VERSION')}\0`);
}
const [target, config, test = ''] = process.argv.slice(2);
if (!target || !config) throw new Error('Usage: key.mjs <target> <config> [test]');
hash.update(JSON.stringify(process.env.BAZEL_LINKOPTS ?? null));
const qualification = test ? createHash('sha256').update(test).digest('hex') : 'untested';
console.log(['tracedecay-engine', target, config, process.env.ImageOS ?? 'local', hash.digest('hex'), qualification].join('-'));

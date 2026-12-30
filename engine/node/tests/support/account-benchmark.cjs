const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { resolve } = require('node:path');

const { CodeEngine } = require(resolve(process.env.TRACEDECAY_ENGINE_ADDON));
const sources = [{ path: 'target.ts', source: 'export function target() { return 1; }' }];
for (let i = 0; i < 96; i++) {
  sources.push({
    path: 'caller' + String(i).padStart(2, '0') + '.ts',
    source: [
      "import { target } from './target';",
      'export function caller' + i + '() { return target(); }',
      ...Array.from({ length: 24 }, () => '// target and targeté'),
    ].join('\r\n'),
  });
}

async function main() {
  const engine = new CodeEngine('fixture.accounting', 'checkout');
  try {
    await engine.index(sources);
    const times = [];
    let digest;
    for (let run = 0; run < 4; run++) {
      const start = performance.now();
      const answer = await engine.account('callers', 1, sources, 'unused', [], 'target.ts', 'target', undefined, []);
      const elapsed = performance.now() - start;
      assert.equal(answer.truncated, false);
      assert.deepEqual(answer.unreadable, []);
      assert.equal(answer.morePlaces, 96 * 4);
      assert.equal(answer.places.length, 96 * 20);
      for (const [i, hit] of answer.places.entries()) {
        assert.equal(hit.path, sources[1 + Math.floor(i / 20)].path);
        assert.equal(hit.line, 3 + i % 20);
        assert.equal(hit.form, 'a comment');
        assert.equal(hit.name, 'target');
      }
      const hash = createHash('sha256').update(JSON.stringify(answer)).digest('hex');
      if (run === 0) digest = hash;
      else {
        assert.equal(hash, digest);
        times.push(elapsed);
      }
    }
    console.log(JSON.stringify({
      node: process.version, arch: process.arch, files: sources.length, digest, times,
      medianMs: times.toSorted((a, b) => a - b)[1], peakMiB: process.resourceUsage().maxRSS / 1024,
    }));
  } finally {
    engine.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

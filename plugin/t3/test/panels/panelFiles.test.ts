import assert from 'node:assert/strict';
import { join, relative, resolve } from 'node:path';
import { test } from '@rstest/core';
import { servedFile } from '../openPanel.mjs';

const web = resolve('/tmp/td-pack/web');
const manifest = join(web, 'mf-manifest.json');

test('the panel host serves a build whose directory is not normalized', () => {
  // `mktemp -d "$TMPDIR/td-pack"` gives the double slash when TMPDIR ends with one.
  for (const directory of [web, '/tmp//td-pack/web', '/tmp/td-pack/web/', '/tmp/./td-pack/../td-pack/web', relative('.', web)]) {
    assert.equal(servedFile(directory, 'mf-manifest.json'), manifest, directory);
    assert.equal(servedFile(directory, 'static/js/e.js'), join(web, 'static/js/e.js'), directory);
  }
});

test('the panel host refuses every path outside its build', () => {
  for (const directory of [web, '/tmp//td-pack/web', '/tmp/td-pack/web/']) {
    for (const path of ['', '.', '..', '../secret', '../web-other/mf-manifest.json', 'static/../../secret', '/etc/passwd', '//etc/passwd']) {
      assert.equal(servedFile(directory, path), undefined, `${directory} ${path}`);
    }
  }
});

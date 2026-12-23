import { cp, mkdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');

// Copy what a companion build reads into a new checkout. Returns its plugin directory.
export async function copyPluginSource(checkout) {
  const plugin = join(checkout, 'plugin/t3');
  await mkdir(plugin, { recursive: true });
  for (const file of [
    'LICENSE', 'NOTICE', 'crates/tracedecay-engine-node/Cargo.toml',
    'dashboard/src', 'dashboard/scripts/bramblewick-index', 'plugin/t3',
    'scripts/publish-npm-packages.mjs',
  ])
    await cp(join(root, file), join(checkout, file), { recursive: true,
      filter: file => !['node_modules', 'test', 'dist'].some(name => file === join(root, 'plugin/t3', name)) });
  await symlink(join(root, 'dashboard/node_modules'), join(checkout, 'dashboard/node_modules'), 'dir');
  return plugin;
}

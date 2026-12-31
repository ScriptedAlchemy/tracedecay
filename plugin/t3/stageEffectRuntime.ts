import { copyFile, cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// The CLI executes Effect's original JavaScript. Leave the development sources,
// declarations and source maps out of the private runtime in the npm archive.
export async function stageEffectRuntime(manifest: string, destination: string) {
  const source = dirname(manifest);
  await mkdir(destination);
  await Promise.all([
    ...['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'].map(name =>
      copyFile(join(source, name), join(destination, name))),
    cp(join(source, 'dist'), join(destination, 'dist'), {
      recursive: true, dereference: true,
      filter: path => !path.endsWith('.map') && !path.endsWith('.d.ts'),
    }),
  ]);
}

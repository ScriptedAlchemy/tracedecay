// Creates a disposable T3 profile and two synthetic repositories on this machine.
//   node profile.mjs <profile> <library repository> <harbor repository> <label>
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const [profile, library, harbor, label] = process.argv.slice(2);
const repositories = { [library]: {
  'src/library.ts': 'export class Writer {\n  run() { return "write"; }\n}\n\nexport class Reader {\n  run() { return "read"; }\n}\n',
  'src/consumer.ts': 'import { Reader } from "./library";\nexport function read() { return new Reader().run(); }\n',
  'app/index.ts': 'import { read } from "../src/consumer";\nexport function check() { return read(); }\n',
  'package.json': '{ "name": "synthetic-library", "private": true, "type": "module" }\n',
}, [harbor]: {
  // No path is shared with the library, so a file found here cannot come from there.
  'quay/berths.ts': 'export const quay = "north";\n',
  'package.json': '{ "name": "synthetic-harbor", "private": true, "type": "module" }\n',
} };
for (const [repository, files] of Object.entries(repositories)) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), text);
  }
  for (const args of [['init', '-qb', 'main', '--template='], ['add', '.'],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Synthetic files']])
    execFileSync('git', args, { cwd: repository, stdio: 'inherit' });
}
const sessions = join(profile, 'agent');
await mkdir(sessions, { recursive: true, mode: 0o700 });
await mkdir(join(profile, 'userdata'), { recursive: true });
await writeFile(join(profile, 'userdata/settings.json'), JSON.stringify({
  environmentName: label,
  // Otherwise T3 answers the agent's approval request itself.
  defaultRuntimeMode: 'approval-required',
  providerInstances: { scripted: { driver: 'acpRegistry', displayName: 'Scripted agent', enabled: true, config: {
    source: 'local', commandPath: process.execPath, commandArgs: [join(import.meta.dirname, 'agent.mjs'), sessions] } } },
}, null, 2));

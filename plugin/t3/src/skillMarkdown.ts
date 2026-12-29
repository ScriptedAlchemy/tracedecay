import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function readSkillMarkdown(): Record<string, string> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
  return Object.fromEntries(readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(({ name }) => name).sort()
    .map(name => [name, readFileSync(join(root, name, 'SKILL.md'), 'utf8')]));
}

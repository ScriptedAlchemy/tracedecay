import { PROJECT_TRACKED_FOLDERS_MAX } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';

export const repositoryId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}\.[a-f0-9]{64}$/));
// The project root plus every tracked folder fit in 64 KiB. Each row has a 129-byte
// ID and at most 288 bytes of label after removing control codes and lone surrogates.
export const RepositoryChoices = Schema.Array(Schema.Struct({
  id: repositoryId, name: Schema.String.check(Schema.isMaxLength(96)),
})).check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX + 1));

export const repositoryChoices = (rows: readonly { id: string; name: string }[]) =>
  rows.map(({ id, name }) => ({
    id, name: /[/\\]/.test(name) ? 'Repository' : name.slice(0, 96).replace(/[\u0000-\u001f\ud800-\udfff]/gu, ' '),
  }));

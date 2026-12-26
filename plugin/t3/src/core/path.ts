import * as Schema from 'effect/Schema';

export const maxSourceBytes = 1024 * 1024;

// T3 allows 512 characters per key. A decision adds "491/" and "/" plus 16 revision digits.
export const maxDecisionPathLength = 512 - 4 - 1 - 16;

const repositoryPath = (limit: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(limit),
  Schema.makeFilter(value => !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(
    part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git') ||
      'Use a checkout-relative path with forward slashes and no empty, dot, parent or .git segments.'));

export const relativePath = repositoryPath(maxDecisionPathLength);

const encoder = new TextEncoder();
export const codePath = repositoryPath(360).check(Schema.makeFilter(value =>
  encoder.encode(value).length <= 360 || 'The repository-relative path exceeds 360 UTF-8 bytes.'));

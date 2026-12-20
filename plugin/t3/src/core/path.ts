import * as Schema from 'effect/Schema';

export const maxSourceBytes = 1024 * 1024;

export const relativePath = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(360),
  Schema.makeFilter(value => !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(
    part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git') ||
      'Use a checkout-relative path with forward slashes and no empty, dot, parent or .git segments.'));

const encoder = new TextEncoder();
export const codePath = relativePath.check(Schema.makeFilter(value =>
  encoder.encode(value).length <= 360 || 'The repository-relative path exceeds 360 UTF-8 bytes.'));

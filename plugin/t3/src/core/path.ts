import * as Schema from 'effect/Schema';

export const maxSourceBytes = 1024 * 1024;

// T3 allows 512 characters per key. A decision adds "491/" and "/" plus 16 revision digits.
export const maxDecisionPathLength = 512 - 4 - 1 - 16;

// Effect exports Unicode patterns to JSON Schema. Check each segment with the same rule at dispatch.
const segment = /(?!(?:\.{1,2}|\.[gG][iI][tT])(?:\/|$))[^\\:\x00-\x1f/]+/u.source;
const repositoryPath = (limit: number) => Schema.String.check(Schema.isBetweenLength(1, limit),
  Schema.isPattern(new RegExp('^' + segment + '(?:/' + segment + ')*$', 'u'), {
    message: 'Use a checkout-relative path with forward slashes and no empty, dot, parent or .git segments.',
  }));

export const relativePath = repositoryPath(maxDecisionPathLength);

const encoder = new TextEncoder();
export const codePath = repositoryPath(360).annotate({ description: 'Checkout-relative path of at most 360 UTF-8 bytes.' })
  .check(Schema.makeFilter(value => encoder.encode(value).length <= 360 || 'The repository-relative path exceeds 360 UTF-8 bytes.'));

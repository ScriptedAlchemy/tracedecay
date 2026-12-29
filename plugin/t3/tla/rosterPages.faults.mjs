const fault = (name, find, replace, breaks) => ({ name, file: '../src/readPages.ts', find, replace, breaks });
export default [
  fault('unchanged accepts a foreign base', 'revision !== input.knownRevision || ', '', 'unchangedNeedsExactBase'),
  fault('unchanged accepts a continuation', ' || next || page.threads.length', ' || page.threads.length', 'unchangedNeedsExactBase'),
  fault('unchanged drops new threads', ' || page.threads.length) break;', ') break;', 'unchangedNeedsExactBase'),
  fault('a continuation mixes revisions', 'input.cursor.revision !== revision', 'false', 'freshRetry'),
  fault('a later ready page hides earlier lag', 'if (state === \'updating\' || state === \'retrying\')', 'if (pages === 2 && state === \'updating\')', 'wholePass'),
  fault('authorization failure is treated as retryable', "case 'forbidden': return 'denied';", "case 'forbidden': return 'conflict';", 'wholePass'),
  fault('a retry carries the previous revision', 'attempts === 1 && knownRevision !== undefined', 'knownRevision !== undefined', 'freshRetry'),
  fault('a conflict abandons a permitted retry', 'attempts - progress >= maxAttempts', 'attempts >= 1', 'freshRetry'),
];

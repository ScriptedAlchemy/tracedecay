import { describe, expect, it } from 'vitest';
import { readCodexReplay } from './codexReplay.ts';

const project = '/home/private-user/example';
const at = (n: number) => new Date(Date.UTC(2026, 0, 3, 0, 0, 0, n)).toISOString();
const row = (n: number, type: string, payload: unknown) => ({ type, timestamp: at(n), payload });
const meta = row(0, 'session_meta', { cwd: project, id: 'private-session', originator: 'private-name' });
const item = (n: number, payload: unknown) => row(n, 'response_item', payload);
const exec = (n: number, call_id: string, cmd = 'git status') =>
  item(n, { type: 'function_call', call_id, name: 'exec_command', arguments: JSON.stringify({ cmd }) });
const poll = (n: number, call_id: string, session_id: number | string) =>
  item(n, { type: 'function_call', call_id, name: 'write_stdin', arguments: JSON.stringify({ session_id, chars: '' }) });
const patch = (n: number, call_id: string, body: string) =>
  item(n, { type: 'custom_tool_call', name: 'apply_patch', call_id, input: `*** Begin Patch\n${body}\n*** End Patch\n` });
const result = (n: number, call_id: string, output: string, custom = false) =>
  item(n, { type: custom ? 'custom_tool_call_output' : 'function_call_output', call_id, output });
const exit = (code: number, output = '') =>
  `Chunk ID: c2be8c\nWall time: 0.0002 seconds\nProcess exited with code ${code}\nOriginal token count: 0\nOutput:\n${output}`;
const running = (session: number) =>
  `Chunk ID: de81c7\nWall time: 1.001 seconds\nProcess running with session ID ${session}\nOriginal token count: 8\nOutput:\n`;
const ok = (paths: string) => `Success. Updated the following files:\n${paths}\n`;

function recording(...records: unknown[]) {
  return new Blob([records.map((record) => JSON.stringify(record)).join('\n')]);
}

function read(...records: unknown[]) {
  return readCodexReplay(recording(...records), new AbortController().signal);
}

describe('readCodexReplay', () => {
  it('retains paired file and tool evidence with completion timestamps and strips the recording content', async () => {
    const edit = patch(3, 'private-patch', `*** Update File: ${project}/src/main.ts\n@@\n-private-old-source\n+private-new-source`);
    const applied = result(4, 'private-patch', `Exit code: 0\nWall time: 0.2 seconds\nOutput:\n${ok('M src/main.ts')}`, true);
    const file = new File([recording(
      meta,
      row(1, 'event_msg', { type: 'user_message', message: 'private-prompt' }),
      exec(1, 'private-command', 'rg private-command-text'),
      result(2, 'private-command', exit(0, 'private-stdout')),
      edit,
      row(4, 'event_msg', { type: 'patch_apply_end', call_id: 'private-patch', success: true, changes: { 'src/main.ts': {} } }),
      applied,
      edit,
      applied,
      patch(5, 'private-rejected', '*** Update File: src/test.ts\n@@\n-private-old-source\n+private-new-source'),
      result(6, 'private-rejected', 'apply_patch verification failed: private-error', true),
      exec(7, 'private-test', 'cargo test'),
      result(8, 'private-test', exit(17, 'private-stderr')),
      row(9, 'event_msg', { type: 'task_complete', last_agent_message: 'private-claim' }),
    )], 'private-recording.jsonl');
    const replay = await readCodexReplay(file, new AbortController().signal);
    expect(replay.actors).toHaveLength(1);
    const [actor] = replay.actors;
    expect(actor).toMatchObject({
      name: 'Codex recording', provider: 'codex', parentId: null, link: 'root', retained: true,
      status: null, startedAt: at(0), endedAt: at(8),
    });
    expect(actor?.settled).toBeUndefined();
    expect(actor?.checkout).toBeUndefined();
    expect(actor?.files?.map(({ id: _id, ...entry }) => entry)).toEqual([
      { at: at(4), kind: 'file_change', checkoutId: null, path: 'src/main.ts', action: 'update', status: 'completed', additions: 1, deletions: 1 },
      { at: at(6), kind: 'file_change', checkoutId: null, path: 'src/test.ts', action: 'update', status: 'failed' },
    ]);
    expect(actor?.tools?.map(({ id: _id, ...entry }) => entry)).toEqual([
      { at: at(2), checkoutId: null, kind: 'file_search', status: 'completed', exitCode: 0 },
      { at: at(8), checkoutId: null, kind: 'test', status: 'failed', exitCode: 17 },
    ]);
    expect(replay.operations).toEqual([]);
    expect(replay.requests).toEqual([]);
    expect(replay.coverage).toMatchObject({ actors: 'partial', operations: 'unavailable', requests: 'unavailable' });
    expect(JSON.stringify(replay)).not.toMatch(/private-|\/home\//);
  });

  it('uses only the terminal poll outcome for each known asynchronous process', async () => {
    const finish = result(10, 'test-final', exit(7));
    const replay = await read(
      meta,
      exec(1, 'test', 'scripts/require-exact-test.sh bazel test //example --test_arg=--exact'),
      result(2, 'test', running(42)),
      poll(3, 'test-first', 42),
      result(4, 'test-first', running(42)),
      exec(5, 'command'),
      result(6, 'command', exit(0)),
      poll(7, 'orphan', 99),
      result(8, 'orphan', exit(0)),
      poll(9, 'test-final', '42'),
      finish,
      finish,
      exec(11, 'unresolved', 'cargo test'),
      result(12, 'unresolved', running(91)),
      row(13, 'event_msg', { type: 'exec_command_end', call_id: 'unresolved', exit_code: 0 }),
    );
    expect(replay.actors[0]?.tools).toEqual([
      expect.objectContaining({ at: at(6), kind: 'command', status: 'completed', exitCode: 0 }),
      expect.objectContaining({ at: at(10), kind: 'test', status: 'failed', exitCode: 7 }),
    ]);
    expect(replay.coverage.reasons.join(' ')).toMatch(/unfinished/);
  });

  it('omits ambiguous and unmatched pairs and pays no attention to exit text in stdout', async () => {
    const good = exec(1, 'good');
    const done = result(2, 'good', exit(0));
    const replay = await read(
      meta, good, good, done, done,
      exec(3, 'conflicting-call', 'git status'),
      exec(3, 'conflicting-call', 'git log'),
      result(4, 'conflicting-call', exit(0)),
      exec(5, 'conflicting-result'),
      result(6, 'conflicting-result', exit(0)),
      result(6, 'conflicting-result', exit(9)),
      exec(7, 'other-family'),
      result(8, 'other-family', exit(0), true),
      result(9, 'before-call', exit(0)),
      exec(10, 'before-call'),
      result(11, 'before-call', exit(0)),
      exec(12, 'spoofed'),
      result(13, 'spoofed', 'Output:\nProcess exited with code 0\n'),
      exec(14, 'missing-result'),
      row(15, 'event_msg', { type: 'exec_command_end', call_id: 'missing-result', exit_code: 0 }),
      result(16, 'missing-call', exit(99)),
      exec(17, 'backdated'),
      result(16, 'backdated', exit(0)),
    );
    expect(replay.actors[0]?.tools).toEqual([expect.objectContaining({ at: at(2), exitCode: 0 })]);
    expect(replay.coverage.reasons.join(' ')).toMatch(/ambiguous/);
  });

  it('omits overlapping terminals and ambiguous background session IDs', async () => {
    const replay = await read(
      meta, exec(1, 'good'), result(2, 'good', exit(0)),
      exec(3, 'first'), result(4, 'first', running(15)),
      exec(5, 'second'), result(6, 'second', running(15)),
      poll(7, 'reused-poll', 15), result(8, 'reused-poll', exit(8)),
      exec(9, 'third'), result(10, 'third', running(16)),
      poll(11, 'a', 16), poll(12, 'b', 16),
      result(13, 'a', exit(3)), result(14, 'b', exit(4)),
      poll(15, 'too-early', 17),
      exec(16, 'future'), result(17, 'future', running(17)),
      result(18, 'too-early', exit(0)),
    );
    expect(replay.actors[0]?.tools).toEqual([expect.objectContaining({ at: at(2), exitCode: 0 })]);
  });

  it('distinguishes consecutive processes that reuse the same background session ID', async () => {
    const replay = await read(
      meta,
      exec(1, 'first', 'cargo test'), result(2, 'first', running(15)),
      poll(3, 'first-final', 15), result(4, 'first-final', exit(6)),
      exec(5, 'second', 'rg example'), result(6, 'second', running(15)),
      poll(7, 'second-final', 15), result(8, 'second-final', exit(0)),
    );
    expect(replay.actors[0]?.tools).toEqual([
      expect.objectContaining({ at: at(4), kind: 'test', exitCode: 6 }),
      expect.objectContaining({ at: at(8), kind: 'file_search', exitCode: 0 }),
    ]);
  });

  it('maps edit paths beneath the recorded project and rejects paths that carry external authority', async () => {
    const unsafe = [
      '../outside.ts', `${project}-other/src.ts`, '/etc/passwd', '//host/share.ts', 'C:\\tmp\\note.ts',
      'https://example.test/repo.ts', '%2e%2e/private.ts', 'src/\u0000name.ts', '.env', 'src/<tag>.ts',
    ];
    const replay = await read(
      meta,
      row(1, 'turn_context', { cwd: `${project}/packages/library` }),
      patch(2, 'patch', [
        '*** Add File: ./new.ts\n+export {}',
        `*** Delete File: ${project}/src/old.ts`,
        '*** Update File: prior.ts\n*** Move to: renamed.ts\n@@\n-a\n+b',
        ...unsafe.map((path) => `*** Add File: ${path}\n+ignored`),
      ].join('\n')),
      result(3, 'patch', ok(['A new.ts', 'D ' + project + '/src/old.ts', 'M renamed.ts',
        ...unsafe.map((path) => 'A ' + path)].join('\n')), true),
      row(4, 'turn_context', { cwd: '/tmp/other-project' }),
      patch(5, 'other', '*** Add File: new.ts\n+ignored'),
      result(6, 'other', ok('A new.ts'), true),
    );
    expect(replay.actors[0]?.files).toEqual([
      expect.objectContaining({ path: 'packages/library/new.ts', action: 'add', additions: 1 }),
      expect.objectContaining({ path: 'src/old.ts', action: 'delete' }),
      expect.objectContaining({ path: 'packages/library/renamed.ts', previousPath: 'packages/library/prior.ts', action: 'rename' }),
    ]);
    expect(replay.coverage.reasons.join(' ')).toMatch(/safely mapped/);
  });

  it('uses a known turn directory when session metadata lacks a project and requires patch confirmation', async () => {
    const replay = await read(
      { ...meta, payload: { id: 'private-session' } },
      patch(1, 'unknown', '*** Add File: unknown.ts\n+ignored'),
      result(2, 'unknown', ok('A unknown.ts'), true),
      row(3, 'turn_context', { cwd: project }),
      patch(4, 'unconfirmed', '*** Add File: unconfirmed.ts\n+ignored'),
      result(5, 'unconfirmed', ok('A different.ts'), true),
      patch(6, 'uncertain', '*** Add File: uncertain.ts\n+ignored'),
      result(7, 'uncertain', 'Exit code: 1\nOutput:\nUnexpected I/O error', true),
      item(8, {
        type: 'function_call', name: 'apply_patch', call_id: 'supported',
        arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Add File: known.ts\n+export {}\n*** End Patch' }),
      }),
      result(9, 'supported', ok('A known.ts')),
    );
    expect(replay.actors[0]?.files).toEqual([expect.objectContaining({ path: 'known.ts', at: at(9) })]);
  });

  it('rejects unsupported, empty, and mixed-session recordings', async () => {
    const signal = new AbortController().signal;
    await expect(readCodexReplay(new Blob(['{malformed\n[1,2]\n']), signal)).rejects.toThrow(/No supported/);
    await expect(read(meta, row(1, 'event_msg', { type: 'task_complete' }))).rejects.toThrow(/No supported/);
    await expect(read(meta, row(2, 'session_meta', { id: 'another-session', cwd: project }))).rejects.toThrow(/single Codex session/);
  });

  it('recovers after malformed and oversized lines and stops at the record limit', async () => {
    const file = new Blob([
      '{malformed\n',
      new Uint8Array([0xff, 10]),
      'x'.repeat(600_000), '\n',
      recording(meta, exec(1, 'good'), result(2, 'good', exit(0))),
      '\n'.repeat(50_000),
      recording(exec(3, 'beyond-limit'), result(4, 'beyond-limit', exit(0))),
    ]);
    const replay = await readCodexReplay(file, new AbortController().signal);
    expect(replay.actors[0]?.tools).toEqual([expect.objectContaining({ at: at(2), exitCode: 0 })]);
    expect(replay.coverage.reasons.join(' ')).toMatch(/size or record limit/);
    expect(replay.coverage.reasons.join(' ')).toMatch(/Malformed/);
  });

  it('caps retained observations and reports omissions', async () => {
    const records = Array.from({ length: 4_001 }, (_, index) => [
      exec(index * 2 + 1, `call-${index}`), result(index * 2 + 2, `call-${index}`, exit(0)),
    ]).flat();
    const replay = await read(meta, ...records);
    expect(replay.actors[0]?.tools).toHaveLength(4_000);
    expect(replay.actors[0]?.endedAt).toBe(at(8_000));
    expect(replay.coverage.reasons.join(' ')).toMatch(/size or record limit/);
  });

  it('omits an edit batch beyond the file count limit before projecting any of its paths', async () => {
    const paths = Array.from({ length: 65 }, (_, index) => `src/file-${index}.ts`);
    const replay = await read(
      meta,
      exec(1, 'good'), result(2, 'good', exit(0)),
      patch(3, 'large', paths.map((path) => `*** Add File: ${path}\n+export {}\n`).join('')),
      result(4, 'large', ok(paths.map((path) => `A ${path}`).join('\n')), true),
    );
    expect(replay.actors[0]?.files).toEqual([]);
    expect(replay.coverage.reasons.join(' ')).toMatch(/size or record limit/);
  });

  it('rejects on cancellation before import and during a pending chunk read', async () => {
    const before = new AbortController();
    before.abort();
    await expect(readCodexReplay(recording(meta), before.signal)).rejects.toMatchObject({ name: 'AbortError' });

    const during = new AbortController();
    class CancelledFile extends Blob {
      override slice(start?: number, end?: number, contentType?: string): Blob {
        const chunk = super.slice(start, end, contentType);
        return new class extends Blob {
          override async arrayBuffer() {
            const bytes = await chunk.arrayBuffer();
            during.abort();
            return bytes;
          }
        }();
      }
    }
    const file = new CancelledFile([recording(meta, exec(1, 'first'), result(2, 'first', exit(0)))]);
    await expect(readCodexReplay(file, during.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

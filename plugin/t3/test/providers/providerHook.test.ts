import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { afterAll, beforeAll, describe, test } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const plugin = resolve(import.meta.dirname, '../../..');
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const capture = async (name: string, identity: string) => {
  const catalog = await json(join(plugin, '../tests/fixtures/packaged_host_events', name + '.json'));
  return catalog.events.find((e: { identity: string; support: string }) => e.identity === identity && e.support === 'native').request;
};

async function fixture() {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-host-')));

  const installed = await installStandalone(scratch, { withAddon: false });
  if (process.platform !== 'win32') {
    await chmod(installed.cli, 0o755);
    await symlink(installed.cli, join(scratch, 'tracedecay'));
    installed.env.PATH = scratch + delimiter + installed.env.PATH;
  }
  const history = join(scratch, 'observations.sqlite');
  const root = join(scratch, 'project with spaces');
  const other = join(scratch, 'foreign');
  for (const checkout of [root, other])
    execFileSync('git', ['init', '-q', '--template=', checkout], { env: installed.env });
  const invoke = (args: string[], input: unknown, status = 0) => runCli(installed, scratch, 'receipt',
    [root, '--history', history, ...args], { input: JSON.stringify(input), status });
  const conversation = (session: object, operation: string, fields = {}, status?: number) =>
    invoke(['--conversation'], { ...session, operation, ...fields }, status);
  const observe = (provider: string, event: unknown, status?: number) => invoke(['--hook', provider], event, status);
  const host = (args: string[], input: string | Buffer, env: NodeJS.ProcessEnv = {}) => {
    const windows = process.platform === 'win32';
    const child = spawnSync(windows ? process.execPath : 'tracedecay', windows ? [installed.cli, ...args] : args, {
      cwd: root, env: { ...installed.env, ...env }, input, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(child.error);
    return child;
  };

  return { scratch, installed, history, root, other, invoke, conversation, observe, host };
}

describe('standalone host launches and capture receipts survive fresh processes', () => {
  let shared: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => { shared = await fixture(); });
  afterAll(() => shared && rm(shared.scratch, { recursive: true, force: true }));
  test('Codex consent leaves approval to the host and delivery failures explain recovery', async () => {
    const { scratch, history, root, conversation, host } = shared;
    const event = { cwd: root, session_id: 'private-session', hook_event_name: 'UserPromptSubmit',
      turn_id: 'turn-1', prompt: 'private prompt for hook verification' };
    const session = { provider: 'codex', sessionId: event.session_id };
    const input = JSON.stringify(event);
    const deliver = (file: string | undefined) => host(['.', '--hook', 'codex'], input, { TRACEDECAY_HOOK_HISTORY: file });
    const failure = (file: string | undefined, state: string) => {
      const result = deliver(file);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /private-session|private prompt/);
      const denied = JSON.parse(result.stderr);
      assert.equal(denied.state, state);
      return denied.diagnostic;
    };
    assert.match(failure(undefined, 'denied').recovery, /TRACEDECAY_HOOK_HISTORY/);
    assert.match(failure(join(scratch, 'absent.db'), 'unavailable').recovery, /capture-grant/);
    const grant = host(['.', '--history', history, '--conversation'],
      JSON.stringify({ ...session, operation: 'capture-grant' }));
    assert.equal(grant.status, 0);
    assert.equal(JSON.parse(grant.stdout).cursor, 0);
    assert.match(grant.stderr, /unverified.*\/hooks/);
    assert.doesNotMatch(grant.stderr, /private-session|private prompt/);
    const received = deliver(history);
    assert.equal(received.status, 0, received.stderr);
    assert.equal(received.stdout, '');
    const status = host(['.', '--history', history, '--conversation'],
      JSON.stringify({ ...session, operation: 'capture-status' }));
    assert.equal(status.status, 0);
    assert.equal(JSON.parse(status.stdout).cursor, 1);
    assert.match(status.stderr, /unverified.*\/hooks/);
    assert.match(failure(history, 'stale').recovery, /capture-status/);
    conversation(session, 'capture-revoke');
    assert.match(failure(history, 'denied').recovery, /capture-status/);
    assert.deepEqual(conversation(session, 'capture-status'), { state: 'disabled', cursor: 1 });
    const ledger = join(scratch, 'admissions.v2.log');
    const bytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    await writeFile(ledger, bytes, { mode: 0o600 });
    assert.equal(failure(ledger, 'unavailable').format, 'unreadable-store');
    assert.deepEqual(await readFile(ledger), bytes);
  });

  test('capture-status says when no event has ever arrived', () => {
    const { history, root, host } = shared;
    for (const provider of ['codex', 'claude']) {
      const session = { provider, sessionId: 'silent-host' };
      const consent = (operation: string) => {
        const result = host(['.', '--history', history, '--conversation'], JSON.stringify({ ...session, operation }));
        assert.equal(result.status, 0, result.stderr);
        return result.stderr;
      };
      // A fresh grant has nothing to report yet. Status after a turn does.
      assert.match(consent('capture-grant'), /unverified/);
      assert.doesNotMatch(consent('capture-grant'), /No event/);
      assert.match(consent('capture-status'), /No event.*PATH.*TRACEDECAY_HOOK_HISTORY/);
      const event = { cwd: root, session_id: session.sessionId, hook_event_name: 'Stop', last_assistant_message: 'Done.' };
      assert.equal(host(['.', '--hook', provider], JSON.stringify(event), { TRACEDECAY_HOOK_HISTORY: history }).status, 0);
      assert.match(consent('capture-status'), /unverified/);
      assert.doesNotMatch(consent('capture-status'), /No event/);
      assert.equal(consent('capture-revoke'), '');
      assert.equal(consent('capture-status'), '');
    }
  });

  test('a hook left by the Rust application is refused without blocking the host', () => {
    const { installed, history, root, host } = shared;
    // Hosts read exit status 2 as a decision to block the prompt or the stop.
    for (const args of [['hook-codex-user-prompt-submit'], ['hook-stop'], ['hook-kimi-event', '--profile', 'x']]) {
      const result = host(args, '{}', { TRACEDECAY_HOOK_HISTORY: history });
      assert.equal(result.status, 1, args[0]);
      assert.equal(result.stdout, '');
      const { state, diagnostic } = JSON.parse(result.stderr);
      assert.equal(state, 'retired-command');
      assert.match(diagnostic.recovery, /Remove this hook/);
    }
    // A checkout may have such a name. Only a command that is refused anyway changes.
    execFileSync('git', ['init', '-q', '--template=', join(root, 'hook-demo')], { env: installed.env });
    const named = host(['hook-demo', '--history', history, '--conversation'],
      JSON.stringify({ provider: 'local', sessionId: 'named', operation: 'capture-status' }));
    assert.equal(named.status, 0, named.stderr);
    assert.deepEqual(JSON.parse(named.stdout), { state: 'disabled', cursor: 0 });
    assert.equal(named.stderr, '');
  });

  test('Pi lifecycle events record only gaps for the granted session', async () => {
    const { history, root, conversation, host } = shared;
    const session = { provider: 'pi', sessionId: 'pi-session' };
    const deliver = (event: object, session_id = session.sessionId) =>
      host(['.', '--hook', 'pi'], JSON.stringify({ ...event, session_id, cwd: root }),
        { TRACEDECAY_HOOK_HISTORY: history });
    const start = { ...await capture('pi', 'session_start'), id: 'start' };
    const end = { ...await capture('pi', 'stop'), id: 'end' };
    conversation(session, 'capture-grant');
    const blocked = deliver(start, 'another-session');
    assert.equal(blocked.status, 1);
    assert.match(JSON.parse(blocked.stderr).diagnostic.recovery, /capture-status/);
    for (const event of [start, end]) {
      const result = deliver(event);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
    assert.equal(conversation(session, 'capture-status').cursor, 2);
    const { gaps } = conversation(session, 'handoff');
    assert.deepEqual(gaps.map(({ runId, gap }: { runId: string; gap: string }) => [runId, gap]), [
      ['agent_end:id:end', 'source-unavailable'], ['session_start:id:start', 'source-unavailable'],
    ]);
  });

  test('the registered Codex prompt and stop hooks preserve both messages of one turn', async () => {
    const { history, root, conversation, host } = shared;
    const manifest = await json(join(plugin, '.codex-plugin/plugin.json'));
    const { hooks } = await json(join(plugin, manifest.hooks));
    const session = { provider: 'codex', sessionId: 'codex-turn' };
    const turn = { cwd: root, session_id: session.sessionId, turn_id: 'same-turn' };
    const grant = conversation(session, 'capture-grant');
    const messages = [
      ['UserPromptSubmit', 'prompt', 'cobalt question', 'user'],
      ['Stop', 'last_assistant_message', 'amber answer', 'assistant'],
    ] as const;
    for (const [name, field, text] of messages) {
      const [command, ...args] = hooks[name][0].hooks[0].command.split(' ');
      assert.equal(command, 'tracedecay');
      const event = { ...turn, hook_event_name: name, [field]: text };
      const result = host(args, JSON.stringify(event), { TRACEDECAY_HOOK_HISTORY: history });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
    assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + 2);
    for (const [, , query, role] of messages) {
      const { hits } = conversation(session, 'recall', { target: 'messages', query });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].sources[0].role, role);
    }
  });

  test('Codex Stop consumes one grant cursor and cites only the delivered assistant field', async () => {
    const { scratch, installed, history, root, other, conversation, observe } = shared;
    const event = {
      ...await capture('codex', 'stop'), cwd: root,
      last_assistant_message: '  Café 🪴\r\nCafe\u0301\rDone.\n',
    };
    const session = { provider: 'codex', sessionId: event.session_id };
    const grant = conversation(session, 'capture-grant');
    assert.deepEqual(runCli(installed, scratch, 'other', [other, '--history', history, '--hook', 'codex'],
      { input: JSON.stringify({ ...event, cwd: other }), status: 1 }), { state: 'denied' });
    assert.deepEqual(runCli(installed, scratch, 'internal', [root, '--history', join(root, 'history.db'), '--hook', 'codex'],
      { input: JSON.stringify(event), status: 1 }), { state: 'denied' });
    assert.equal(grant.cursor, 0);
    const saved = observe('codex', event);
    assert.equal(saved.runId, 'Stop:id:' + event.turn_id);
    assert.equal(saved.cursor, 1);
    assert.deepEqual(saved.sources, [{ id: 'last_assistant_message', role: 'assistant',
      runId: saved.runId, revision: saved.revision }]);
    assert.deepEqual(conversation(session, 'expand', { runId: saved.runId, revision: saved.revision, budget: 200 }).sources,
      [{ ref: saved.sources[0], text: event.last_assistant_message }]);
    assert.deepEqual(observe('codex', event, 1), { state: 'stale' });
    assert.deepEqual(observe('codex', { ...event, cwd: other }, 1), { state: 'denied' });
    assert.deepEqual(observe('codex', { ...event, session_id: 'foreign' }, 1), { state: 'denied' });
    assert.deepEqual(observe('codex', { ...event, hook_event_name: 'stop' }, 1), { state: 'invalid-input' });
    assert.deepEqual(observe('unknown', event, 1), { state: 'invalid-input' });
    assert.deepEqual(observe('codex', { ...event, turn_id: 'huge', last_assistant_message: 'a'.repeat(262144) }, 1),
      { state: 'invalid-input' });
    assert.equal(conversation(session, 'capture-status').cursor, 1);
    const gap = observe('codex', { ...event, turn_id: 'long', last_assistant_message: 'a'.repeat(24001) });
    assert.equal(gap.gap, 'source-truncated');
    assert.equal(gap.cursor, 2);
    assert.equal(observe('codex', { ...event, turn_id: 'deleted', last_assistant_message: '[redacted]' }).gap, 'source-withheld');
    const quoted = 'A reply may quote [redacted] or [omitted] and stay whole.';
    const kept = observe('codex', { ...event, turn_id: 'quoted', last_assistant_message: quoted });
    assert.equal(conversation(session, 'expand', { runId: kept.runId, revision: kept.revision, budget: 200 }).sources[0].text, quoted);
    conversation(session, 'capture-revoke');
    assert.deepEqual(observe('codex', { ...event, turn_id: 'later' }, 1), { state: 'denied' });
    assert.deepEqual(conversation(session, 'capture-status'), { state: 'disabled', cursor: 4 });
  });

  test('Codex retains repeated responses across a session resume without turn IDs', async () => {
    const { root, conversation, observe } = shared;
    const { turn_id, ...stop } = await capture('codex', 'stop');
    const event = { ...stop, cwd: root, session_id: 'resumed-session', last_assistant_message: 'The result is ready.' };
    const session = { provider: 'codex', sessionId: event.session_id };
    const grant = conversation(session, 'capture-grant');
    const initial = observe('codex', { ...event, turn_id });
    const resumed = observe('codex', event);
    const repeated = observe('codex', event);
    assert.equal(repeated.cursor, grant.cursor + 3);
    assert.deepEqual(observe('codex', { ...event, turn_id }, 1), { state: 'stale' });
    const { hits } = conversation(session, 'recall', { query: event.last_assistant_message, target: 'messages' });
    assert.deepEqual(new Set(hits.map(({ id }: { id: string }) => id)), new Set([initial.runId, resumed.runId, repeated.runId]));
  });

  test('a malformed delivery is refused alone and a split scalar becomes a withheld gap', async () => {
    const { scratch, installed, history, root, conversation, observe } = shared;
    const event = { ...await capture('claude', 'stop'), cwd: root, session_id: 'malformed-input' };
    const session = { provider: 'claude', sessionId: event.session_id };
    const grant = conversation(session, 'capture-grant');
    const marker = 'Synthetic split reply';
    // Raw bytes that end inside a scalar, and a frame that ends inside JSON.
    const frame = Buffer.from(JSON.stringify({ ...event, prompt_id: 'raw', last_assistant_message: marker + ' @@' }));
    const at = frame.indexOf('@@');
    const raw = Buffer.concat([frame.subarray(0, at), Buffer.from([0xf0, 0x9f, 0xaa]), frame.subarray(at + 2)]);
    for (const [input, state] of [[raw, 'invalid-input'], [frame.subarray(0, frame.length - 1), 'incomplete-input']] as const)
      assert.equal(runCli(installed, scratch, 'malformed', [root, '--history', history, '--hook', 'claude'],
        { input, status: 1 }).state, state);
    assert.deepEqual(conversation(session, 'capture-status'), grant, 'a refused delivery consumes no cursor');

    // A host that truncates in UTF-16 units leaves half of a surrogate pair.
    const split = { ...event, prompt_id: 'split', last_assistant_message: (marker + ' 🪴').slice(0, -1) };
    assert.match(JSON.stringify(split), /\\ud83e"/);
    const gap = observe('claude', split);
    assert.equal(gap.gap, 'source-withheld');
    assert.equal(gap.cursor, grant.cursor + 1);
    assert.equal((await readFile(history)).includes(marker), false, 'no fragment of the withheld text is retained');
    assert.doesNotMatch(JSON.stringify(conversation(session, 'export').archive), /Synthetic split/);
    assert.deepEqual(observe('claude', split, 1), { state: 'stale' }, 'its receipt stays bound to the gap');

    const text = marker + ' complete 🪴 é\n';
    const saved = observe('claude', { ...event, prompt_id: 'after', last_assistant_message: text });
    assert.equal(saved.cursor, grant.cursor + 2, 'later deliveries are not blocked');
    assert.deepEqual(conversation(session, 'expand', { runId: saved.runId, revision: saved.revision, budget: 200 })
      .sources, [{ ref: saved.sources[0], text }]);
    assert.deepEqual(conversation(session, 'handoff').gaps.map(({ runId }: { runId: string }) => runId), [gap.runId]);
  });

  test('hook cwd must resolve to the granted checkout root', async () => {
    const { scratch, root, other, conversation, observe } = shared;
    const event = { ...await capture('codex', 'stop'), session_id: 'checkout-scope' };
    const session = { provider: 'codex', sessionId: event.session_id };
    const grant = conversation(session, 'capture-grant');
    const child = join(root, 'subdirectory');
    const file = join(root, 'document.txt');
    const alias = join(scratch, 'current-project');
    await mkdir(child);
    await writeFile(file, 'synthetic fixture');
    for (const cwd of [other, child, file, join(scratch, 'missing')])
      assert.deepEqual(observe('codex', { ...event, cwd }, 1), { state: 'denied' });
    assert.deepEqual(observe('codex', { ...event, cwd: 'relative' }, 1), { state: 'invalid-input' });
    assert.deepEqual(conversation(session, 'capture-status'), grant);

    const windows = process.platform === 'win32';
    await symlink(windows ? root : child, alias, windows ? 'junction' : 'dir');
    // Node encodes a lone surrogate as U+FFFD on UTF-8 filesystems.
    const replacement = join(scratch, 'checkout-\ufffd');
    await symlink(root, replacement, windows ? 'junction' : 'dir');
    for (const invalid of ['\ud800', '\udfff'])
      assert.deepEqual(observe('codex', { ...event, cwd: join(scratch, 'checkout-' + invalid) }, 1),
        { state: 'invalid-input' });
    assert.deepEqual(conversation(session, 'capture-status'), grant);
    const cwd = windows ? alias : alias + sep + '..';
    const saved = observe('codex', { ...event, cwd });
    assert.equal(saved.cursor, grant.cursor + 1);
    assert.deepEqual(observe('codex', { ...event, cwd: root }, 1), { state: 'stale' });
    assert.deepEqual(conversation(session, 'capture-status'), { ...grant, cursor: saved.cursor });
  });

  test('host command respects consent without emitting context or exposing a receipt', async () => {
    const { history, root, conversation, observe, host } = shared;
    const event = { ...await capture('claude', 'stop'), cwd: root };
    const session = { provider: 'claude', sessionId: event.session_id };
    const manifest = await json(join(plugin, '.claude-plugin/plugin.json'));
    const command = (await json(join(plugin, manifest.hooks))).hooks.Stop[0].hooks[0].command.split(' ');
    assert.equal(command.shift(), 'tracedecay');
    const input = JSON.stringify(event);
    const disabled = host(command, input);
    assert.equal(disabled.status, 1);
    assert.equal(disabled.stdout, '');
    assert.deepEqual(JSON.parse(disabled.stderr), { state: 'denied' });
    conversation(session, 'capture-grant');
    const received = host(command, input, { TRACEDECAY_HOOK_HISTORY: history });
    assert.equal(received.status, 0, received.stderr);
    assert.equal(received.stdout, '');
    const result = conversation(session, 'recall', { target: 'messages', query: 'capture.txt' });
    assert.equal(result.hits[0].sources[0].runId, 'Stop:id:' + event.prompt_id);
    assert.equal(result.hits[0].sources[0].role, 'assistant');
    const edit = await capture('claude', 'tool_completed');
    const gap = observe('claude', { ...edit, cwd: root });
    assert.equal(gap.gap, 'source-unavailable');
    assert.equal(gap.runId, 'PostToolUse:id:' + edit.tool_use_id);
    const page = conversation(session, 'recall', { target: 'messages', query: 'authentic hook capture' });
    assert.deepEqual(page.hits, []);
    assert.equal(page.gaps[0].runId, gap.runId);
  });

  test('only the native Kiro prompt becomes a user source', async () => {
    const { history, root, conversation, observe, host } = shared;
    const event = await capture('kiro', 'prompt_boundary');
    const session = { provider: 'kiro', sessionId: event.session_id };
    conversation(session, 'capture-grant');
    const args = (await json(join(plugin, 'hooks/hooks-kiro.json'))).hooks.userPromptSubmit[0].command.split(' ');
    assert.equal(args.shift(), 'tracedecay');
    const native = host(args, JSON.stringify({ ...event, cwd: root }), { TRACEDECAY_HOOK_HISTORY: history });
    assert.equal(native.status, 0, native.stderr);
    assert.deepEqual(JSON.parse(native.stdout), {});
    const first = conversation(session, 'capture-status');
    const resumed = observe('kiro', { ...event, cwd: root });
    assert.equal(resumed.cursor, first.cursor + 1);
    const { hits } = conversation(session, 'recall', { query: event.prompt, target: 'messages' });
    assert.equal(hits.length, 2);
    assert.equal(new Set(hits.map(({ id }: { id: string }) => id)).size, 2);
    for (const { sources: [source], revision } of hits) {
      assert.equal(source.role, 'user');
      assert.equal(source.id, 'prompt');
      assert.equal(conversation(session, 'expand', { runId: source.runId, revision, budget: 200 })
        .sources[0].text, event.prompt);
    }
  });

  test('metadata-only boundaries persist gaps and never import transcripts or tool content', async () => {
    const { root, other, conversation, observe } = shared;
    const cursor = { ...await capture('cursor', 'saved_edit'), workspace_roots: [root] };
    const boundary = await capture('opencode/baseline', 'stop');
    const tool = await capture('opencode/baseline', 'post_tool_use');
    for (const [provider, event, sessionId] of [
      ['cursor', cursor, cursor.conversation_id],
      ['pi', { ...await capture('pi', 'stop'), cwd: root }],
      ['droid', { ...await capture('droid', 'stop'), cwd: root }],
      ['kimi_code', { ...await capture('kimi-code', 'stop'), cwd: root }],
      ['opencode', { directory: root, event: boundary }, boundary.data.sessionID],
    ]) {
      const session = { provider, sessionId: sessionId ?? event.session_id };
      conversation(session, 'capture-grant');
      const gap = observe(provider, event);
      assert.equal(gap.state, 'evidence-gap', provider);
      assert.equal(gap.gap, 'source-unavailable');
      const page = conversation(session, 'handoff');
      assert.equal(page.gaps[0].runId, gap.runId);
      assert.deepEqual(page.offers, []);
    }
    assert.equal(observe('opencode', { directory: root, event: tool }).gap, 'source-unavailable');
    assert.deepEqual(observe('cursor', { ...cursor, workspace_roots: [root, other] }, 1), { state: 'invalid-input' });
    assert.deepEqual(observe('opencode', { directory: root, event: { ...boundary, location: { directory: other } } }, 1),
      { state: 'invalid-input' });
    assert.deepEqual(observe('opencode', { directory: other, event: boundary }, 1), { state: 'denied' });
  });

  test('redaction remains authoritative on replay after a new grant', async () => {
    const { root, conversation, observe } = shared;
    const event = { ...await capture('claude', 'stop'), cwd: root };
    const session = { provider: 'claude', sessionId: event.session_id };
    const { hits } = conversation(session, 'recall', { query: event.last_assistant_message, target: 'messages' });
    const { runId, revision } = hits[0].sources[0];
    conversation(session, 'redact', { runId, revision });
    const consent = conversation(session, 'capture-grant');
    assert.deepEqual(observe('claude', event, 1), { state: 'stale' });
    assert.equal(conversation(session, 'capture-status').cursor, consent.cursor);
    assert.deepEqual(conversation(session, 'recall', { query: event.last_assistant_message, target: 'messages' }).hits, []);
  });

  test('native hook manifests submit only the event for their provider', async () => {
    const { history, root, conversation, host } = shared;
    const codex = await json(join(plugin, '.codex-plugin/plugin.json'));
    const cursor = await json(join(plugin, '.cursor-plugin/plugin.json'));
    const commands = [
      ['codex', (await json(join(plugin, codex.hooks))).hooks.SessionStart[0].hooks[0], await capture('codex', 'session_start')],
      ['cursor', (await json(join(plugin, cursor.hooks))).hooks.sessionStart[0], await capture('cursor', 'session_start')],
      ['kimi_code', (await json(join(plugin, '.kimi-plugin/plugin.json'))).hooks.find((e: { event: string }) => e.event === 'PostToolUse'),
        await capture('kimi-code', 'post_tool_use_edit')],
      ['droid', (await json(join(plugin, 'hooks/hooks-droid.json'))).hooks.SessionStart[0].hooks[0],
        await capture('droid', 'session_start')],
    ];
    for (const [provider, hook, event] of commands) {
      const session = { provider, sessionId: event.session_id ?? event.conversation_id };
      const before = conversation(session, 'capture-grant');
      const [command, ...args] = hook.command.split(' ');
      assert.equal(command, 'tracedecay');
      const payload = { ...event, ...(event.cwd ? { cwd: root } : { workspace_roots: [root] }) };
      const reply = host(args, JSON.stringify(payload), { TRACEDECAY_HOOK_HISTORY: history });
      assert.equal(reply.status, 0, reply.stderr);
      assert.equal(conversation(session, 'capture-status').cursor, before.cursor + 1);
      assert.equal(conversation(session, 'handoff').gaps[0].runId.split(':')[0], event.hook_event_name);
    }
  });

  test('MCP and LSP manifests negotiate with the standalone CLI in their working checkout', async () => {
    const { root, host } = shared;
    const request = { jsonrpc: '2.0', id: 1, method: 'initialize' };
    const servers = await Promise.all(['.mcp.json', 'mcp.json', 'mcp-cursor.json'].map(async path =>
      Object.values<{ command: string; args: string[]; env: object }>((await json(join(plugin, path))).mcpServers)[0]));
    const { command: [command, ...args], environment: env } =
      (await json(join(plugin, 'opencode/opencode.registration.json'))).mcp.servers.tracedecay;
    for (const server of [...servers, { command, args, env }]) {
      assert.ok(server);
      // These start the server for a model, which pays for every hash it reads.
      assert.deepEqual(server.env, { TRACEDECAY_MCP_ANSWERS: 'text' });
      assert.equal(server.command, 'tracedecay');
      const reply = host(server.args, JSON.stringify({ ...request, params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
      } }) + '\n');
      assert.equal(reply.status, 0, reply.stderr);
      assert.equal(JSON.parse(reply.stdout).result.serverInfo.name, 'TraceDecay');
    }
    const server = (await json(join(plugin, '.lsp.json'))).tracedecay;
    const frame = (message: unknown) => {
      const body = JSON.stringify(message);
      return 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    };
    const reply = host(server.args, frame({ ...request, params: { rootUri: pathToFileURL(root).href, capabilities: {} } })
      + frame({ jsonrpc: '2.0', method: 'shutdown', id: 2 }) + frame({ jsonrpc: '2.0', method: 'exit' }));
    assert.equal(reply.status, 0, reply.stderr);
    const first = JSON.parse(reply.stdout.split('\r\n\r\n')[1]!.split('Content-Length:')[0]!);
    assert.equal(first.result.capabilities.positionEncoding, 'utf-16');
    assert.equal(first.result.capabilities.definitionProvider, true);
  });
});

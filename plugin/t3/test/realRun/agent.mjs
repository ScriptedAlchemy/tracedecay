// The agent of the real run. T3 starts it as a child process, like any other ACP agent. It calls no model.
//   node agent.mjs <directory>
// A message that names one of `edits` makes that edit in the thread's checkout and reports it. One that says
// "ask, then" first asks T3 whether it may. A message with "hold" then keeps its turn running until T3 cancels it. Any other
// message gets a short reply.
// Each session leaves the T3 tool endpoint it was given in <directory>/session.json, where tools.mjs finds it.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [directory] = process.argv.slice(2);
const edits = {
  'add the audit caller': ['app/index.ts', text => text + 'export function audit() { return read(); }\n'],
  'explain the audit caller': ['app/index.ts', text => text + '// The yearly audit calls this.\n'],
  'explain the reader': ['src/library.ts', text => text + '// Readers never write.\n'],
  'explain the consumer': ['src/consumer.ts', text => text + '// The only caller of the reader.\n'],
};
const models = { currentModelId: 'scripted', availableModels: [{ modelId: 'scripted', name: 'Scripted' }] };
const sessions = new Map();
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
/** Requests of ours that T3 has not answered yet. */
const asked = new Map();
const ask = (method, params) => new Promise(resolve => {
  const id = randomUUID();
  asked.set(id, resolve);
  send({ id, method, params });
});
const update = (sessionId, change) => send({ method: 'session/update', params: { sessionId, update: change } });

function open(sessionId, { cwd, mcpServers }) {
  sessions.set(sessionId, { cwd, stop() {} });
  const env = Object.fromEntries((mcpServers?.find(server => server.name === 't3-code')?.env ?? [])
    .map(({ name, value }) => [name, value]));
  if (env.T3_ACP_MCP_ENDPOINT) {
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
      endpoint: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION }), { mode: 0o600 });
  }
}

/** A real edit of the thread's checkout, reported the way an agent reports one. */
async function edit(sessionId, file, change, first) {
  const path = join(sessions.get(sessionId).cwd, file);
  const oldText = readFileSync(path, 'utf8');
  const newText = change(oldText);
  const toolCallId = randomUUID();
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Edit ' + file, kind: 'edit', status: 'pending', locations: [{ path }] });
  if (first) {
    const { outcome } = await ask('session/request_permission', { sessionId,
      toolCall: { toolCallId, title: 'Edit ' + file, kind: 'edit', status: 'pending', locations: [{ path }] },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
    if (outcome?.optionId !== 'yes') return update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
  }
  writeFileSync(path, newText);
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'diff', path, oldText, newText }] });
}

async function prompt({ sessionId, prompt: blocks }) {
  const text = blocks.map(block => block.text ?? '').join(' ').toLowerCase();
  const stopped = new Promise(resolve => { sessions.get(sessionId).stop = () => resolve('cancelled'); });
  for (const [request, change] of Object.entries(edits)) if (text.includes(request)) await edit(sessionId, ...change, text.includes('ask, then'));
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Scripted reply.' } });
  return text.includes('hold') ? stopped : 'end_turn';
}

const methods = {
  initialize: () => ({ protocolVersion: 1, authMethods: [], agentInfo: { name: 'real-run-agent', version: '1' },
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } } }),
  'session/new': params => { const sessionId = randomUUID(); open(sessionId, params); return { sessionId, models }; },
  'session/load': params => { open(params.sessionId, params); return { models }; },
  'session/prompt': async params => ({ stopReason: await prompt(params) }),
  'session/close': ({ sessionId }) => { sessions.get(sessionId)?.stop(); return {}; },
  'session/set_model': () => ({}), 'session/set_mode': () => ({}), authenticate: () => ({}),
};

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined && asked.has(id)) {
    asked.get(id)(result ?? {});
    asked.delete(id);
    return;
  }
  if (method === 'session/cancel') return sessions.get(params.sessionId)?.stop();
  if (id === undefined || method === undefined) return;
  if (!methods[method]) return send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
  send({ id, result: await methods[method](params) });
});

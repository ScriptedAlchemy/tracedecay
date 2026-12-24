// A free ACP agent for the test profiles. It calls no model.
//   A message with "hold" keeps its turn running until T3 cancels it.
//   A message with "approve" asks for a command approval, waits for it and
//   replies with the option it received.
//   A message with "moor <name>" first adds that berth to quay/berths.ts in the
//   thread's own checkout. Combined with "approve", the answer to its approval
//   also goes to answers.jsonl in <directory>, with the checkout that asked.
//   Any other message gets a short reply.
// Each session leaves the T3 tool endpoint it was given in <directory>, so
// tool.mjs can make the calls a real agent would make during its turn.
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [directory] = process.argv.slice(2);
const models = { currentModelId: 'scripted', availableModels: [{ modelId: 'scripted', name: 'Scripted' }] };
const stops = new Map();
const replies = new Map();
const checkouts = new Map();
let requests = 0;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (sessionId, change) => send({ method: 'session/update', params: { sessionId, update: change } });

function open(sessionId, params) {
  checkouts.set(sessionId, params.cwd);
  const env = Object.fromEntries((params.mcpServers?.find(server => server.name === 't3-code')?.env ?? [])
    .map(({ name, value }) => [name, value]));
  if (env.T3_ACP_MCP_ENDPOINT) {
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
      endpoint: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION }), { mode: 0o600 });
  }
}

/** A real edit of the thread's checkout, reported the way an agent reports one. */
function moor(sessionId, berth) {
  const path = join(checkouts.get(sessionId), 'quay/berths.ts');
  const oldText = readFileSync(path, 'utf8');
  const newText = `${oldText}export const berth = "${berth}";\n`;
  const toolCallId = randomUUID();
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Edit quay/berths.ts', kind: 'edit', status: 'pending',
    locations: [{ path }] });
  writeFileSync(path, newText);
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
    content: [{ type: 'diff', path, oldText, newText }] });
}

async function prompt({ sessionId, prompt: blocks }) {
  const text = blocks.map(block => block.text ?? '').join(' ');
  const stopped = new Promise(resolve => stops.set(sessionId, () => resolve('cancelled')));
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Scripted reply.' } });
  if (text.includes('hold')) return stopped;
  const berth = /\bmoor ([\w-]+)/i.exec(text)?.[1];
  if (berth) moor(sessionId, berth);
  if (text.includes('approve')) {
    const id = 'approval-' + ++requests;
    const toolCall = { toolCallId: randomUUID(), title: 'Check the library changes', kind: 'execute', status: 'pending',
      rawInput: { command: 'node --test' } };
    update(sessionId, { sessionUpdate: 'tool_call', ...toolCall });
    const answered = new Promise(resolve => replies.set(id, resolve));
    // The option to pick is neither first nor last, so only a choice by kind finds it.
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
      { optionId: 'library-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'library-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'library-reject', name: 'Reject', kind: 'reject_once' },
    ] } });
    const answer = await Promise.race([answered, stopped]);
    if (answer === 'cancelled') return answer;
    const { outcome } = answer;
    if (berth) appendFileSync(join(directory, 'answers.jsonl'),
      JSON.stringify({ berth, checkout: realpathSync(checkouts.get(sessionId)), outcome }) + '\n', { mode: 0o600 });
    update(sessionId, { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `\n\nReceived ${outcome.optionId ?? outcome.outcome}.` } });
  }
  return 'end_turn';
}

const methods = {
  initialize: () => ({ protocolVersion: 1, authMethods: [], agentInfo: { name: 'two-machine-agent', version: '1' },
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } } }),
  'session/new': params => { const sessionId = randomUUID(); open(sessionId, params); return { sessionId, models }; },
  'session/load': params => { open(params.sessionId, params); return { models }; },
  'session/prompt': async params => ({ stopReason: await prompt(params) }),
  'session/close': ({ sessionId }) => { stops.get(sessionId)?.(); return {}; },
  'session/set_model': () => ({}), 'session/set_mode': () => ({}), authenticate: () => ({}),
};

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) return replies.get(id)?.(result ?? { outcome: { outcome: 'failed' } });
  if (method === 'session/cancel') return stops.get(params.sessionId)?.();
  if (id === undefined) return;
  if (!methods[method]) return send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
  send({ id, result: await methods[method](params) });
});

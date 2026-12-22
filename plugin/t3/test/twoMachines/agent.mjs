// A free ACP agent for the test profiles. It calls no model.
//   A message with "hold" keeps its turn running until T3 cancels it.
//   A message with "approve" asks for a command approval and waits for it.
//   Any other message gets a short reply.
// Each session leaves the T3 tool endpoint it was given in <directory>, so
// tool.mjs can make the calls a real agent would make during its turn.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [directory] = process.argv.slice(2);
const models = { currentModelId: 'scripted', availableModels: [{ modelId: 'scripted', name: 'Scripted' }] };
const stops = new Map();
const replies = new Map();
let requests = 0;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (sessionId, change) => send({ method: 'session/update', params: { sessionId, update: change } });

function open(params) {
  const env = Object.fromEntries((params.mcpServers?.find(server => server.name === 't3-code')?.env ?? [])
    .map(({ name, value }) => [name, value]));
  if (env.T3_ACP_MCP_ENDPOINT) {
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
      endpoint: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION }), { mode: 0o600 });
  }
}

async function prompt({ sessionId, prompt: blocks }) {
  const text = blocks.map(block => block.text ?? '').join(' ');
  const stopped = new Promise(resolve => stops.set(sessionId, () => resolve('cancelled')));
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Scripted reply.' } });
  if (text.includes('hold')) return stopped;
  if (text.includes('approve')) {
    const id = 'approval-' + ++requests;
    const toolCall = { toolCallId: randomUUID(), title: 'Check the library changes', kind: 'execute', status: 'pending',
      rawInput: { command: 'node --test' } };
    update(sessionId, { sessionUpdate: 'tool_call', ...toolCall });
    const answered = new Promise(resolve => replies.set(id, resolve));
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ] } });
    await Promise.race([answered, stopped]);
  }
  return 'end_turn';
}

const methods = {
  initialize: () => ({ protocolVersion: 1, authMethods: [], agentInfo: { name: 'two-machine-agent', version: '1' },
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } } }),
  'session/new': params => { open(params); return { sessionId: randomUUID(), models }; },
  'session/load': params => { open(params); return { models }; },
  'session/prompt': async params => ({ stopReason: await prompt(params) }),
  'session/close': ({ sessionId }) => { stops.get(sessionId)?.(); return {}; },
  'session/set_model': () => ({}), 'session/set_mode': () => ({}), authenticate: () => ({}),
};

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === undefined) return replies.get(id)?.();
  if (method === 'session/cancel') return stops.get(params.sessionId)?.();
  if (id === undefined) return;
  if (!methods[method]) return send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
  send({ id, result: await methods[method](params) });
});

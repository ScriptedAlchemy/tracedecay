// Calls one TraceDecay tool as the scripted agent, during its running turn.
//   node tool.mjs <session file> <tool id> <arguments as JSON>
// Prints {"value": ...} or {"refused": "..."}.
import { readFile } from 'node:fs/promises';

const [file, localId, args] = process.argv.slice(2);
const { endpoint, authorization } = JSON.parse(await readFile(file, 'utf8'));
const version = '2025-06-18';
const headers = { authorization, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
let id = 0;
async function rpc(method, params) {
  const request = { jsonrpc: '2.0', method, params, ...(method.startsWith('notifications/') ? {} : { id: ++id }) };
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(request) });
  headers['mcp-session-id'] ??= response.headers.get('mcp-session-id') ?? undefined;
  if (headers['mcp-session-id'] === undefined) delete headers['mcp-session-id'];
  const text = await response.text();
  if (request.id === undefined) return;
  const answers = text.startsWith('{') ? [text] : text.split('\n').filter(row => row.startsWith('data:')).map(row => row.slice(5));
  const answer = answers.map(row => JSON.parse(row)).find(row => row.id === request.id);
  if (!answer) throw new Error(`${method}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return answer;
}
await rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'two-machine-agent', version: '1' } });
headers['mcp-protocol-version'] = version;
await rpc('notifications/initialized', {});
const names = [];
for (let cursor; ;) {
  const { result, error } = await rpc('tools/list', cursor ? { cursor } : {});
  if (error) throw new Error(error.message);
  names.push(...result.tools.map(tool => tool.name));
  if (!(cursor = result.nextCursor)) break;
}
const suffix = localId.replaceAll('-', '_');
const name = names.find(entry => entry.includes('tracedecay') && entry.replaceAll('-', '_').endsWith(suffix))
  ?? names.find(entry => entry.startsWith('t3_plugin_') && entry.replaceAll('-', '_').endsWith('_' + suffix));
if (!name) throw new Error(`No tool for ${localId} among ${names.join(', ')}`);
const { result, error } = await rpc('tools/call', { name, arguments: JSON.parse(args) });
console.log(JSON.stringify(error || result.isError
  ? { refused: error?.message ?? result.content?.map(row => row.text).join(' ') }
  : { value: result.structuredContent?.value ?? result.structuredContent }));

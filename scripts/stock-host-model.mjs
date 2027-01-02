// The scripted model of scripts/test-stock-hosts.sh, served as the Anthropic
// Messages API on a loopback port. It asks the host to call TraceDecay once.
// Then it answers with the TraceDecay tools it was offered and the result it
// received, so the host prints both. Nothing else in the path is scripted.
//   node stock-host-model.mjs <file that receives the port>
import { once } from 'node:events';
import { renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const query = { operation: 'callers', symbol: { name: 'add', filePath: 'lib.rs' } };

// OpenCode keeps MCP tools out of its tool list. Code that its `execute` tool runs finds them with `search`.
const script = `const { items } = await search({ query: 'tracedecay' });
const offered = items.map(item => 'offered ' + item.path).sort();
return [...offered, await tools.tracedecay.tracedecay_project_code(${JSON.stringify(query)})].join('\\n');`;

function reply({ tools = [], messages }) {
  const names = tools.map(tool => tool.name).sort();
  const offered = names.filter(name => name.includes('tracedecay'));
  const projectCode = offered.find(name => name.endsWith('tracedecay_project_code'));
  const result = messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .find(block => block.type === 'tool_result');
  if (!result && projectCode) return { type: 'tool_use', id: 'toolu_callers', name: projectCode, input: query };
  if (!result && names.includes('execute')) return { type: 'tool_use', id: 'toolu_callers', name: 'execute', input: { code: script } };
  const answer = [result?.content ?? 'no result'].flat().map(block => block.text ?? block).join('\n');
  return { type: 'text', text: [...offered.map(name => `offered ${name}`), answer].join('\n') };
}

function stream(block) {
  const text = block.type === 'text';
  const events = [
    { type: 'message_start', message: { id: 'msg_reply', type: 'message', role: 'assistant', model: 'reply', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: text ? { type: 'text', text: '' } : { ...block, input: {} } },
    { type: 'content_block_delta', index: 0, delta: text
      ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: text ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(request.url)) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(stream(reply(JSON.parse(Buffer.concat(chunks)))));
}).listen(0, '127.0.0.1');
await once(server, 'listening');
// The reader waits for the file, so it must never find it empty.
writeFileSync(`${process.argv[2]}.new`, String(server.address().port));
renameSync(`${process.argv[2]}.new`, process.argv[2]);

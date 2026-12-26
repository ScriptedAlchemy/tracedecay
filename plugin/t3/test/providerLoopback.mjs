import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function claudeStream(request, send, answer, partial) {
  const usage = { input_tokens: 31, cache_creation_input_tokens: 6, cache_read_input_tokens: 13, output_tokens: 1 };
  send('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant',
    content: [], model: request.model, stop_reason: null, stop_sequence: null, usage } });
  send('content_block_start', { index: 0, content_block: {
    type: 'tool_use', id: 'toolu_fixture', name: 'StructuredOutput', input: {},
  } });
  send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(answer) } });
  if (partial) return;
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { ...usage, output_tokens: 12 } });
  send('message_stop', {});
}

function codexStream(request, send, answer) {
  const response = { id: 'resp_fixture', object: 'response', model: request.model, status: 'in_progress', output: [] };
  const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(answer), annotations: [] }] };
  send('response.created', { response });
  send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { ...response, status: 'completed', output: [item], usage: {
    input_tokens: 50, input_tokens_details: { cached_tokens: 13 }, output_tokens: 12,
    output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 62,
  } } });
}

export async function loopback(t, driver, binaryPath) {
  const homePath = await mkdtemp(join(tmpdir(), 'provider-loopback-'));
  t.onTestFinished(() => rm(homePath, { recursive: true, force: true }));
  const claude = driver === 'claude';
  const calls = [];
  const stopped = Promise.withResolvers();
  const endpoint = { mode: 'complete', calls, entered: stopped.promise };
  const server = createServer(async (req, res) => {
    const bytes = Buffer.concat(await Array.fromAsync(req));
    if (req.method !== 'POST' || req.url.split('?')[0] !== (claude ? '/v1/messages' : '/v1/responses')) {
      res.writeHead(404).end('{}');
      return;
    }
    const body = JSON.parse(bytes);
    calls.push(body);
    if (endpoint.mode === 'drop') return res.destroy();
    if (endpoint.mode === 'stop') {
      stopped.resolve();
      return;
    }
    const prompt = (body.messages ?? body.input).flatMap(entry => entry.content ?? [])
      .map(block => typeof block === 'string' ? block : block.text).find(text => text?.includes('Which color'));
    const keys = prompt ? JSON.parse(prompt.split('\n').find(line => line.startsWith('[{"key":'))).map(row => row.key) : [];
    const answer = prompt
      ? { statements: [{ text: 'The team chose blue.', sourceKeys: keys }] }
      : { recommendation: 'revise', explanation: 'Name the storage owner.' };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fixture' });
    const send = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    if (claude) claudeStream(body, send, answer, endpoint.mode === 'partial');
    else codexStream(body, send, answer);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const environment = {
    HOME: homePath, PATH: '/usr/bin:/bin', TMPDIR: tmpdir(), NO_PROXY: '127.0.0.1',
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1',
    ...(claude ? {
      CLAUDE_CONFIG_DIR: homePath, ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'loopback-placeholder',
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', API_TIMEOUT_MS: '4000',
    } : { CODEX_HOME: homePath }),
  };
  if (!claude) await writeFile(join(homePath, 'config.toml'), `model_provider = "loopback"
[model_providers.loopback]
name = "loopback"
base_url = "${url}/v1"
wire_api = "responses"
[analytics]
enabled = false
`);
  return { endpoint, config: { driver, binaryPath, homePath, environment,
    instanceId: driver + '-loopback', model: claude ? 'claude-sonnet-4-6' : 'gpt-5.4' } };
}

import { readFile } from 'node:fs/promises';

const version = '2025-06-18';

/**
 * The tools that T3 gave the scripted agent's latest session, called over MCP as that agent.
 * @param {string} session The file that agent.mjs writes.
 */
export async function agentTools(session) {
  const { endpoint, authorization } = JSON.parse(await readFile(session, 'utf8'));
  /** @type {Record<string, string>} */
  const headers = { authorization, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  let id = 0;
  /** @param {string} method @param {object} params */
  async function rpc(method, params) {
    const request = { jsonrpc: '2.0', method, params, ...(method.startsWith('notifications/') ? {} : { id: ++id }) };
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(request) });
    const own = response.headers.get('mcp-session-id');
    if (own) headers['mcp-session-id'] = own;
    const text = await response.text();
    if (request.id === undefined) return;
    const answers = text.startsWith('{') ? [text] : text.split('\n').filter(row => row.startsWith('data:')).map(row => row.slice(5));
    const answer = answers.map(row => JSON.parse(row)).find(row => row.id === request.id);
    if (!answer) throw new Error(`${method}: HTTP ${response.status} ${text.slice(0, 300)}`);
    if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
    return answer.result;
  }
  await rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'real-run-agent', version: '1' } });
  headers['mcp-protocol-version'] = version;
  await rpc('notifications/initialized', {});

  /** The full name of one TraceDecay tool, or undefined while T3 does not offer it. @param {string} localId */
  async function find(localId) {
    const suffix = '_' + localId.replaceAll('-', '_');
    for (let cursor; ;) {
      const { tools, nextCursor } = await rpc('tools/list', cursor ? { cursor } : {});
      const tool = tools.find((/** @type {{ name: string }} */ { name }) => name.includes('tracedecay') && name.replaceAll('-', '_').endsWith(suffix));
      if (tool) return tool.name;
      if (!(cursor = nextCursor)) return;
    }
  }
  return {
    find,
    /** One of T3's own tools. @param {string} name @param {object} input */
    async host(name, input) {
      const { isError, content } = await rpc('tools/call', { name, arguments: input });
      if (isError) throw new Error(`${name}: ${content?.map((/** @type {{ text?: string }} */ row) => row.text).join(' ')}`);
    },
    /** @param {string} localId @param {object} input */
    async call(localId, input) {
      const name = await find(localId);
      if (!name) throw new Error(`T3 offers this agent no TraceDecay tool named ${localId}`);
      const { structuredContent, isError, content } = await rpc('tools/call', { name, arguments: { input } });
      if (isError) throw new Error(`${localId}: ${content?.map((/** @type {{ text?: string }} */ row) => row.text).join(' ')}`);
      return structuredContent?.value ?? structuredContent;
    },
  };
}

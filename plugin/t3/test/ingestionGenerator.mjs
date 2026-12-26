import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const alias = 'local';
const summaryMs = 3000;

// A loopback stand-in for llama.cpp. It counts every request the scheduler sends.
export async function generator(t) {
  const work = { summaries: 0, files: 0, active: 0, peak: 0 };
  const server = createServer(async (request, response) => {
    const { response_format: format } = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    // Only a summary request names the sources its answer must cite.
    const sourceIds = format?.schema.properties.sourceIds.items.enum;
    const summary = sourceIds !== undefined;
    work[summary ? 'summaries' : 'files']++;
    work.peak = Math.max(work.peak, ++work.active);
    if (summary) await sleep(summaryMs);
    work.active--;
    const content = summary ? JSON.stringify({ text: 'The event was observed.', sourceIds }) : 'The lake is calm.';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ model: alias, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 12, completion_tokens: 4 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => new Promise(done => {
    server.close(done);
    server.closeAllConnections();
  }));
  return { work, backend: 'llama.cpp:' + server.address().port + ':' + alias };
}

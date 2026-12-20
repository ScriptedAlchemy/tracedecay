import { request, type IncomingMessage } from 'node:http';
import * as Schema from 'effect/Schema';
import type { StandaloneGenerator } from '../standaloneAutomation.ts';
import type { StandaloneSummaryPort } from './standaloneSummary.ts';
import { GenerationFailure, SummaryAnswer, generationUnavailable } from './contracts.ts';

export const LlamaCppBinding = Schema.String.check(
  Schema.isPattern(/^llama\.cpp:[1-9][0-9]{0,4}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  Schema.makeFilter(value => Number(value.split(':')[1]) <= 65535),
);

const tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const usage = Schema.is(Schema.Struct({
  prompt_tokens: Schema.optionalKey(tokens),
  completion_tokens: Schema.optionalKey(tokens),
}));
const completion = Schema.is(Schema.Struct({
  model: Schema.String,
  choices: Schema.Array(Schema.Struct({
    finish_reason: Schema.Literal('stop'),
    message: Schema.Struct({ content: Schema.NonEmptyString }),
  })).check(Schema.isBetweenLength(1, 1)),
}));
const summary = Schema.is(Schema.Struct({
  text: SummaryAnswer.fields.text,
  sourceIds: Schema.Array(Schema.String),
}));

const uncertain = (code: string) => new GenerationFailure({ code, sent: 'unknown', retryable: false });

// A fresh loopback connection never inherits proxy settings, follows a redirect or retries a POST.
async function complete(port: number, body: string, signal: AbortSignal): Promise<unknown> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const call = request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false, signal,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, resolve);
    call.on('error', error => reject('code' in error && error.code === 'ECONNREFUSED'
      ? generationUnavailable() : uncertain(signal.aborted ? 'generation-timeout' : 'generation-failed')));
    call.end(body);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw uncertain('generation-failed');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 262_144) throw uncertain('response-limit');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw uncertain('invalid-generation-result');
  }
}

export function llamaCppGenerator(binding: string, deadlineMs: number): StandaloneGenerator {
  const [, port, model] = binding.split(':');
  const generate = async (prompt: string, context: Parameters<StandaloneSummaryPort>[1], sourceIds?: readonly string[]) => {
    if (!prompt.trim() || Buffer.byteLength(prompt) > 32_000) throw generationUnavailable();
    const body = JSON.stringify({
      model, stream: false, max_tokens: 2048,
      messages: [
        ...(sourceIds ? [{ role: 'system', content: 'Respond with JSON containing text and sourceIds. Include every supplied ID exactly once.' }] : []),
        { role: 'user', content: prompt },
      ],
      ...(sourceIds && { response_format: { type: 'json_object', schema: {
        type: 'object', required: ['text', 'sourceIds'], additionalProperties: false,
        properties: { text: { type: 'string' }, sourceIds: { type: 'array', items: { type: 'string', enum: sourceIds } } },
      } } }),
    });
    await context.beforeDispatch();
    if (context.signal.aborted) throw generationUnavailable();
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(deadlineMs)]);
    const result = await complete(Number(port), body, signal);
    const counts = (result as { usage?: unknown } | null)?.usage;
    if (usage(counts)) {
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = counts;
      if (inputTokens !== undefined || outputTokens !== undefined) await context.reportUsage({
        status: inputTokens !== undefined && outputTokens !== undefined ? 'complete' : 'partial',
        ...(inputTokens !== undefined && { inputTokens }), ...(outputTokens !== undefined && { outputTokens }),
      });
    }
    if (!completion(result) || result.model !== model) throw uncertain('invalid-generation-result');
    const text = result.choices[0]?.message.content;
    if (!text?.trim()) throw uncertain('invalid-generation-result');
    return text;
  };
  return {
    content: async (job, context) => {
      if (!job.paid || !job.prompt) throw generationUnavailable();
      return { text: await generate(job.prompt, context), billing: 'none' };
    },
    summary: async ({ prompt, sourceIds }, context) => {
      const text = await generate(prompt, context, sourceIds);
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        throw uncertain('invalid-generation-result');
      }
      if (!summary(answer)) throw uncertain('invalid-generation-result');
      return { text: answer.text, sourceIds: answer.sourceIds, billing: 'none' };
    },
  };
}

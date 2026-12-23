import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AuthWebSocketTicketResult, ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION, PluginOperationScope, WS_METHODS, WsRpcGroup,
} from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import * as RpcClient from 'effect/rpc/RpcClient';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import * as Socket from 'effect/socket/Socket';
import { adoptionMaintenanceRelease, adoptionMaintenanceIdentity, adoptionMaintenanceProtocol } from './operator.ts';
import { readAdoptionArtifact } from './operatorInput.ts';
import { convertForkAdoption, convertForkRetraction } from './fromFork.ts';
import { parseAdoptionJson, preservedHandoff } from './schema.ts';
import { reviewAdoption, reviewAdoptionHandoff } from './store.ts';

const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(PluginOperationScope));
const decodeTicket = Schema.decodeUnknownSync(Schema.toCodecJson(AuthWebSocketTicketResult));
const loopback = (value: string | undefined) => {
  if (!value) throw new Error();
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error();
  return url;
};

const makeClient = () => RpcClient.make(WsRpcGroup);
type MaintenanceClient = Effect.Success<ReturnType<typeof makeClient>>;

export const runAdoptionCommand = Effect.fn('TraceDecay.runAdoptionCommand')(function* (
  client: MaintenanceClient, scope: PluginOperationScope, runId: string,
) {
  const { domainId, stateVersion, command, status, commandIdFor, decodeState, isQueued } = adoptionMaintenanceProtocol;
  const config = yield* client[WS_METHODS.serverGetConfig]({});
  const release = config.featurePlugins?.find(plugin => plugin.pluginId === adoptionMaintenanceIdentity.pluginId);
  if (!release?.available || !release.generation || release.releaseId !== adoptionMaintenanceIdentity.releaseId ||
      release.hostApiVersion !== adoptionMaintenanceIdentity.hostApiVersion ||
      !release.operations.some(op => op.localId === status.localId && op.version === status.version &&
        op.scope === status.scope && op.access === status.access) ||
      !release.domains?.some(domain => domain.localId === domainId && domain.stateVersion === stateVersion &&
        domain.commands.some(op => op.localId === command.localId && op.version === command.version)))
    return yield* Effect.fail(new Error('Maintenance is unavailable.'));
  const binding = { pluginId: release.pluginId, releaseId: release.releaseId, generation: release.generation, scope };
  const commandId = commandIdFor(runId, release.generation);
  const receipt = yield* client[WS_METHODS.pluginsCommand]({ ...binding, domainId, commandName: command.localId,
    commandVersion: command.version, commandId, requestId: runId, input: { runId } });
  if (receipt.requestId !== runId || receipt.commandId !== commandId || !isQueued(receipt.value))
    return yield* Effect.fail(new Error('Unexpected maintenance receipt.'));

  // Only a pending status is polled. A failed or interrupted command must never be resubmitted.
  while (true) {
    const requestId = randomUUID();
    const result = yield* client[WS_METHODS.pluginsInvoke]({ ...binding, requestId,
      operationId: status.localId, operationVersion: status.version, input: { runId, commandId } });
    if (result.requestId !== requestId) return yield* Effect.fail(new Error('Unexpected maintenance response.'));
    const state = yield* decodeState(result.value);
    if (state !== null) {
      if (state.runId !== runId || state.commandId !== commandId)
        return yield* Effect.fail(new Error('Stale maintenance result.'));
      return state;
    }
    yield* Effect.sleep('250 millis');
  }
});

async function run(port: string | undefined) {
  const origin = loopback(port).origin;
  const scope = decodeTarget(process.env.TD_ADOPTION_TARGET);
  const runId = adoptionMaintenanceProtocol.decodeRunId(process.env.TD_ADOPTION_RUN);
  const token = readFileSync(0, 'utf8').trim();
  if (!token) throw new Error();
  const response = await fetch(origin + '/api/auth/websocket-ticket/rpc', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: 'Bearer ' + token, [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
  });
  if (!response.ok) throw new Error();
  const { ticket } = decodeTicket(await response.json());
  const url = origin.replace('http:', 'ws:') + '/ws?' + new URLSearchParams({
    [ORCHESTRATION_PROTOCOL_QUERY_PARAM]: String(ORCHESTRATION_PROTOCOL_VERSION), wsTicket: Redacted.value(ticket),
  });
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(url).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))),
    Layer.provide(RpcSerialization.layerJson),
  );
  return Effect.runPromise(makeClient().pipe(
    Effect.flatMap(client => runAdoptionCommand(client, scope, runId)),
    Effect.provide(protocol), Effect.scoped, Effect.timeout('45 seconds'),
  ));
}

async function main() {
  const [action, argument, output] = process.argv.slice(2);
  if (!argument || process.argv.length !== (action === 'convert' ? 5 : 4)) throw new Error();
  if (action === 'convert' || action === 'convert-retraction') {
    const receipt = parseAdoptionJson(readFileSync(0, 'utf8'));
    const { json, review, ...report } = action === 'convert'
      ? await Effect.runPromise(convertForkAdoption(readAdoptionArtifact(argument), receipt))
      : await Effect.runPromise(convertForkRetraction(receipt));
    const directory = output ?? argument;
    mkdirSync(directory, { mode: 0o700 });
    const write = (name: string, value: string) =>
      writeFileSync(join(directory, name), value, { flag: 'wx', mode: 0o600 });
    if (action === 'convert') write('reconciliation.json', JSON.stringify(report));
    write('adoption.json', json);
    return review;
  }
  switch (action) {
    case 'selection': {
      const entry = loopback(argument);
      if (entry.search || entry.hash) throw new Error();
      return { format: 1, plugins: [{ enabled: true, release: adoptionMaintenanceRelease(entry.href) }] };
    }
    case 'review':
      return Effect.runPromise(reviewAdoption(readAdoptionArtifact(argument)));
    case 'prepare-handoff': {
      // Draft the preserved-identity handoff for a reviewed snapshot artifact.
      const json = readAdoptionArtifact(argument);
      const { digest } = await Effect.runPromise(reviewAdoption(json));
      const handoff = preservedHandoff({ digest, export: JSON.parse(json) });
      if (!handoff) throw new Error();
      return handoff;
    }
    case 'review-handoff':
      return Effect.runPromise(reviewAdoptionHandoff(readAdoptionArtifact(argument)));
    case 'run': {
      const state = await run(argument);
      if (state.outcome.status === 'refused') process.exitCode = 1;
      return state;
    }
    default:
      throw new Error();
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main()));
  } catch {
    console.error('TraceDecay adoption maintenance did not complete.');
    process.exitCode = 1;
  }
}

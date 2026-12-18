import { readFileSync } from 'node:fs';
import {
  ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_VERSION, PluginOperationScope,
  WS_METHODS, WsRpcGroup,
} from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import * as RpcClient from 'effect/rpc/RpcClient';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import * as Socket from 'effect/socket/Socket';
import { adoptionMaintenanceRelease, adoptionMaintenanceIdentity, adoptionMaintenanceProtocol } from './operator.ts';
import { readAdoptionArtifact } from './operatorInput.ts';
import { preservedHandoff } from './schema.ts';
import { reviewAdoption, reviewAdoptionHandoff } from './store.ts';

const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(PluginOperationScope));
const decodeTicket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }));
const loopback = (value: string | undefined) => {
  if (!value) throw new Error();
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error();
  return url;
};

async function run(port: string | undefined) {
  const origin = loopback(port).origin;
  const scope = decodeTarget(process.env.TD_ADOPTION_TARGET);
  const runId = adoptionMaintenanceProtocol.decodeRunId(process.env.TD_ADOPTION_RUN);
  const token = readFileSync(0, 'utf8').trim();
  if (!token) throw new Error();
  const response = await fetch(origin + '/api/auth/websocket-ticket', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: 'Bearer ' + token, [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
  });
  if (!response.ok) throw new Error();
  const { ticket } = decodeTicket(await response.json());
  const url = origin.replace('http:', 'ws:') + '/ws?' + new URLSearchParams({
    orchestrationProtocol: String(ORCHESTRATION_PROTOCOL_VERSION), wsTicket: ticket,
  });
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(url).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))),
    Layer.provide(RpcSerialization.layerJson),
  );
  const { domainId, command, subscription, commandIdFor, decodeState } = adoptionMaintenanceProtocol;
  return Effect.runPromise(Effect.gen(function* () {
    const client = yield* RpcClient.make(WsRpcGroup);
    const config = yield* client[WS_METHODS.serverGetConfig]({});
    const release = config.featurePlugins?.find(plugin => plugin.pluginId === adoptionMaintenanceIdentity.pluginId);
    if (!release?.available || !release.generation || release.releaseId !== adoptionMaintenanceIdentity.releaseId)
      return yield* Effect.fail(new Error());
    const binding = { ...adoptionMaintenanceIdentity, generation: release.generation, scope, requestId: runId };
    const commandId = commandIdFor(runId, release.generation);
    yield* client[WS_METHODS.pluginsCommand]({ ...binding, domainId, commandName: command.localId,
      commandVersion: command.version, commandId, input: { runId } });
    return yield* client[WS_METHODS.pluginsSubscribe]({ ...binding, subscriptionId: subscription.localId,
      subscriptionVersion: subscription.version }).pipe(
      Stream.map(frame => frame.type === 'resync' ? null : decodeState(frame.snapshot.state)),
      Stream.filter((state): state is NonNullable<typeof state> =>
        state !== null && state.runId === runId && state.commandId === commandId),
      Stream.runHead,
    );
  }).pipe(Effect.provide(protocol), Effect.scoped, Effect.timeout('45 seconds')));
}

async function main() {
  const [action, argument] = process.argv.slice(2);
  if (process.argv.length !== 4 || !argument) throw new Error();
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
      const outcome = await run(argument);
      if (outcome._tag === 'None') throw new Error();
      if (outcome.value.outcome.status === 'refused') process.exitCode = 1;
      return outcome.value;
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

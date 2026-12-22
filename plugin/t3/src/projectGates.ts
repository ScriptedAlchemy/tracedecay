import type { FileGate } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

type Address = readonly [environmentId: string, projectId: string, repository: string | undefined, checkoutId: string];
const limit = 64;
const gates = new Map<string, { readonly address: Address; readonly gate: FileGate }>();

/** The last file door that the player stood at in each checkout, for as long as this page lives. */
export function rememberGate(address: Address, gate: FileGate) {
  const key = JSON.stringify(address);
  gates.delete(key);
  gates.set(key, { address, gate });
  if (gates.size > limit) gates.delete(gates.keys().next().value!);
}

export const rememberedGate = (address: Address) => gates.get(JSON.stringify(address))?.gate;

/** A door names a file. It goes when access to its project ends. */
export function forgetGates(environmentId: string, ended: (projectId: string) => boolean) {
  for (const [key, { address }] of gates) if (address[0] === environmentId && ended(address[1])) gates.delete(key);
}

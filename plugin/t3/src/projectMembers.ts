import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { createHash } from 'node:crypto';
import { Members } from './core/survey.ts';
import type { ProjectMember } from './schema.ts';

type Repository = { readonly id: string; readonly name: string };
type Selection = Pick<typeof ProjectMember.Type, 'repository' | 'submodule'>;
type Member = typeof ProjectMember.Type;
type Query = (selection: Selection, input: { readonly members: { readonly environmentId: string } }) => Effect.Effect<unknown, unknown>;

/** T3 keeps the first half of an ID for as long as the repository stays at its path. The second half names the checkout. */
const repositoryKey = (id: string) => id.slice(0, 64);
const submoduleKey = (within: string | undefined, path: string) =>
  createHash('sha256').update(JSON.stringify(['submodule', within ?? '', path])).digest('hex');

/** The key that a member's land is saved under. Undefined is the project's own folder. */
export const selectedMember = ({ repository, submodule }: Selection) =>
  (submodule ?? []).reduce<string | undefined>(submoduleKey, repository && repositoryKey(repository));

const decode = Schema.decodeUnknownEffect(Members);
const maxMembers = 128;
/** Leaves room for the reply inside the deadline of a client read. */
const listingBudgetMs = 10_000;
const keptFor = 60_000;
type Reading = { readonly at: number; readonly value: typeof Members.Type };
const readings = new Map<string, Reading>();
const maxReadings = 1024;

/**
 * T3 decides which repositories belong to a project, and the project's worker
 * reports what stands in each folder. The address both report joins the two, so
 * equal names never do. A repository T3 leaves out stays closed.
 */
export const listMembers = Effect.fn('TraceDecay.listMembers')(function* (
  scope: { readonly environmentId: string; readonly projectId: string }, repositories: readonly Repository[], query: Query,
) {
  const { environmentId, projectId } = scope;
  const started = yield* Clock.currentTimeMillis;
  let partial = false;
  const read = Effect.fn('TraceDecay.readMembers')(function* (selection: Selection, checkout: string) {
    const key = JSON.stringify([environmentId, projectId, selection, checkout]);
    const now = yield* Clock.currentTimeMillis;
    const held = readings.get(key);
    if (held && now - held.at < keptFor) return held.value;
    if (now - started > listingBudgetMs) {
      partial = true;
      return held?.value;
    }
    const answer = yield* query(selection, { members: { environmentId } }).pipe(Effect.flatMap(decode), Effect.option);
    readings.delete(key);
    if (Option.isNone(answer)) {
      partial = true;
      return;
    }
    if (readings.size >= maxReadings) readings.delete(readings.keys().next().value!);
    readings.set(key, { at: now, value: answer.value });
    return answer.value;
  });

  // What stands in the project's folder can change at any time, so it is always read again.
  const home = Option.getOrUndefined(yield* query({}, { members: { environmentId } }).pipe(Effect.flatMap(decode), Effect.option));
  // T3 refuses to read a project folder that is not a checkout itself. The
  // repositories it lists there are still open, without a path to an entrance.
  if (!home) {
    if (!repositories.length) return yield* new FeatureProjectStorageError({ reason: 'unavailable' });
    partial = true;
  }
  type Container = { readonly key?: string; readonly selection: Selection; readonly listing: typeof Members.Type };
  const containers: Container[] = home ? [{ selection: {}, listing: home }] : [];
  const listed = new Map<string, Member>();
  for (const { id, name } of repositories) {
    const listing = yield* read({ repository: id }, id);
    // The project's own checkout is the town itself.
    if (!listing || listing.checkoutId === home?.checkoutId) continue;
    const key = repositoryKey(id);
    listed.set(listing.checkoutId, { key, name, repository: id, generation: id, checkoutId: listing.checkoutId });
    containers.push({ key, selection: { repository: id }, listing });
  }
  const members = new Map<string, Member>();
  const placed = new Set<string>();
  // Submodules join the list while it is walked, so the ones inside them are found too.
  for (const { key: within, selection, listing } of containers) {
    partial ||= listing.partial;
    for (const { path, kind, checkoutId, generation, closed } of listing.members) {
      const entrance = { path, ...(within !== undefined && { within }) };
      const name = path.slice(path.lastIndexOf('/') + 1).slice(0, 96);
      const known = checkoutId === undefined ? undefined : listed.get(checkoutId);
      if (known && kind === 'repository') {
        if (!placed.has(known.key)) members.set(known.key, { ...known, ...entrance });
        placed.add(known.key);
        continue;
      }
      const key = submoduleKey(within, path);
      if (kind === 'repository' || closed || !checkoutId || !generation) {
        members.set(key, { key, name, ...entrance, closed: closed ?? 'not-listed' });
        continue;
      }
      const submodule = [...selection.submodule ?? [], path];
      if (submodule.length > 8 || containers.length >= maxMembers) {
        members.set(key, { key, name, ...entrance, closed: 'limit' });
        continue;
      }
      const inner = { ...selection, submodule };
      members.set(key, { key, name, ...entrance, ...inner, generation, checkoutId });
      const nested = yield* read(inner, generation);
      if (nested?.checkoutId === checkoutId) containers.push({ key, selection: inner, listing: nested });
    }
  }
  // A repository someone added to the project from elsewhere has no entrance in its folder.
  for (const member of listed.values()) if (!placed.has(member.key)) members.set(member.key, member);
  const rows = [...members.values()].sort((a, b) => Number(!!a.closed) - Number(!!b.closed));
  return { ...(home && { checkoutId: home.checkoutId }), members: rows.slice(0, maxMembers), partial: partial || rows.length > maxMembers };
});

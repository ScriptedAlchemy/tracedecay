export interface Actor {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly parentId: string | null;
  readonly link: 'root' | 'linked' | 'missing_parent' | 'cycle';
  readonly status: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

export interface Operation {
  readonly id: string;
  readonly actorId: string | null;
  readonly kind: string;
  readonly label: string;
  readonly status: string;
}

export interface RequestOwner {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly requestId: string;
}

export interface AttentionRequest {
  readonly owner: RequestOwner;
  readonly implicated: { readonly actorId: string; readonly precision: 'exact' | 'ancestor' } | null;
  readonly kind: string;
  readonly reason: string | null;
  readonly response:
    | { readonly type: 'live' | 'message' }
    | { readonly type: 'not_resumable'; readonly reason: string };
}

export interface Squad {
  readonly scope: string;
  readonly actors: readonly Actor[];
  readonly operations: readonly Operation[];
  readonly requests: readonly AttentionRequest[];
  readonly coverage: {
    readonly actors: 'complete' | 'partial' | 'unavailable';
    readonly operations: 'complete' | 'partial' | 'unavailable';
    readonly requests: 'complete' | 'partial' | 'unavailable';
    readonly stale: boolean;
    readonly reasons: readonly string[];
  };
}

export interface SquadViewProps {
  readonly model: Squad;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly returnToRequest?: RequestOwner;
  readonly onOpenRequest?: (owner: RequestOwner) => Promise<void>;
}

/**
 * The part of the session id that tells apart agents recorded under one name.
 *
 * A name alone is not identity. Twelve delegates can all be recorded as
 * `ingest-worker`, so a surface that shows only the name gives a reader no
 * way to tell which creature, roster row or delegation link is which.
 *
 * Only agents that share a name get an entry. The value is the trailing
 * segments of the session id, because that is where sibling sessions differ:
 * `session.dense.ingest-01` and `session.dense.ingest-02` need one segment.
 */
export function sessionDiscriminators(actors: readonly Actor[]): ReadonlyMap<string, string> {
  const byName = new Map<string, Actor[]>();
  for (const actor of actors) {
    const group = byName.get(actor.name);
    if (group) group.push(actor);
    else byName.set(actor.name, [actor]);
  }
  const discriminators = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length === 1) continue;
    const ids = group.map(sessionIdOf);
    for (const [index, actor] of group.entries()) {
      const id = ids[index];
      if (!id) continue;
      let length = 1;
      const segments = id.split('.');
      // Take trailing segments until they separate this session from every
      // other session that carries the same name and still has an id to show.
      while (
        length < segments.length &&
        ids.some(
          (other, i) =>
            i !== index && other !== null && tail(other, length) === tail(id, length),
        )
      ) {
        length += 1;
      }
      discriminators.set(actor.id, tail(id, length));
    }
  }
  return discriminators;
}

/** An actor's name, followed by its discriminator when it has one. */
export function actorLabel(actor: Actor, discriminators: ReadonlyMap<string, string>): string {
  const discriminator = discriminators.get(actor.id);
  return discriminator === undefined ? actor.name : `${actor.name} · ${discriminator}`;
}

function tail(id: string, segments: number): string {
  return id.split('.').slice(-segments).join('.');
}

/**
 * The session id an actor id was built from. Both projections encode it as
 * the last element of a JSON array, so it is the one identity a reader can
 * match against a session they opened elsewhere.
 */
function sessionIdOf(actor: Actor): string | null {
  try {
    const parts: unknown = JSON.parse(actor.id);
    if (!Array.isArray(parts)) return null;
    const last = parts[parts.length - 1];
    return typeof last === 'string' ? last : null;
  } catch {
    return null;
  }
}

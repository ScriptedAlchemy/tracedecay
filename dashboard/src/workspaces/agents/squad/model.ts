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

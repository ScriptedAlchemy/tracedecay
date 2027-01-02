import type { LandClaim } from './village/landClaims.ts';
import type { ReactNode } from 'react';
import type { RoadBounds, WalkPose } from './village/walkRoad.ts';
import type { Look } from './village/springRoutes.ts';
import type { BuildingProfile } from './village/buildingProfile.ts';
import type { OperatorAction } from './village/operator.ts';

export interface Checkout {
  readonly digest?: string;
  readonly id: string;
  readonly name: string;
  readonly branch: string | null;
}

interface WorkIdentity {
  readonly id: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string | null;
}

/** Native stack positions that cannot be opened, and why. A gap never names the layers it covers. */
export interface StackGap {
  readonly first: number;
  readonly last: number;
  /** `omitted` did not fit. `unverified` has conflicting stack records. `mixed` covers several reasons. */
  readonly reason: 'dismissed' | 'unlinked' | 'unverified' | 'omitted' | 'trimmed' | 'mixed';
}

export interface PullRequest extends WorkIdentity {
  readonly kind: 'pr';
  readonly linkKey?: { readonly host: string; readonly repository: string; readonly number: number };
  readonly stack?: {
    readonly base: string;
    readonly layers: readonly { readonly id: string; readonly position: number }[];
    readonly gaps?: readonly StackGap[];
    readonly partial: boolean;
  };
  readonly snapshot: {
    readonly state: 'open' | 'closed' | 'merged';
    readonly draft: boolean;
    readonly checks: 'passing' | 'failing' | 'pending' | null;
    readonly review: 'approved' | 'changes-requested' | 'review-required' | null;
    readonly syncedAt: string;
    readonly headBranch?: string;
    readonly baseBranch?: string;
    readonly updatedAt?: string;
    readonly rebaseRequired?: boolean;
    readonly linesChanged?: number;
    readonly author?: string;
  } | null;
}

/** The project's own open pull requests. `incomplete` means some are missing, which never means closed. */
export type OpenPullRequests = { readonly state: 'unsupported' } |
  { readonly state: 'listed'; readonly incomplete: boolean; readonly pullRequests: readonly PullRequest[] };

export type Issue = WorkIdentity & { readonly kind: 'issue'; readonly stateName?: string };
export type LinkedWork = PullRequest | Issue;

export interface OpenIssues {
  readonly issues: readonly Issue[];
  readonly observedAt: string;
  readonly partial: boolean;
}
export type BoatReport = { readonly state: 'unavailable' | 'unlinked' | 'stale' } | {
  readonly state: 'observed';
  readonly headSha: string | null;
  readonly checksCommit: string | null;
  readonly checksBase: string | null;
  /** The branch the pull request targets. */
  readonly baseRef?: string | null;
  readonly checksMatchHead: 'same' | 'different' | 'unknown';
  readonly detailObservedAt: number | null;
  readonly parts: readonly {
    readonly part: 'detail' | 'activity' | 'checks';
    readonly state: 'observed' | 'unavailable';
    readonly observedAt: number | null;
  }[];
  readonly activity: {
    readonly commentCount: number;
    readonly commentsShown: number;
    readonly commentsTruncated: boolean;
    readonly commitCount: number;
    readonly commits: readonly string[];
    readonly reviewThreadsTruncated: boolean | null;
  } | null;
  readonly observedAt: number | null;
  readonly pullRequestState: string | null;
  readonly counts: readonly { readonly status: string; readonly count: number }[];
  /** The host could not list every check. */
  readonly checksHidden: boolean;
  readonly attention: readonly { readonly name: string; readonly status: string }[];
  readonly approvals: number | null;
  readonly incomplete: boolean;
};
export interface BranchTip {
  readonly name: string | null;
  readonly checkoutId: string | null;
  readonly worktree: string | null;
  readonly current: boolean;
  readonly primary: boolean;
  readonly prunable: boolean;
  readonly at: number | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly divergenceRef?: string;
}
/** The row of lanes where a neighbourhood is entered, and the innermost folder entered there. A `post` marks a street that no gate leads to. */
export type Entrance = { readonly path: string; readonly row: number; readonly post?: boolean };
/** What stands at the entrance of a directory's own streets. The checkout's root has streets but no gate. */
export interface Neighbourhood {
  readonly row: number;
  /** The folder's gate stands elsewhere. A signpost marks the street of its own files. */
  readonly post?: boolean;
  /** Folders entered here, outermost first. More than one when the outer ones hold no files of their own. */
  readonly begins: readonly string[];
  /** The package it belongs to, or nothing outside every nested package. */
  readonly district: string;
  /** A package's first street, beside its square. */
  readonly civic: boolean;
  /** Subfolders to point at, in walking order, and how many more there are. */
  readonly ways: readonly { readonly path: string; readonly entrance: Entrance }[];
  readonly further: number;
  /** Neighbours of this folder that its code links can lead to. */
  readonly beside: readonly { readonly path: string; readonly folder: boolean }[];
  /** The streets before and after this one. */
  readonly previous?: Entrance;
  readonly next?: Entrance;
  readonly files: number;
  readonly changed: number;
  readonly extension: string;
}
/** `missing` is a complete answer. `unknown` means the host could not read every worktree. */
export type WorktreeSearch = { readonly state: 'missing' | 'unknown' | 'unsupported' } |
  { readonly state: 'found'; readonly enter: () => void };
/** A linked worktree that the host offers. Without a `checkoutId` its address was not read. */
export interface LinkedWorktree {
  /** Names one checkout until it is removed, replaced or moved. */
  readonly id: string;
  /** The checkout's folder name. */
  readonly name: string;
  readonly branch: string | null;
  readonly checkoutId?: string;
}
/** `incomplete` means a worktree can be missing here without being gone. */
export type WorktreeListing = { readonly state: 'unsupported' | 'denied' } |
  { readonly state: 'listed'; readonly incomplete: boolean; readonly worktrees: readonly LinkedWorktree[] };
export interface RepositoryEntry {
  readonly ordinal?: number;
  /** Physical slot of a file in the checkout census, independent of query order. */
  readonly parcel?: number;
  /** Where a surveyed folder is entered. Readers without a census leave it out. */
  readonly entrance?: Entrance;
  readonly bytes?: number;
  readonly path: string;
  /** A folder is never a building. It is entered through a gate. */
  readonly folder: boolean;
  /** The entrance of another checkout. Its files are counted there, and `checkoutId` is its address. */
  readonly repository?: boolean;
  readonly checkoutId?: string;
  readonly closed?: ClosedMember;
  /** Zero when a reader lists a folder without counting it. */
  readonly files: number;
  readonly changed: number;
  readonly extension: string;
}
export type RepositorySurvey = {
  readonly checkoutId: string;
  /** Names the repository that this checkout shares with its worktrees. */
  readonly repository?: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly baseline: string | null;
  readonly shallow: boolean;
  readonly count: number;
  readonly total: number;
  readonly partial: boolean;
  readonly observedAt: number;
  /** Where the surveyed directory is entered. Another folder's gate if it holds no files of its own. */
  readonly entrance?: Entrance;
  readonly neighbourhood?: Neighbourhood;
  /** Raised ground in this checkout, as [first block, past the last, how far it rises]. */
  readonly hills?: readonly (readonly [number, number, number])[];
  readonly tips: readonly BranchTip[];
  readonly entries: readonly RepositoryEntry[];
  readonly largest: readonly RepositoryEntry[];
  readonly changes: readonly { from: string; to: string | null; before?: number | null }[];
} & (
  | { readonly source?: 'workspace'; readonly directoryRevision?: string; readonly fileLimit?: number }
  | { readonly source: 'indexed'; readonly projectId: string; readonly generation: string; readonly omitted?: number }
);
export interface MapQuery {
  locate?: string;
  filesOnly?: boolean;
  search?: string;
  directory: string;
  offset: number;
  branches: boolean;
}
export interface UnusedCandidate {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly startLine: number;
}

/** A bounded view of TraceDecay's native graph, bound to the surveyed checkout. */
export interface RepositoryGraph {
  readonly checkoutId: string;
  readonly head: string | null;
  readonly generation: string | null;
  readonly observedAt: number;
  readonly state: 'partial' | 'unavailable' | 'stale';
  readonly buildings?: readonly (BuildingProfile & { readonly path: string })[];
  readonly unused?: {
    readonly candidates: readonly UnusedCandidate[];
    readonly limited: boolean;
  };
  readonly nodes: readonly { readonly id: string; readonly path: string; readonly kind: string; readonly unresolved?: number }[];
  readonly edges: readonly {
    readonly id: string;
    readonly source: string;
    readonly target: string;
    readonly kind: string;
    readonly authority: string;
  }[];
  readonly coverage: {
    readonly filesListed: number;
    readonly filesIndexed: number;
    readonly unresolved: number;
    readonly truncated: boolean;
    /** The requested paths hold no file the engine can read. */
    readonly noCode?: true;
    readonly limitations: readonly string[];
  };
}
export type IndexedSurvey = Extract<RepositorySurvey, { source: 'indexed' }>;
export type IndexedAddress = Pick<IndexedSurvey, 'checkoutId' | 'head' | 'projectId' | 'generation'>;
export interface GraphQuery extends CheckoutAddress {
  readonly reviewUnused?: boolean;
  readonly paths: readonly string[];
  readonly projectId?: string;
  readonly generation?: string;
}
/**
 * The one declaration that a thread's latest edit of a file is inside. The edit's saved text still matches the
 * file with this digest, line for line.
 */
export interface SymbolBench {
  readonly path: string;
  readonly digest: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
}
export interface OperatorVisit {
  readonly actorId: string;
  readonly state: OperatorAction;
  readonly targetActorId?: string;
  readonly path?: string;
  readonly destinationId?: string;
}
export interface VillageViewpoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly width: number;
}

export type CheckoutAddress = Pick<RepositorySurvey, 'checkoutId' | 'head'>;
/** The survey's authorization or freshness can no longer be established. */
export class SourceVerificationError extends Error {
  override name = 'SourceVerificationError';
}
/** A newer read has already answered for another revision, or lost access. Nothing is known to have failed, so read again. */
export class SupersededReadError extends Error {
  override name = 'SupersededReadError';
}
/** The host gives this connection no access to project files. Repairing the checkout cannot help. */
export class FileAccessError extends Error {
  override name = 'FileAccessError';
}
export interface VerifiedSource {
  readonly path: string;
  readonly digest: string;
  readonly generation: string;
  readonly source: string;
  readonly symbols: readonly {
    readonly id: string;
    readonly occurrence: string;
    readonly name: string;
    readonly kind: string;
    readonly line: number;
    readonly endLine: number;
  }[];
  readonly limitations: readonly string[];
}
export type PlaceSourceSpan = { path: string; digest: string; startLine: number; endLine: number };
export type PlaceQuery = CheckoutAddress & (
  | (PlaceSourceSpan & { source: true })
  | { path: string; digest?: string; generation?: string; offset?: number }
  | { search: string; offset?: number }
  | { path: string; change: true; against?: FileChange['comparison']; known?: string; digest?: never }
  | { path: string; change: true; against?: FileChange['comparison']; revision: string; offset: number; digest?: never }
  | { path: string; digest: string; reach: string }
  | { path: string; proposal: string; base: string | null; digest?: never }
);
/** One file compared between two exact contents. A state is claimed only for the `after` content. */
export interface FileChange extends CheckoutAddress {
  readonly state: 'change';
  readonly path: string;
  readonly revision: string;
  readonly comparison: 'working' | 'commit';
  /** The working file differs from HEAD, or Git reports it unmerged. Null when only a filter could tell. */
  readonly dirty: boolean | null;
  readonly conflict: boolean;
  readonly before: ChangeSide | null;
  readonly after: ChangeSide | null;
  /** The last commit that changed this path. */
  readonly commit: { readonly oid: string; readonly parent: string | null; readonly at: number } | null;
  /** HEAD holds the `after` content at this path. */
  readonly committed: boolean;
  readonly base: {
    readonly name: string;
    readonly commit: string;
    /** Read from a remote-tracking branch, which is only as new as the last fetch. */
    readonly remote: boolean;
    /** `already` had these bytes without this change. `replaced` took them and changed the file again.
     * `changed` has other edits of the file, or moved it, so whole files cannot show whether it took them. */
    readonly standing: 'landed' | 'already' | 'undone' | 'replaced' | 'changed' | 'absent' | null;
  } | null;
  readonly checkpoint: SavedFileVersion | null;
  readonly shape: 'text' | 'binary' | 'large' | 'filtered' | 'special';
  readonly added: number | null;
  readonly removed: number | null;
  readonly endings: boolean;
  readonly rows: readonly ChangedLine[];
  readonly total: number;
  readonly hunks: number;
  readonly offset: number;
  readonly next: number | null;
  readonly declarations: readonly ChangedDeclaration[] | null;
  readonly declarationsOmitted: number;
  readonly outside: { readonly added: number; readonly removed: number } | null;
}
export interface SavedFileVersion { readonly observationId: string; readonly capturedAt: string }
export interface ChangeSide { readonly path: string; readonly blob: string | null; readonly size: number; readonly digest?: string }
export interface ChangedLine {
  readonly hunk: number;
  readonly kind: ' ' | '+' | '-';
  readonly text: string;
  readonly old?: number;
  readonly new?: number;
  readonly cut?: true;
}
export interface ChangedDeclaration {
  readonly change: 'added' | 'removed' | 'changed';
  readonly name: string;
  readonly owner: string;
  readonly kind: string;
  readonly line: number;
  readonly endLine: number;
  readonly added: number;
  readonly removed: number;
  /** The name repeats in the file, so the pairing follows its order. */
  readonly uncertain?: true;
}
export interface Reached { readonly path: string; readonly name: string; readonly line: number; readonly digest?: string }
export interface FileReach extends CheckoutAddress {
  readonly state: 'reach';
  readonly path: string;
  readonly digest: string;
  readonly symbol: string;
  readonly selection: 'file' | 'symbol' | 'symbol_not_found' | 'symbol_ambiguous';
  readonly callers: readonly Reached[];
  readonly tests: readonly Reached[];
  readonly limited: boolean;
}
/** How a recorded edit's saved lines compare with one exact working file. */
export interface RecordedEdits {
  readonly digest: string | null;
  readonly edits: ReadonlyMap<string, 'matched' | 'part' | 'superseded' | 'unknown'>;
}
export interface PlaceHit {
  path: string;
  digest: string;
  id: string;
  owner: string;
  name: string;
  kind: string;
  line: number;
}
export type PlaceResult =
  | { state: 'stale' }
  | { state: 'unavailable'; cause?: 'timeout' | 'engine-timeout' | 'missing' | 'unreadable' | 'stale' | 'invalid-input' | 'limit' | 'internal'; retryable?: boolean }
  | FileChange
  | FileReach
  | (CheckoutAddress & { state: 'unchanged'; path: string; revision: string; checkpoint: SavedFileVersion | null })
  | (CheckoutAddress & { state: 'proposal'; path: string; proposal: string; touches: boolean | null })
  | (CheckoutAddress & { state: 'search'; hits: readonly PlaceHit[]; next: number | null; limitations: readonly string[] })
  | (CheckoutAddress & PlaceSourceSpan & { state: 'source'; text: string; truncated: boolean; nextLine: number | null; eofLine?: number })
  | (CheckoutAddress & { state: 'page'; generation: string; gzip: boolean; data: string; offset: number; next: number | null });

export type FileGate = Pick<RepositorySurvey, 'checkoutId' | 'branch' | 'head'> & {
  path: string;
  pose: WalkPose;
  route: RoadBounds;
  look?: Look;
  street?: { ordinal: number; parcel: number | undefined; directoryRevision: string | undefined };
};

export interface ProjectWork {
  returnGate?: (checkoutId: string) => FileGate | undefined;
  rememberGate?: (gate: FileGate) => void;
  /** The host is opening the playable village, with its own project or thread checkout. */
  readonly startOnFoot?: boolean;
  /** Whether the walker was on foot when the user left for a request. Set only while returning from it. */
  readonly returnOnFoot?: boolean | undefined;
  rememberView?: (onFoot: boolean) => void;
  /** The first file to walk to. A mounted world sets out for a new one at once. */
  readonly startFile?: string;
  /** Called once the first picture of the coast is on show. */
  drawn?: () => void;
  /** The walk is already underway while this scope's first roster is read. */
  readonly arriving?: boolean;
  /** Keeps the cleared scene and the walker while the host takes this world off its mount. */
  readonly bridge?: import('./village/threadTravel.ts').Crossing;
  /** The visit to the thread in hand. Another one on a mounted world is a thread change, and the walker sets out for it. */
  readonly journey?: import('./village/threadTravel.ts').Journey;
  readonly followFile?: string;
  readonly source?: 'indexed';
  /** Opaque ID of a repository or linked worktree explicitly selected in the owner's project. */
  readonly selectedRepository?: string;
  /** Set while the streets belong to a linked worktree. */
  readonly worktree?: { readonly id: string; readonly leave: () => void };
  /** Lists the linked worktrees of one surveyed repository. */
  readWorktrees?: (repository: string, signal: AbortSignal) => Promise<WorktreeListing>;
  findWorktree?: (tip: BranchTip, signal: AbortSignal) => Promise<WorktreeSearch>;
  readonly currentActorId?: string;
  readonly operator?: OperatorVisit;
  inspectPath?: (path: string, symbol?: string) => void;
  pinSymbol?: (occurrence: string) => void;
  readSource?: (query: IndexedAddress & { path: string }, signal: AbortSignal) => Promise<VerifiedSource>;
  readPlaces?: (query: PlaceQuery, signal: AbortSignal) => Promise<PlaceResult>;
  readMap?: (query: MapQuery, signal: AbortSignal) => Promise<RepositorySurvey>;
  readBench?: (actor: Actor, path: string, signal: AbortSignal) => Promise<SymbolBench | undefined>;
  readGraph?: (query: GraphQuery, signal: AbortSignal) => Promise<RepositoryGraph>;
  readIssues?(signal: AbortSignal): Promise<OpenIssues>;
  readPullRequests?(signal: AbortSignal): Promise<OpenPullRequests>;
  readChecks?: (item: PullRequest, signal: AbortSignal) => Promise<BoatReport>;
  linkedHere?: readonly string[];
  /** Compares the panel thread's recorded edits of a file with its current bytes. */
  readEdits?: (path: string, signal: AbortSignal) => Promise<RecordedEdits | null>;
}

/** An observed turn item, not proof the file still contains this change. */
export interface FileObservation {
  readonly id: string;
  readonly kind: 'file_change' | 'checkpoint';
  readonly path: string;
  readonly status: string;
  readonly at: string;
  readonly checkoutId: string | null;
  /** A person declined this edit before it ran. */
  readonly refused?: true;
  readonly revision?: string;
  readonly action?: string;
  readonly previousPath?: string;
  readonly additions?: number;
  readonly deletions?: number;
  /** Set when the resident's current provider is not known to have done this. `null` when T3 cannot show which one did. */
  readonly provider?: string | null;
}

export interface ToolObservation {
  readonly id: string;
  readonly at: string;
  readonly kind: 'command' | 'test' | 'file_search' | 'web_search' | 'message';
  readonly status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly checkoutId: string | null;
  /** Set when the resident's current provider is not known to have done this. `null` when T3 cannot show which one did. */
  readonly provider?: string | null;
  readonly exitCode?: number;
  readonly fileAccess?: {
    readonly kind: 'read' | 'search';
    readonly paths: readonly string[];
  };
}

export interface Actor {
  readonly threadId?: string;
  readonly settled?: boolean;
  readonly quiet?: boolean;
  /** Known missing ordering evidence inside the retained observation window. */
  readonly historyIncomplete?: true;
  /** An edit can be missing here that is newer than every one listed. */
  readonly editsIncomplete?: true;
  /** Latest recorded compaction in the owning thread. It does not establish that a run is live. */
  readonly compaction?: { readonly status: string; readonly updatedAt: string; readonly provider?: string };
  /** How the thread's last run ended. Absent during a run and where no last run is proven. */
  readonly lastRun?: { readonly status: 'completed' | 'failed' | 'cancelled' | 'interrupted'; readonly at: string };
  readonly files?: readonly FileObservation[];
  /** Edits a person declined. They changed nothing, so they are not activity. */
  readonly refusals?: readonly FileObservation[];
  readonly tools?: readonly ToolObservation[];
  readonly checkout?: Checkout;
  readonly work?: readonly LinkedWork[];
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly parentId: string | null;
  readonly link: 'root' | 'linked' | 'missing_parent' | 'cycle';
  readonly status: string | null;
  readonly retained?: true;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

export interface Operation {
  readonly id: string;
  readonly actorId: string | null;
  readonly kind: string;
  readonly label: string;
  readonly status: string;
  /**
   * The file a running call names, and how many more it names with it. Most calls name none. Without a verified
   * checkout the file is known, but not where it is.
   */
  readonly target?: { readonly path: string; readonly checkoutId: string | null; readonly at: string; readonly more?: number };
}

const navigationNotices = {
  'failed': 'T3 could not open this item. Try again.',
  'permission-denied': 'You do not have permission to open this item.',
  'scope-mismatch': 'This item belongs to a different workspace.',
  'source-changed': 'The file has changed. Refresh the source and try again.',
  'stale-observation': 'This information is out of date. Refresh it and try again.',
  'unavailable': 'This item is no longer available.',
  'inactive': 'Navigation was interrupted. Check your connection and try again.',
} as const;

export class NavigationRefusal extends Error {
  readonly reason: keyof typeof navigationNotices;

  constructor(reason: keyof typeof navigationNotices) {
    super(navigationNotices[reason]);
    this.reason = reason;
  }
}

/** Only known refusals are safe to show. Host exceptions can name private files and threads. */
export function navigationNotice(error: unknown, fallback: string) {
  if (error instanceof DOMException && error.name === 'AbortError') return undefined;
  return error instanceof NavigationRefusal && Object.hasOwn(navigationNotices, error.reason)
    ? navigationNotices[error.reason] : fallback;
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
  /** When it was made. */
  readonly at?: string;
  /** What the call that waits for it would do. Absent when T3's records do not say. */
  readonly target?: { readonly kind: 'file'; readonly path: string; readonly more?: number; readonly outside?: true } |
    { readonly kind: 'command'; readonly text: string };
  readonly response:
    | { readonly type: 'live' | 'message' }
    | { readonly type: 'not_resumable'; readonly reason: string };
}

/** A message recorded in its recipient thread. */
export interface DeliveryReceipt {
  readonly messageId: string;
  readonly senderThreadId: string;
  readonly recipientThreadId: string;
  readonly at: string;
}

export interface Squad {
  readonly scope: string;
  readonly actors: readonly Actor[];
  readonly operations: readonly Operation[];
  readonly requests: readonly AttentionRequest[];
  readonly deliveries?: readonly DeliveryReceipt[];
  readonly coverage: {
    readonly actors: 'complete' | 'partial' | 'unavailable';
    readonly omittedActors?: number;
    /** Linked pull requests and issues. Absent when the source reports only its actors. */
    readonly links?: 'complete' | 'partial';
    /** Links that loaded threads hold but could not send. */
    readonly omittedLinks?: number;
    readonly operations: 'complete' | 'partial' | 'unavailable';
    readonly requests: 'complete' | 'partial' | 'unavailable';
    /** Absent when the source does not say how much it read. */
    readonly deliveries?: 'complete' | 'partial';
    readonly stale: boolean;
    readonly reasons: readonly string[];
  };
}

/** How many agents exist beyond those loaded, in words. Nothing when all of them are loaded. */
export function actorOmissions(coverage: Squad['coverage']): string {
  if (coverage.actors === 'complete') return '';
  return coverage.omittedActors === undefined ? 'more may exist' : coverage.omittedActors + ' more not loaded';
}

/**
 * What a person calls each provider. T3 names providers by their driver's identifier, and shows these names for
 * them in its own screens (`PROVIDER_DISPLAY_NAMES` in its contracts). An identifier it does not list stands as it is.
 */
export const providerNames: Readonly<Record<string, string>> = {
  acpRegistry: 'ACP Registry', antigravity: 'Antigravity', claudeAgent: 'Claude', codex: 'Codex', cursor: 'Grok Build',
  fx: 'fx', githubCopilot: 'GitHub Copilot', grok: 'Grok Build (legacy ACP)', kiro: 'Kiro', muse: 'Muse Code',
  opencode: 'OpenCode', pi: 'Pi',
};
export const providerName = (provider: string): string => providerNames[provider] ?? provider;

// The host's opaque generation changes when a project ID gets a new root or incarnation.
export type TravelPlace = { readonly id: string; readonly label: string; readonly group: string; readonly generation?: string;
  /** A checkout inside a project: the place whose files hold its entrance, and the entrance's path there. */
  readonly within?: string; readonly path?: string;
  /** The project it belongs to, however deeply it is nested. */
  readonly project?: string;
  /** The address its own survey reports. */
  readonly checkoutId?: string;
  readonly closed?: ClosedMember };
/** Why a checkout inside a project cannot be entered. */
export type ClosedMember = 'missing' | 'outside' | 'not-initialised' | 'unproven' | 'worktree' | 'unreadable' | 'limit' | 'bare' | 'not-listed';
/** A revision identifies one roster of one project. Only `ready` and `unchanged` prove that the agents are live. */
export type RegionSquad = { readonly state: 'ready'; readonly revision: number; readonly squad: Squad } |
  { readonly state: 'unchanged' | 'waiting' | 'unavailable' | 'denied' };
type LocatedGate = NonNullable<Awaited<ReturnType<typeof import('./village/threadTravel.ts').locateStreet>>> & { gate: FileGate };
export interface ProjectTravel {
  /**
   * Where the host remembers a project's land. Every device reads the same claim.
   * `more` reports that a verified page did not fit.
   */
  readonly readLand?: (id: string, query: { readonly more?: boolean }, signal: AbortSignal) => Promise<LandClaim>;
  readonly walkPicker?: (walk: (place: TravelPlace, destination?: LocatedGate) => void,
    home: RepositorySurvey | undefined, location: Pick<MapQuery, 'directory' | 'offset'>) => ReactNode;
  readonly regionPlaces?: (id: string) => NonNullable<ProjectWork['readPlaces']>;
  readonly readRegionGraph?: (id: string, query: GraphQuery, signal: AbortSignal) => Promise<RepositoryGraph>;
  readonly readRegion?: (id: string, query: MapQuery, signal: AbortSignal) => Promise<RepositorySurvey>;
  /** Reads another project's agents through that project's own authorization. */
  readonly readRegionSquad?: (id: string, knownRevision: number | undefined, signal: AbortSignal) => Promise<RegionSquad>;
  /** Opens another listed project's file over the world. Absent when the host cannot. */
  readonly openSource?: (projectId: string, actor: Actor, path: string) => Promise<void>;
  /** Opens a request over the world, also one that another listed project owns. */
  readonly openRequest?: (owner: RequestOwner) => Promise<void>;
  readonly title: string;
  readonly picker: ReactNode;
  readonly places?: readonly TravelPlace[];
  readonly currentId?: string;
  /** The host is naming its projects afresh. These places are still the last ones, and their streets go on under the new names. */
  readonly settling?: boolean;
  readonly visit?: (id: string) => void;
  /** The trip that the user made to the current project, a new one each time. Absent when the host moved the world by itself. */
  readonly visited?: object;
}

export interface SquadViewProps {
  readonly model: Squad;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly returnToRequest?: RequestOwner;
  readonly projectWork?: ProjectWork;
  readonly renderEvidence?: (actor: Actor) => ReactNode;
  readonly onInspectFile?: (actor: Actor, path: string) => void;
  readonly onOpenRequest?: (owner: RequestOwner) => Promise<void>;
  readonly projectTravel?: ProjectTravel | undefined;
}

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
    const suffixes = new Map<string, number>();
    const records = group.map(actor => {
      const parts = sessionIdOf(actor)?.split('.') ?? [];
      const suffix = parts.slice(-8).map((_, index) => parts.slice(-index - 1).join('.'));
      for (const key of suffix) suffixes.set(key, (suffixes.get(key) ?? 0) + 1);
      return { actor, suffix };
    });
    for (const { actor, suffix } of records) {
      if (!suffix.length) continue;
      const label = suffix.find(key => suffixes.get(key) === 1);
      discriminators.set(actor.id, label ?? `${providerName(actor.provider)} · ${sessionIdOf(actor)}`);
    }
  }
  return discriminators;
}

export function actorLabel(actor: Actor, discriminators: ReadonlyMap<string, string>): string {
  const discriminator = discriminators.get(actor.id);
  return discriminator === undefined ? actor.name : `${actor.name} · ${discriminator}`;
}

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

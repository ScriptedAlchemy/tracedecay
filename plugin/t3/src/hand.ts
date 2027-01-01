import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';

/** The project whose world is shown. */
export type Place = { readonly environmentId: string; readonly projectId: string };
/** Names a thread. It carries no capability. */
export type HandThread = { readonly threadId: string; readonly projectId: string };
/** What T3 lets this release do for one thread. Its scope names that thread. */
export type ThreadTools = Pick<WorkspacePanelProps, 'scope' | 'activity' | 'actions' | 'followFile' | 'operatorPresence' | 'operatorActivity'>;

/** How the surface stands to the thread that the user holds. Only a thread at home brings its tools. */
export type Standing =
  | { readonly at: 'project' }
  | { readonly at: 'home'; readonly tools: ThreadTools }
  | { readonly at: 'visit'; readonly thread: HandThread };

/** Whether this stay in the place has read its roster. */
export type RosterRead = 'unread' | 'read' | 'refused';

/** The thread in hand. Its tools exist only in `here`. */
export type Hand =
  | { readonly at: 'none' }
  | { readonly at: 'here'; readonly thread: HandThread; readonly tools: ThreadTools }
  /** The user visits another project. The thread's tools wait. */
  | { readonly at: 'elsewhere'; readonly thread: HandThread }
  /** Back in the thread's project, whose roster this stay has not read yet. */
  | { readonly at: 'returning'; readonly thread: HandThread };

/**
 * Where the hand is next. A thread that never left is here at once. After a visit its tools wait until this
 * stay has read the roster, because the project can have changed or closed meanwhile.
 */
export function nextHand(before: Hand['at'], standing: Standing['at'], roster: RosterRead): Hand['at'] {
  if (standing === 'project') return 'none';
  if (standing === 'visit') return 'elsewhere';
  const away = before === 'elsewhere' || before === 'returning';
  return away && roster !== 'read' ? 'returning' : 'here';
}

export function handOf(before: Hand['at'], standing: Standing, roster: RosterRead): Hand {
  const at = nextHand(before, standing.at, roster);
  if (standing.at === 'project') return { at: 'none' };
  if (standing.at === 'visit') return { at: 'elsewhere', thread: standing.thread };
  const { tools } = standing;
  return at === 'here' ? { at, thread: tools.scope, tools } : { at: 'returning', thread: tools.scope };
}

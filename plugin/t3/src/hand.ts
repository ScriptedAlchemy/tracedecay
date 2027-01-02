import type { ScreenViewHand, ScreenViewThread, ScreenViewThreadTools } from '@t3tools/plugin-api/ui';

/** Whether this stay in the place has read its roster. */
export type RosterRead = 'unread' | 'read' | 'refused';

/** The thread in hand. Its tools exist only in `here`. */
export type Hand =
  | { readonly at: 'none' }
  | { readonly at: 'here'; readonly thread: ScreenViewThread; readonly tools: ScreenViewThreadTools }
  /** The user visits another project, or is on the way back from one. The thread's tools wait. */
  | { readonly at: 'elsewhere'; readonly thread: ScreenViewThread }
  /** Back in the thread's project, whose roster this stay has not read yet. */
  | { readonly at: 'returning'; readonly thread: ScreenViewThread };

/**
 * Where the hand is next. T3 says `returning` until the world stands in the thread's project again, which is
 * still a visit here. A thread that never left is here at once. After a visit its tools wait until this stay
 * has read the roster, because the project can have changed or closed meanwhile.
 */
export function nextHand(before: Hand['at'], held: ScreenViewHand['at'], roster: RosterRead): Hand['at'] {
  if (held === 'none') return 'none';
  if (held !== 'here') return 'elsewhere';
  const away = before === 'elsewhere' || before === 'returning';
  return away && roster !== 'read' ? 'returning' : 'here';
}

export function handOf(before: Hand['at'], held: ScreenViewHand, roster: RosterRead): Hand {
  const at = nextHand(before, held.at, roster);
  if (held.at === 'none') return { at: 'none' };
  const { thread } = held;
  if (held.at !== 'here') return { at: 'elsewhere', thread };
  return at === 'here' ? { at, thread, tools: held.tools } : { at: 'returning', thread };
}

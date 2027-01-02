// scout.ts and recall/context.ts select with the rules of recall/scout.ts. Enumerate ordered file-change pages of up to three
// items, including a tie superseded by a unique later edit. Times are
// milliseconds relative to the user message. An ineligible latest edit blocks
// selection instead of exposing an older decision.
import { delegatedNothing, latestScoutItem, recentScoutEdit, wholePage } from '../src/recall/scout.ts';

type Edit = { updated: number; completed: number; owned: boolean };
type Coverage = 'complete' | 'more' | 'child' | 'moved';
let items: Edit[] = [];
let selected = -1;
let checked = false;
let now = 0;
let coverage: Coverage = 'complete';

export function append(updated: -1 | 0 | 1, owned: boolean) {
  if (checked || items.length === 3) return;
  items = [...items, { updated, owned, completed: updated - 1 }];
}

export function resolve(page: Coverage, elapsed: 0 | 1799998 | 1799999 | 1800000) {
  if (checked) return;
  checked = true;
  coverage = page;
  now = elapsed;
  const whole = { completeness: 'complete', nextCursor: null };
  if (page === 'moved' || !delegatedNothing({ ...whole, items: page === 'child' ? ['subagent'] : [] })) return;
  if (!wholePage(page === 'more' ? { completeness: 'more', nextCursor: 'next', items } : { ...whole, items })) return;
  const latest = latestScoutItem(items.map((edit, index) => ({ ...edit, index })), item => item.updated, 0,
    (item): item is typeof item => item.owned);
  if (!latest) return;
  if (!recentScoutEdit(latest.completed, 0, now)) return;
  selected = latest.index;
}

// Specification by strict dominance over the entire page, with an
// absolute expiry instant. Independent of how the latest edit is found.
const qualifies = (edit: Edit, index: number) => edit.owned && edit.updated <= 0 &&
  edit.completed + 1_800_000 > now && items.every((other, i) => i === index || other.updated < edit.updated);
export const uniqueCurrentEdit = () => selected < 0 ||
  (coverage === 'complete' && qualifies(items[selected]!, selected));
export const neverLoseEligibleEdit = () =>
  !checked || coverage !== 'complete' || selected >= 0 || !items.some(qualifies);

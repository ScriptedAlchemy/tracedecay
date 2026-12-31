// What a reader's generation records after a question. The generation is shared by every later question, so its
// selector must describe the files that generation holds. A code question refreshes it, and a code walk records its
// rounds so the next question about the same declaration can resume it. The impact tool answers one question with a
// walk of its own: it changes the record only of a generation it indexed itself.

export type WalkSource = 'code' | 'tool' | 'none';

export function recordedSelector<Selector>(walked: Selector, source: WalkSource, indexed: boolean): Selector | undefined {
  return source === 'tool' && !indexed ? undefined : walked;
}

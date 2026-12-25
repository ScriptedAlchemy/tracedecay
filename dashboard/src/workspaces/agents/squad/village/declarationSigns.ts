import type { FileView } from './program.ts';

type Declaration = FileView['definitions'][number];
const graphemes = typeof Intl.Segmenter === 'function' && new Intl.Segmenter();
export const letters = (text: string) => graphemes ? Array.from(graphemes.segment(text), part => part.segment) : [...text];

export function fit(name: string, limit: number) {
  const chars = letters(name);
  if (limit < 3) return chars.slice(0, Math.max(0, limit)).join('');
  const tail = Math.floor(limit / 3);
  return chars.length <= limit ? name : chars.slice(0, limit - tail - 1).join('') + '…' + chars.slice(-tail).join('');
}

function title({ name, kind, line, owner }: Declaration, detail: 'name' | 'owner' | 'line', suffix = '') {
  const callback = kind === 'callback';
  const short = callback ? name.replace(/^<callback (.+)>$/, '$1') : name;
  const label = detail !== 'name' && owner ? owner + '.' + short : short;
  const location = (callback || detail === 'line' ? ' · L' + line : '') + suffix;
  return fit(label, 22 - location.length) + location;
}

export function declarationSign(definition: Declaration) {
  return definition.kind === 'callback' ? title(definition, 'name') : definition.name;
}

export function floorSigns(shown: FileView['definitions']) {
  // Compare what fits on the plaque. A long owner can hide the same letters
  // that distinguish two methods, and overloads can even share a source line.
  let labels = shown.map(item => title(item, 'name'));
  function repeated(label: string) {
    return labels.filter(text => text.normalize() === label.normalize()).length > 1;
  }
  for (const detail of ['owner', 'line'] as const) {
    labels = labels.map((label, i) => repeated(label) ? title(shown[i]!, detail) : label);
  }
  const taken = new Set(labels.map(text => text.normalize()));
  return labels.map((label, i) => {
    if (!repeated(label)) return label;
    let number = 1;
    let choice = label;
    while (taken.has(choice.normalize())) choice = title(shown[i]!, 'line', ' #' + number++);
    taken.add(choice.normalize());
    return choice;
  });
}

export type LabelBox = { left: number; bottom: number; width: number; height: number };
const gap = 2;
const covers = (a: LabelBox, b: LabelBox) => a.left < b.left + b.width && b.left < a.left + a.width &&
  a.bottom > b.bottom - b.height && a.bottom - a.height < b.bottom;

/**
 * How many pixels each label must rise so that none covers another or a panel. The lowest one on the screen stays in
 * place. A label that would have to climb more than its own height out of a panel has no value and is not drawn.
 */
export function labelRises(boxes: readonly LabelBox[], panels: readonly LabelBox[] = []): (number | undefined)[] {
  const rises: (number | undefined)[] = boxes.map(() => undefined), placed: LabelBox[] = [];
  for (const { box, i } of boxes.map((box, i) => ({ box, i })).sort((a, b) => b.box.bottom - a.box.bottom)) {
    const label = { ...box };
    for (;;) {
      const panel = panels.find(other => covers(label, other)), under = panel ?? placed.find(other => covers(label, other));
      if (!under) {
        rises[i] = box.bottom - label.bottom;
        placed.push(label);
        break;
      }
      const above = under.bottom - under.height - gap;
      if (above < label.height || (panel && label.bottom - above > label.height)) break;
      label.bottom = above;
    }
  }
  return rises;
}

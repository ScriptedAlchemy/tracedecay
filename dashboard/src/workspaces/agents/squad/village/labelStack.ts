export type LabelBox = { left: number; bottom: number; width: number; height: number };
const gap = 2;

/** How many pixels each label must rise so that none covers another. The lowest one on the screen stays in place. */
export function labelRises(boxes: readonly LabelBox[]): number[] {
  const rises = boxes.map(() => 0), placed: LabelBox[] = [];
  for (const { box, i } of boxes.map((box, i) => ({ box, i })).sort((a, b) => b.box.bottom - a.box.bottom)) {
    const { left, width, height } = box;
    let bottom = box.bottom;
    for (;;) {
      const under = placed.find(other => left < other.left + other.width && other.left < left + width &&
        bottom > other.bottom - other.height && bottom - height < other.bottom);
      if (!under) break;
      bottom = under.bottom - under.height - gap;
    }
    rises[i] = box.bottom - bottom;
    placed.push({ ...box, bottom });
  }
  return rises;
}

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

/** Try the nearest free spot beside a crowded stack before dropping a name. */
export function placeLabels(boxes: readonly LabelBox[], panels: readonly LabelBox[], width: number, height: number, player: number) {
  const rises = labelRises(boxes, panels);
  const positions = boxes.map((box, i) => {
    const rise = rises[i];
    // A tall stack can put the player far above their figure. Try the sides too.
    if (rise === undefined || box.bottom - rise < box.height || (i === player && rise > box.height)) return undefined;
    return { ...box, bottom: box.bottom - rise };
  });
  const occupied = [...panels, ...positions.filter(box => box !== undefined)];
  const missing = boxes.map((_, i) => i).filter(i => !positions[i]);
  // Give the player first choice of any remaining space.
  for (const i of missing.sort((a, b) => Number(b === player) - Number(a === player))) {
    const box = boxes[i]!;
    const lefts = [box.left], bottoms = [Math.max(box.height, box.bottom)];
    for (const other of occupied) {
      lefts.push(other.left - box.width - gap, other.left + other.width + gap);
      bottoms.push(other.bottom - other.height - gap, other.bottom + box.height + gap);
    }
    // A resident's label must still be near its owner, even when the player needs more room.
    let distance = i === player ? Infinity : Math.max(box.width, box.height) + gap;
    for (const left of lefts) {
      if (left < 0 || left + box.width > width || Math.abs(left - box.left) > distance) continue;
      for (const bottom of bottoms) {
        if (bottom < box.height || bottom > height) continue;
        // Prefer the sides to covering the figure below its name.
        const travel = Math.hypot(left - box.left, (bottom - box.bottom) * (bottom > box.bottom ? 2 : 1));
        if (travel > distance) continue;
        const candidate = { ...box, left, bottom };
        if (occupied.some(other => covers(candidate, other))) continue;
        positions[i] = candidate;
        distance = travel;
      }
    }
    if (positions[i]) occupied.push(positions[i]);
  }
  return positions;
}

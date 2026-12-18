import type * as T from 'three';
import { group } from './models.ts';
import { creature } from './creatures.ts';
import { traveller } from './operator.ts';

// Both presentations use the same tailored models and articulated rigs. A
// separate scale parent keeps the spring street's metre-sized actors and its
// label/route coordinates stable when the detailed figure changes costume.
export function springTraveller(parent: T.Group) {
  const actor = group(parent);
  actor.name = 'actor';
  const figure = traveller(actor);
  figure.root.scale.setScalar(0.49);
  return { actor, step: figure.step, action: figure.action, height: 1.04 };
}

export function springKeeper(parent: T.Group, kind: 'fox' | 'rabbit') {
  const root = group(parent);
  root.name = kind;
  const figure = creature(kind === 'fox' ? 0 : 2, 11);
  figure.root.scale.setScalar(kind === 'fox' ? 0.43 : 0.365);
  figure.pose(0, false, false, false, false, kind === 'rabbit');
  root.add(figure.root);
  return root;
}

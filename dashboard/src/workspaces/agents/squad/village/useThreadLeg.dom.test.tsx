import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { ProjectWork } from '../model.ts';
import { beginVisit, passage } from './threadTravel.ts';
import { useThreadLeg } from './useThreadLeg.ts';

const session = {};
const hold = (actor: string, handed = true): ProjectWork =>
  ({ currentActorId: actor, journey: beginVisit(session, 'env', 'app', actor, passage(), handed).journey });

it.each<[string, (ProjectWork | undefined)[], number[]]>([
  ['each thread taken in hand', [hold('a'), hold('b'), hold('a')], [0, 1, 2]],
  ['a thread taken where there was none, and put down again', [{}, hold('a'), {}], [0, 1, 2]],
  ['no thread when late follow data reaches a world without one', [{}, hold('a', false)], [0, 0]],
  ['the same thread once over its first roster', [{ arriving: true, currentActorId: 'a' }, hold('a'), hold('b')], [0, 0, 1]],
  ['a thread replaced before its first roster', [{ arriving: true, currentActorId: 'a' }, { arriving: true, currentActorId: 'b' }, hold('b')], [0, 1, 1]],
])('counts %s', (_, renders, legs) => {
  const { result, rerender } = renderHook(({ work }) => useThreadLeg(work), { initialProps: { work: renders[0] } });
  const seen = [result.current];
  for (const work of renders.slice(1)) {
    rerender({ work });
    seen.push(result.current);
  }
  expect(seen).toEqual(legs);
});

it('counts nothing while a roster withholds the journey of a thread that is still named', () => {
  const held = hold('a');
  const { result, rerender } = renderHook(({ work }) => useThreadLeg(work), { initialProps: { work: held } });
  rerender({ work: { currentActorId: 'a' } });
  rerender({ work: held });
  expect(result.current).toBe(0);
});

import { useState } from 'react';
import type { ProjectWork } from '../model.ts';

/**
 * Counts the threads that one mounted world has been handed. With each new one, everything held for the last
 * thread starts again, while the scene, the walker and the lens go on. A roster can take the journey away and
 * give it back, which changes nothing while the thread is still named. The first roster only brings the journey
 * of a thread that was named before it.
 */
export function useThreadLeg(work: ProjectWork | undefined) {
  const actor = work?.currentActorId;
  const arriving = !!work?.arriving;
  const [held, hold] = useState({ journey: work?.journey, actor, arriving, leg: 0 });
  const journey = work?.journey ?? (arriving || actor !== undefined ? held.journey : undefined);
  if (journey === held.journey && actor === held.actor && arriving === held.arriving) return held.leg;
  // Follow data that arrives late for a world without a thread is not a thread that someone took in hand.
  const handed = journey !== held.journey && (held.journey !== undefined || !!journey?.switched);
  const changed = arriving ? actor !== held.actor : !held.arriving && handed;
  const leg = held.leg + Number(changed);
  hold({ journey, actor, arriving, leg });
  return leg;
}

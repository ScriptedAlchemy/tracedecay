import { useState } from 'react';

const key = 'tracedecay.world.welcomed';

function welcomed() {
  try {
    return window.localStorage.getItem(key) !== null;
  } catch {
    // Without storage the hint cannot be put away for good, so it is not shown at all.
    return true;
  }
}

/**
 * One line for someone's first time in the world: how to move, and what the buildings and gates are.
 * It goes when it is dismissed and does not come back.
 */
export function FirstVisit({ onFoot }: { onFoot: boolean }) {
  const [shown, setShown] = useState(() => !welcomed());
  if (!shown) return null;
  return <p className="td-town-hello" role="note">
    <span>
      {onFoot ? 'Walk with the arrow keys, and drag to look around.' : 'Drag to move the map, and scroll to zoom.'}
      {' '}Each building is a file, and each gate leads into a folder.
    </span>
    <button type="button" onClick={() => {
      try {
        window.localStorage.setItem(key, '1');
      } catch {
        // It stays away for this visit at least.
      }
      setShown(false);
    }}>Got it</button>
  </p>;
}

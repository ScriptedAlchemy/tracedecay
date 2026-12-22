import { useCallback, useState } from 'react';

type Next<T> = T | ((current: T) => T);

/**
 * State read from one project. A render for another scope starts again from `begin`, before anything
 * of the last scope is drawn. Each stay is new, so a setter kept from an earlier one writes nothing,
 * even after a return to the same project.
 */
export function useScopedState<T>(scope: string, begin: (before?: T) => T) {
  const [state, save] = useState(() => ({ scope, stay: {}, value: begin() }));
  let held = state;
  if (state.scope !== scope) {
    held = { scope, stay: {}, value: begin(state.value) };
    save(held);
  }
  const { stay } = held;
  const set = useCallback((next: Next<T>) => save(current => {
    if (current.stay !== stay) return current;
    const value = typeof next === 'function' ? (next as (current: T) => T)(current.value) : next;
    return Object.is(value, current.value) ? current : { ...current, value };
  }), [stay]);
  return [held.value, set] as const;
}

/** A ref that starts again with its scope. A callback kept from an earlier stay holds the old ref. */
export function useScopedRef<T>(scope: string, begin: () => T) {
  const [ref] = useScopedState(scope, () => ({ current: begin() }));
  return ref;
}

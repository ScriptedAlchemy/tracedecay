import ts from 'typescript-compiler';
import { unwrap } from './flow.mjs';

// What a framework's own export holds, by the module that exports it. The
// number is the argument that lists dependencies, when there is one.
const react = {
  useState: ['state'], useReducer: ['state'], useSyncExternalStore: ['state'], useOptimistic: ['state'], useActionState: ['state'],
  useRef: ['ref'], useEffect: ['effect', 1], useLayoutEffect: ['effect', 1], useInsertionEffect: ['effect', 1],
  useImperativeHandle: ['effect', 2], useContext: ['context'], createContext: ['context'],
  useMemo: ['memo', 1], useCallback: ['memo', 1], memo: ['memo'],
};
const signals = { signal: ['state'], useSignal: ['state'], computed: ['memo'], useComputed: ['memo'], effect: ['effect'], useSignalEffect: ['effect'] };
const holders = new Map(Object.entries({
  react, 'preact/hooks': react, 'preact/compat': react, preact: { createContext: ['context'] },
  '@preact/signals': signals, '@preact/signals-react': signals, '@preact/signals-core': signals,
  vue: { ref: ['state'], shallowRef: ['state'], reactive: ['state'], shallowReactive: ['state'], computed: ['memo'],
    watch: ['effect', 0], watchEffect: ['effect'], watchPostEffect: ['effect'], provide: ['context'], inject: ['context'] },
  'solid-js': { createSignal: ['state'], createEffect: ['effect'], createMemo: ['memo'], createContext: ['context'], useContext: ['context'] },
  'svelte/store': { writable: ['state'], readable: ['state'], derived: ['memo', 0] },
}).map(([module, names]) => [module, new Map(Object.entries(names))]));
const hookRoles = new Set(['state', 'ref', 'effect', 'context', 'memo', 'custom']);
const shown = 24;

function exportedName(callee, checker) {
  const member = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee : undefined;
  const declaration = checker.getSymbolAtLocation(member ? member.expression : callee)?.declarations?.[0];
  if (!declaration) return;
  // `import React from 'react'` and `import * as React` both carry the exports as members.
  if (member) return ts.isNamespaceImport(declaration) || ts.isImportClause(declaration) ? member.name.text : undefined;
  return ts.isImportSpecifier(declaration) ? (declaration.propertyName ?? declaration.name).text : undefined;
}

function dependencyList(argument) {
  if (!argument) return 'always';
  const list = unwrap(argument);
  if (!ts.isArrayLiteralExpression(list) || list.elements.length > shown || list.elements.some(ts.isSpreadElement)) return 'dynamic';
  return list.elements.map(element => element.getText());
}

/** The state a call holds, from the module its callee was imported from. */
export function heldState(node, externalModule, checker) {
  const names = ts.isCallExpression(node) && holders.get(externalModule);
  const entry = names && names.get(exportedName(unwrap(node.expression), checker));
  if (!entry) return;
  const [role, position] = entry;
  return { role, ...(position !== undefined && { dependencies: dependencyList(node.arguments[position]) }) };
}

/**
 * React and Vue name custom hooks `use…`. The name alone proves nothing, so the
 * call must resolve to a body that itself reaches a known holder.
 */
export function markCustomHooks(definitions) {
  const callers = new Map();
  const ready = [];
  for (const definition of definitions) {
    for (const { operations } of definition.blocks) for (const operation of operations) {
      if (operation.kind !== 'call') continue;
      if (hookRoles.has(operation.role)) ready.push(definition);
      else if (operation.binding === 'resolved')
        callers.set(operation.target, (callers.get(operation.target) ?? new Set()).add({ definition, operation }));
    }
  }
  const holding = new Set(ready);
  for (const definition of holding) {
    if (!/^use[A-Z0-9]/.test(definition.name)) continue;
    for (const caller of callers.get(definition.id) ?? []) {
      caller.operation.role = 'custom';
      holding.add(caller.definition);
    }
  }
}

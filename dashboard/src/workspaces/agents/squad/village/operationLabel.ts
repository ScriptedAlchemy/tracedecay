import type { Operation } from './program.ts';

export type BenchOperation = Pick<Operation, 'id' | 'kind' | 'binding' | 'reference' | 'role' | 'dependencies'> &
  Partial<Pick<Operation, 'text' | 'line'>>;

// State holders reuse the shop's machines. The caption and the machine together
// tell them from an ordinary call.
const stations: Record<NonNullable<Operation['role']>, readonly [string, Operation['kind']]> = {
  state: ['State', 'write'], ref: ['Ref', 'read'], effect: ['Effect', 'await'], context: ['Context', 'input'],
  memo: ['Memo', 'closure'], custom: ['Hook', 'call'], lock: ['Lock', 'throw'], channel: ['Channel', 'call'],
  task: ['Task', 'loop'], deferred: ['Deferred', 'await'],
};

/** What a station is called, and the machine that stands on it. */
export function station({ kind, role, reference }: BenchOperation) {
  if (role) {
    const [name, machine] = stations[role];
    // A receive or send keeps its own machine. Only a call is recast.
    return { name, machine: kind === 'call' ? machine : kind };
  }
  const local = reference === 'local' && (kind === 'read' || kind === 'write');
  return { name: (local ? 'Local ' : '') + kind, machine: kind };
}

/** The short sign over a station in the file's house. */
export function stationSign(operation: Operation) {
  return (operation.role ? station(operation).name.toLowerCase() : operation.kind) + ' · L' + operation.line;
}

/** When a hook runs again, as its source states it. */
export function rerun({ dependencies }: BenchOperation) {
  if (!dependencies) return;
  if (dependencies === 'always') return 'every pass';
  if (dependencies === 'dynamic') return 'unread list';
  return dependencies.length ? 'on ' + shorten(dependencies.join(', '), 18) : 'once';
}

export function shorten(name: string, limit: number) {
  const letters = Array.from(name);
  if (letters.length <= limit) return name;
  return letters.slice(0, limit - 5).join('') + '…' + letters.slice(-4).join('');
}

// Source spans can include defaults, arguments, comments and entire function bodies.
// Only print validated paths and operators. The inspector owns the source span.
const identifier = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;

function path(value: string) {
  return value.split('.').every(part => identifier.test(part));
}

const opaque = /['"`\[\]{}]|\/[/*]/u;

// Keep the comparison visible even if a qualified operand needs abbreviating.
function expression(text: string) {
  if (opaque.test(text)) return;
  const compact = text.replace(/\([^()]*\)/g, '()');
  const parts = compact.split(/\s*(===?|!==?|<=?|>=?|\|\||&&|\?\?|[-+*/%])\s*/);
  if (parts.length < 3) return;
  const operand = (value: string) => {
    if (/^\d+(\.\d+)?$/.test(value)) return '…';
    if (path(value.replace(/^!+/, '').replace(/\(\)$/, ''))) return value;
  };
  const left = operand(parts[0]!), right = operand(parts[2]!);
  if (!left || !right || (left === '…' && right === '…')) return;
  const suffix = parts.length > 3 ? ' …' : '';
  const available = 17 - parts[1]!.length - suffix.length;
  const leftWidth = Math.max(6, available - right.length);
  const rightWidth = available - Math.min(leftWidth, left.length);
  return shorten(left, leftWidth) + ' ' + parts[1] + ' ' + shorten(right, rightWidth) + suffix;
}

export function subject({ kind, text }: BenchOperation) {
  if (!text || text.length > 512 || kind === 'unknown') return;
  let name = text.trim().replace(/;$/, '').trimEnd();
  switch (kind) {
    case 'input':
      name = name.replace(/^\.\.\./, '').split(/[?:=]/, 1)[0]!.trimEnd();
      break;
    case 'write':
      name = name.replace(/^(?:delete\s+|\+\+|--)/, '').replace(/(?:\+\+|--)$/, '')
        .split(/\s*(?::|[-+*/%&|^]?=)/, 1)[0]!;
      break;
    case 'return':
    case 'throw':
    case 'await':
      name = name.replace(/^(?:return|throw|await)\s+/, '');
      if (name === kind) return;
      break;
    case 'closure':
      name = name.match(/^(?:async\s+)?function\s+([^\s(]+)\s*\(/)?.[1] ?? '';
      break;
    case 'loop':
      if (opaque.test(name)) return;
      name = name.match(/^while\s*\(\s*(.*?)\s*\)$/s)?.[1] ??
        name.match(/^for\s*\([^;]*;\s*([^;]*?)\s*;[^;]*\)$/s)?.[1] ?? name;
      break;
  }
  const negation = name.match(/^!+/)?.[0] ?? '';
  name = name.slice(negation.length);
  // For a call the analyzer already identified the span, including nested
  // arguments. Other operations can instead be compound expressions.
  const callee = kind === 'call' ? name.match(/^(?:new\s+)?([^\s(]+)\s*\(.*\)$/s)?.[1] :
    name.match(/^(?:new\s+)?([^\s(]+)\s*\([^()]*\)$/)?.[1];
  if (kind === 'call' && !callee) return;
  const value = callee ?? name;
  if (path(value)) return shorten(negation + value, 14);
  if (kind === 'operation' || kind === 'branch' || kind === 'loop' || kind === 'return')
    return expression(negation + name);
}

import { stretch } from './syntaxFlow.mjs';

// What each grammar's nodes do, in evaluation order. A node without a handler
// is drawn as an explicit unknown, so a grammar update cannot drop code.

const set = words => new Set(words.split(' '));
const nothing = (_f, _node, at) => at;
const only = (f, node, at, context) => f.visit(node.children[0], at, context);
const whole = (f, node, at) => { f.emit(at, 'operation', node); return at; };
const parts = (f, node, at, context) => f.compose(at, node, node.children, context);
const inOrder = (f, node, at, context) => f.all(node.children, at, context);
const read = (f, node, at) => { f.emit(at, 'read', node); return at; };

function table(...groups) {
  return Object.fromEntries(groups.flatMap(([kinds, handler]) => kinds.split(' ').map(kind => [kind, handler])));
}

function* within(node, kinds, skip = () => false) {
  if (kinds.has(node.kind)) yield node.text;
  else for (const child of node.children) if (!skip(child)) yield* within(child, kinds, skip);
}

const leave = kind => (f, node, at, context) => {
  at = f.all(node.children, at, context);
  return at && f.exitsFrom(at, node, kind, context);
};

// A long value has its own operations. Its binding then names only the target.
const upTo = (node, value) => value && node.text.includes('\n') ? value.start : node.end;

/* Rust */

const rustItems = 'function_item function_signature_item struct_item enum_item union_item impl_item trait_item mod_item ' +
  'use_declaration type_item const_item static_item macro_definition extern_crate_declaration foreign_mod_item ' +
  'associated_type attribute_item inner_attribute_item empty_statement label';
const rustItemKinds = set(rustItems);
const diverging = set('panic unreachable todo unimplemented');
const standardMacros = set('format format_args print println eprint eprintln write writeln vec assert assert_eq assert_ne ' +
  'debug_assert debug_assert_eq debug_assert_ne matches dbg concat stringify env option_env include_str include_bytes ' +
  'line column file module_path cfg');

const rustPatternType = child => child.field === 'type' || child.field === 'condition' || child.kind === 'scoped_identifier' ||
  child.kind === 'field_identifier';
function* rustPattern(node) {
  if (!node) return;
  // An uppercase pattern names a constant or variant to compare with.
  for (const name of within(node, set('identifier shorthand_field_identifier'), rustPatternType))
    if (!/^[A-Z]/.test(name)) yield name;
}

function rustUse(node, prefix, found) {
  if (!node) return;
  const join = part => prefix ? prefix + '::' + part : part;
  const keep = (name, path) => found.set(name, { path, module: path.split('::').slice(0, -1).join('::') || path });
  switch (node.kind) {
    case 'identifier': case 'self': case 'crate': case 'super': {
      const path = node.kind === 'self' && prefix ? prefix : join(node.text);
      keep(path.split('::').at(-1), path);
      break;
    }
    case 'scoped_identifier': keep(node.child('name').text, join(node.text)); break;
    case 'use_as_clause': keep(node.child('alias').text, join(node.child('path').text)); break;
    case 'scoped_use_list': rustUse(node.child('list'), node.child('path') ? join(node.child('path').text) : prefix, found); break;
    case 'use_list': for (const child of node.children) rustUse(child, prefix, found); break;
  }
}

/** The branch a condition takes, binding any pattern on the way in. */
function rustCondition(f, node, at, context, last = here => f.fork(here, node)) {
  if (node.kind === 'let_chain') {
    const exits = [], links = node.children;
    for (const [i, link] of links.entries()) {
      const [yes, no] = rustCondition(f, link, at, context, i === links.length - 1 ? last : undefined);
      exits.push(no);
      at = yes;
      if (!at) break;
    }
    return [at, f.merge(...exits)];
  }
  if (node.kind !== 'let_condition') {
    at = f.visit(node, at, context);
    return at ? last(at) : [null, null];
  }
  at = f.visit(node.child('value'), at, context);
  if (!at) return [null, null];
  const [yes, no] = last(at);
  return [rustBind(f, yes, node.child('pattern')), no];
}

function rustBind(f, at, pattern) {
  return pattern && !rustPattern(pattern).next().done ? f.write(at, pattern, pattern) : at;
}

/** The value a body or an arm hands back, returned where it is produced. */
function rustTail(f, node, at, context) {
  if (!at) return at;
  if (f.isRoom(node)) at = f.visit(node, at, context);
  else if (node.kind === 'block') return rustBlock(f, node, at, context, rustTail);
  else if (node.kind === 'unsafe_block') return rustTail(f, node.children[0], at, context);
  else if (node.kind === 'if_expression') return rustIf(f, node, at, context, rustTail);
  else if (node.kind === 'match_expression') return rustMatch(f, node, at, context, rustTail);
  else {
    at = f.visit(node, at, context);
    // These loops yield their value at a break, or nothing at all.
    if (/^(for|while|loop)_expression$/.test(node.kind) || node.kind === 'macro_invocation') return at;
  }
  return at && f.exitsFrom(at, node, 'return', context);
}

function rustBlock(f, node, at, context, tail = f.visit3) {
  const label = node.children.find(child => child.kind === 'label');
  const done = f.landing();
  if (label) context = { ...context, labels: new Map(context.labels).set(label.text, { breakTo: done }) };
  const body = node.children.filter(child => child !== label);
  for (const [i, child] of body.entries()) {
    if (!at) break;
    // The grammar wraps a trailing `if` or `match` like a statement. Only a semicolon makes it one.
    const wrapped = child.kind === 'expression_statement' && !child.text.endsWith(';');
    const value = i === body.length - 1 && (wrapped || child.kind !== 'expression_statement') &&
      child.kind !== 'let_declaration' && !rustItemKinds.has(child.kind);
    at = value ? tail(f, wrapped ? child.children[0] : child, at, context) : f.visit(child, at, context);
  }
  return label ? f.merge(at, done.reached) : at;
}

function rustIf(f, node, at, context, then = f.visit3) {
  const [yes, no] = rustCondition(f, node.child('condition'), at, context);
  const otherwise = node.child('alternative')?.children[0];
  return f.merge(then(f, node.child('consequence'), yes, context), otherwise ? then(f, otherwise, no, context) : no);
}

function rustMatch(f, node, at, context, then = f.visit3) {
  at = f.visit(node.child('value'), at, context);
  const arms = node.child('body').children.filter(child => child.kind === 'match_arm');
  return at && f.choose(at, arms.map((arm, i) => here => {
    const pattern = arm.child('pattern'), guard = pattern.child('condition');
    const last = i === arms.length - 1 && !guard;
    const shape = guard ? pattern.children[0] : pattern;
    f.emit(here, 'branch', shape);
    let entry = f.block(), next = null;
    f.edge(here, entry, 'true');
    // The compiler requires a match to be exhaustive, so its last arm has no other way out.
    if (!last) f.edge(here, next = f.block(), 'false');
    entry = rustBind(f, entry, shape);
    if (guard) {
      const [yes, no] = rustCondition(f, guard, entry, context);
      entry = yes;
      if (no) f.edge(no, next);
    }
    return { entry, next, run: from => then(f, arm.child('value'), from, context) };
  }));
}

function rustMacro(f, node, at, context) {
  const name = node.child('macro').text.replace(/^(std|core)::/, '');
  const shadowed = f.declares(name + '!') || f.imported(name);
  if (!shadowed && diverging.has(name)) return f.exitsFrom(at, node, 'throw', context);
  if (shadowed || !standardMacros.has(name)) return f.opaque(at, node, 'Macro expansion is an unresolved boundary.');
  f.limitations.add('Arguments of standard macros are shown as written. Calls and exits inside them are not expanded.');
  f.emit(at, 'unknown', node);
  return at;
}

function rustLoop(f, node, at, context) {
  const label = node.children.find(child => child.kind === 'label'), body = node.child('body');
  const marker = here => f.fork(here, node, 'loop', body.start);
  if (node.kind === 'for_expression') at = f.visit(node.child('value'), at, context);
  return f.loop(at, context, {
    label,
    test(head) {
      if (node.kind === 'while_expression') return rustCondition(f, node.child('condition'), head, context, marker);
      if (node.kind === 'loop_expression') {
        f.emit(head, 'loop', node, undefined, body.start);
        const enter = f.block();
        f.edge(head, enter);
        return [enter];
      }
      const [enter, stop] = marker(head);
      return [rustBind(f, enter, node.child('pattern')), stop];
    },
    body: (enter, inner) => f.visit(body, enter, inner),
  });
}

const rust = {
  blockScoped: true,
  ownType: 'Self',
  // These live beside functions of the same name, and no bare call can mean them.
  uncallable: set('mod_item type_item trait_item enum_item union_item'),
  transparent: set('parenthesized_expression reference_expression'),
  argumentLists: set('arguments'),
  names: set('identifier self'),
  members: set('field_expression index_expression'),
  targets: rustPattern,
  room(node) {
    const name = node.child('name'), body = node.child('body'), value = node.child('value');
    if (node.kind === 'function_item' && body) return { kind: 'function', name: name.text, at: name, body, closed: true };
    if (node.kind === 'closure_expression') return { kind: 'closure', body };
    if (node.kind === 'async_block' || node.kind === 'gen_block')
      return { kind: node.kind.replace('_', ' '), body: node.children.find(child => child.kind === 'block') };
    // A macro among the items can declare or run anything, so it gets a room that says so.
    if (node.kind === 'macro_invocation') {
      const holder = node.parent.kind === 'expression_statement' ? node.parent.parent : node.parent;
      if (/^(source_file|declaration_list)$/.test(holder.kind))
        return { kind: node.kind, name: node.child('macro').text + '!', at: node.child('macro'), body: node, closed: true };
    }
    if ((node.kind === 'const_item' || node.kind === 'static_item') && value)
      return { kind: node.kind.slice(0, -5), name: name.text, at: name, body: value, closed: true };
  },
  *binds(node) {
    if (/^(let_declaration|let_condition|parameter|for_expression)$/.test(node.kind)) yield* rustPattern(node.child('pattern'));
    if (node.kind === 'match_arm') yield* rustPattern(node.child('pattern'));
    if (node.kind === 'self_parameter') yield 'self';
    if (node.kind === 'closure_parameters')
      for (const child of node.children) if (child.kind !== 'parameter') yield* rustPattern(child);
    // An impl's or trait's items are reached through the type, never by their bare name.
    if (/^(function|const|static|struct|enum|mod|type|union|trait)_item$/.test(node.kind) &&
        !/^(impl|trait)_item$/.test(node.parent.parent?.kind)) yield node.child('name').text;
    if (node.kind === 'use_declaration' && node.parent.kind === 'block') {
      const found = new Map();
      rustUse(node.child('argument'), '', found);
      yield* found.keys();
    }
    // Macros have a namespace of their own.
    if (node.kind === 'macro_definition') yield node.child('name').text + '!';
  },
  bindsOutside: node => /_item$/.test(node.kind),
  imports(root) {
    const found = new Map();
    for (const node of root.children) if (node.kind === 'use_declaration') rustUse(node.child('argument'), '', found);
    return found;
  },
  external: path => /^(crate|self|super)\b/.test(path) ? undefined : path,
  // A path can also start at a crate without an import. Only these are certain.
  root: path => /^(std|core|alloc|tokio)$/.test(path[0]) && path.length > 1 ? { module: path.slice(0, -1).join('::'), path } : undefined,
  calleeName(node, callee = node.child('function')) {
    if (callee?.kind === 'generic_function') callee = callee.child('function');
    return callee?.child('name') ?? callee?.child('field') ?? callee;
  },
  path(node) {
    if (node.kind === 'generic_function') node = node.child('function');
    return node.kind === 'identifier' ? [node.text] :
      node.kind === 'scoped_identifier' && /^[\w:]+$/.test(node.text) ? node.text.split('::') : undefined;
  },
  holder(path) {
    const full = path.join('::').replace(/^(core|alloc)::/, 'std::');
    if (/^std::sync::atomic::Atomic\w+::new$/.test(full)) return 'state';
    const type = /^(.*)::(new|default|new_cyclic|const_new|from|with_capacity)$/.exec(full)?.[1];
    return rustHolders[full] ?? rustHolders[type];
  },
  limitations: [
    'Method calls whose receiver type is unknown stay unresolved. Trait dispatch is not enumerated.',
    'Drops at the end of a scope, panics inside called functions and cancellation of a pending await are not drawn.',
    'Conditional compilation is not evaluated. Both sides of a cfg attribute are shown.',
  ],
  enter(f, _node, at, spec) {
    const { node } = f.frame;
    if (spec.kind === 'macro_invocation') { rustMacro(f, node, at, {}); return null; }
    const parameters = node.child('parameters')?.children ?? [];
    for (const parameter of parameters) if (parameter.kind !== 'attribute_item') f.emit(at, 'input', parameter);
    if (spec.kind === 'const' || spec.kind === 'static') {
      at = f.visit(spec.body, at, {});
      if (at) f.write(at, node, node.child('name'), upTo(node, spec.body));
      return null;
    }
    return rustTail(f, spec.body, at, {});
  },
  handlers: {
    ...table(
      [rustItems, nothing],
      ['expression_statement parenthesized_expression unsafe_block const_block', only],
      ['integer_literal float_literal string_literal raw_string_literal char_literal boolean_literal unit_expression', whole],
      ['identifier self scoped_identifier', read],
      ['tuple_expression array_expression unary_expression range_expression arguments', parts],
      ['return_expression', leave('return')],
      ['for_expression while_expression loop_expression', rustLoop],
      ['macro_invocation', rustMacro],
    ),
    block: (f, node, at, context) => rustBlock(f, node, at, context),
    if_expression: (f, node, at, context) => rustIf(f, node, at, context),
    match_expression: (f, node, at, context) => rustMatch(f, node, at, context),
    generic_function: read,
    reference_expression: (f, node, at, context) => f.compose(at, node, [node.child('value')], context),
    type_cast_expression: (f, node, at, context) => f.compose(at, node, [node.child('value')], context),
    index_expression(f, node, at, context) {
      at = f.all(node.children, at, context);
      return at && read(f, node, at);
    },
    field_expression(f, node, at, context) {
      at = f.visit(node.child('value'), at, context);
      return at && read(f, node, at);
    },
    struct_expression(f, node, at, context) {
      const values = node.child('body').children.map(field => field.kind === 'field_initializer' ? field.child('value') :
        field.children.find(child => child.kind !== 'attribute_item')).filter(Boolean);
      return f.compose(at, node, values, context);
    },
    call_expression(f, node, at, context) {
      const callee = node.child('function');
      const inner = callee.kind === 'generic_function' ? callee.child('function') : callee;
      if (inner.kind === 'field_expression') at = f.visit(inner.child('value'), at, context);
      else if (inner.kind !== 'identifier' && inner.kind !== 'scoped_identifier') at = f.visit(inner, at, context);
      at = f.all(node.child('arguments').children, at, context);
      if (!at) return at;
      // The prelude's variants build a value. They run no body.
      if (/^(Ok|Err|Some)$/.test(inner.text) && !f.declares(inner.text)) return whole(f, node, at);
      return f.call(at, node, callee, context);
    },
    try_expression(f, node, at, context) {
      at = f.visit(node.children[0], at, context);
      if (!at) return at;
      f.emit(at, 'branch', node);
      const next = f.block();
      f.edge(at, next, 'resolve');
      f.edge(at, f.returned(context), 'return');
      return next;
    },
    await_expression(f, node, at, context) {
      at = f.visit(node.children[0], at, context);
      return at && f.pause(at, node);
    },
    yield_expression(f, node, at, context) {
      at = f.all(node.children, at, context);
      return at && f.pause(at, node);
    },
    binary_expression(f, node, at, context) {
      const operator = node.child('operator').kind, left = node.child('left'), right = node.child('right');
      return operator === '&&' || operator === '||' ? f.shortCircuit(at, node, left, right, operator === '&&', context) :
        f.compose(at, node, [left, right], context);
    },
    let_declaration(f, node, at, context) {
      const value = node.child('value'), otherwise = node.child('alternative'), pattern = node.child('pattern');
      at = f.visit(value, at, context);
      if (!at) return at;
      if (!value) return whole(f, node, at);
      if (!otherwise) return f.write(at, node, pattern, upTo(node, value));
      const [matched, not] = f.fork(at, node, 'branch', otherwise.start);
      return f.merge(f.write(matched, pattern, pattern), f.visit(otherwise, not, context));
    },
    assignment_expression(f, node, at, context) {
      const left = node.child('left');
      at = f.visit(node.child('right'), at, context);
      if (left.kind === 'field_expression') at = f.visit(left.child('value'), at, context);
      else if (left.kind === 'index_expression') at = f.all(left.children, at, context);
      return f.write(at, node, left);
    },
    compound_assignment_expr(f, node, at, context) {
      at = f.all([node.child('left'), node.child('right')], at, context);
      return f.write(at, node, node.child('left'));
    },
    break_expression(f, node, at, context) {
      const label = node.children.find(child => child.kind === 'label');
      at = f.all(node.children.filter(child => child !== label), at, context);
      return at && f.jump(at, node, label, 'breakTo', context);
    },
    continue_expression: (f, node, at, context) =>
      f.jump(at, node, node.children.find(child => child.kind === 'label'), 'continueTo', context),
  },
};

const rustHolders = {
  ...Object.fromEntries('std::sync::Mutex std::sync::RwLock std::sync::Condvar std::sync::Barrier tokio::sync::Mutex tokio::sync::RwLock tokio::sync::Semaphore tokio::sync::Notify parking_lot::Mutex parking_lot::RwLock'
    .split(' ').map(path => [path, 'lock'])),
  ...Object.fromEntries('std::sync::mpsc::channel std::sync::mpsc::sync_channel tokio::sync::mpsc::channel tokio::sync::mpsc::unbounded_channel tokio::sync::oneshot::channel tokio::sync::broadcast::channel tokio::sync::watch::channel crossbeam_channel::bounded crossbeam_channel::unbounded'
    .split(' ').map(path => [path, 'channel'])),
  ...Object.fromEntries('std::thread::spawn std::thread::scope tokio::spawn tokio::task::spawn tokio::task::spawn_blocking'
    .split(' ').map(path => [path, 'task'])),
  ...Object.fromEntries('std::sync::OnceLock std::sync::LazyLock std::cell::OnceCell std::cell::LazyCell'
    .split(' ').map(path => [path, 'memo'])),
  'std::cell::RefCell': 'state', 'std::cell::Cell': 'state',
};

/* Python */

function* pythonTargets(node) {
  if (!node) return;
  if (node.kind === 'identifier') yield node.text;
  else if (/^(pattern_list|tuple_pattern|list_pattern|list_splat_pattern|as_pattern_target|tuple|list|expression_list|parenthesized_expression)$/.test(node.kind))
    for (const child of node.children) yield* pythonTargets(child);
}

function* pythonCaptures(node) {
  // A dotted or called name in a pattern is compared, not bound.
  if (node.kind === 'dotted_name' && node.children.length === 1 && node.text !== '_') yield node.text;
  else for (const [i, child] of node.children.entries())
    if (!(node.kind === 'class_pattern' && i === 0) && !(node.kind === 'keyword_pattern' && i === 0)) yield* pythonCaptures(child);
  if (node.kind === 'as_pattern') yield* pythonTargets(node.child('alias'));
}

// A bare string is a docstring. It is never evaluated.
const pythonDocs = node => node.kind === 'expression_statement' && node.children.every(child => child.kind === 'string' &&
  !child.children.some(part => part.kind === 'interpolation'));

/** The names an import binds, each with the module and full path behind it. */
function* pythonImports(node) {
  if (node.kind === 'import_statement') for (const name of node.all('name')) {
    const alias = name.child('alias'), path = (alias ? name.child('name') : name).text;
    // `import a.b` binds a. Its attributes spell the rest of the path.
    const bound = alias ? path : path.split('.')[0];
    yield [alias?.text ?? bound, { path: bound, module: bound }];
  }
  if (node.kind === 'import_from_statement') for (const name of node.all('name')) {
    const alias = name.child('alias'), module = node.child('module_name').text;
    yield [(alias ?? name).text, { module, path: module + (module.endsWith('.') ? '' : '.') + (alias ? name.child('name') : name).text }];
  }
}

const pythonParameterName = node => node.kind === 'identifier' ? node : node.child('name') ?? node.children[0];

/** Assign to a target after its value: containers and subscripts run first. */
function pythonPlace(f, target, at, context) {
  if (!target || !at) return at;
  if (target.kind === 'attribute') return f.visit(target.child('object'), at, context);
  if (target.kind === 'subscript') return f.all(target.children, at, context);
  if (/pattern|tuple|list/.test(target.kind)) for (const child of target.children) at = pythonPlace(f, child, at, context);
  return at;
}

function pythonLoop(f, node, at, context, body) {
  const each = node.kind !== 'while_statement', target = node.child('left');
  const suspended = node.has('async');
  if (each) at = f.visit(node.child('right'), at, context);
  const otherwise = node.child('alternative');
  return f.loop(at, context, {
    test(head) {
      if (!each) head = f.visit(node.child('condition'), head, context);
      if (suspended && head) head = f.suspend(head, stretch(node, { end: target.start }), context);
      const [enter, stop] = f.fork(head, node, 'loop', node.child('body')?.start);
      return [each ? f.write(pythonPlace(f, target, enter, context), target, target) : enter, stop];
    },
    body: (enter, inner) => body(enter, inner),
    otherwise: otherwise && (stop => f.visit(otherwise, stop, context)),
  });
}

/** One comprehension clause around the rest, the way the interpreter nests them. */
function pythonComprehension(f, clauses, at, context, finish) {
  const [clause, ...rest] = clauses;
  if (!clause) return finish(at);
  if (clause.kind === 'if_clause') {
    at = f.visit(clause.children[0], at, context);
    const [yes, no] = f.fork(at, clause);
    return f.merge(pythonComprehension(f, rest, yes, context, finish), no);
  }
  return pythonLoop(f, clause, at, context, enter => pythonComprehension(f, rest, enter, context, finish));
}

function pythonCollect(f, node, at, context) {
  const body = node.child('body');
  at = pythonComprehension(f, node.children.filter(child => child !== body), at, context, here => f.visit(body, here, context));
  if (at) f.emit(at, 'operation', node);
  return at;
}

function pythonTry(f, node, at, context) {
  const find = kind => node.children.find(child => child.kind === kind);
  const final = find('finally_clause');
  const finalizer = final && f.guarded(context, (entry, outer) => f.visit(final.children.at(-1), entry, outer));
  const outer = finalizer?.context ?? context;
  const handlers = node.children.filter(child => /^except(_group)?_clause$/.test(child.kind));
  let caught, normal;
  if (handlers.length) {
    const raised = f.landing(), begin = f.block();
    f.edge(at, begin);
    normal = f.visit(node.child('body'), begin, { ...outer, throwTo: raised });
    // An import or attribute can raise too. Without a call to leave from, the body as a whole does.
    if (!raised.reached) f.edge(begin, raised(), 'throw');
    caught = raised.reached;
  } else normal = f.visit(node.child('body'), at, outer);
  const otherwise = find('else_clause');
  if (otherwise) normal = f.visit(otherwise, normal, outer);
  if (caught) {
    const unmatched = f.landing();
    const handled = f.choose(caught, [...handlers.map(handler => here => {
      const block = handler.children.at(-1), subject = handler.children.length > 1 ? handler.children[0] : undefined;
      const alias = handler.child('alias') ?? subject?.child('alias');
      if (!subject) {
        f.emit(here, 'branch', handler, undefined, block.start);
        const entry = f.block();
        f.edge(here, entry, 'true');
        return { entry, next: null, run: from => f.visit(block, from, outer) };
      }
      here = f.visit(subject.kind === 'as_pattern' ? subject.children[0] : subject, here, outer);
      const [entry, next] = f.fork(here, handler, 'branch', block.start);
      return { entry: alias ? f.write(entry, alias, alias) : entry, next, run: from => f.visit(block, from, outer) };
    }), here => {
      // An exception no clause matches leaves through the enclosing handler.
      f.edge(here, unmatched());
      return { entry: null, next: null, run: () => null };
    }]);
    if (unmatched.reached) f.edge(unmatched.reached, f.thrown(outer), 'throw');
    normal = f.merge(normal, handled);
  }
  return finalizer ? finalizer.close(normal) : normal;
}

function pythonWith(f, node, at, context) {
  const suspended = node.has('async');
  const items = node.children.find(child => child.kind === 'with_clause').children;
  const body = node.child('body');
  const enter = (index, here, scope) => {
    const item = items[index];
    if (!item) return f.visit(body, here, scope);
    const value = item.child('value') ?? item.children[0], bound = value.kind === 'as_pattern';
    here = f.visit(bound ? value.children[0] : value, here, scope);
    if (!here) return here;
    if (suspended) here = f.suspend(here, item, scope);
    else f.emit(here, 'operation', item);
    if (bound) here = f.write(here, value, value.child('alias'));
    // The manager's exit sees an exception first and can suppress it.
    const leaving = f.landing();
    const after = enter(index + 1, here, { ...scope, throwTo: leaving });
    if (!leaving.reached) return after;
    f.emit(leaving.reached, 'branch', node, undefined, body.start);
    const suppressed = f.block();
    f.edge(leaving.reached, suppressed, 'true');
    f.edge(leaving.reached, f.thrown(scope), 'throw');
    return f.merge(after, suppressed);
  };
  f.limitations.add('A context manager also exits on return and normal completion. Only its exception path is drawn.');
  return enter(0, at, context);
}

function pythonDefine(f, node, at, context, room) {
  if (node.kind === 'generator_expression') {
    const first = node.children.find(child => child.kind === 'for_in_clause');
    at = f.visit(first.child('right'), at, context);
  } else if (node.kind === 'class_definition') {
    // Bases are evaluated here. The body runs once, as the class is made.
    at = f.visit(node.child('superclasses'), at, context);
  } else {
    const defaults = node.child('parameters')?.children.map(child => child.child('value')).filter(Boolean) ?? [];
    at = f.all(defaults, at, context);
  }
  const body = node.child('body');
  if (at) f.emit(at, 'closure', node, { target: room.definition.id }, node.text.includes('\n') ? body?.start : undefined);
  return at;
}

const pythonHolders = {
  'contextvars.ContextVar': 'context', 'functools.lru_cache': 'memo', 'functools.cache': 'memo', 'functools.cached_property': 'memo',
  'asyncio.create_task': 'task', 'asyncio.ensure_future': 'task', 'asyncio.gather': 'task', 'asyncio.TaskGroup': 'task',
  'threading.Thread': 'task', 'multiprocessing.Process': 'task', 'threading.local': 'state',
  ...Object.fromEntries(['threading', 'asyncio', 'multiprocessing'].flatMap(module =>
    'Lock RLock Semaphore BoundedSemaphore Condition Event'.split(' ').map(name => [module + '.' + name, 'lock']))),
  ...Object.fromEntries(['queue', 'asyncio', 'multiprocessing'].flatMap(module =>
    'Queue LifoQueue PriorityQueue SimpleQueue'.split(' ').map(name => [module + '.' + name, 'channel']))),
};

const python = {
  throws: true,
  transparent: set('parenthesized_expression'),
  argumentLists: set('argument_list'),
  names: set('identifier'),
  members: set('attribute subscript'),
  targets: pythonTargets,
  room(node) {
    const name = node.child('name'), body = node.child('body');
    switch (node.kind) {
      case 'module': {
        const steps = node.children.filter(child => !/^(import|import_from|future_import)_statement$/.test(child.kind) && !pythonDocs(child));
        return steps.length ? { kind: 'module', name: '<module>', at: steps.at(-1), body: node, shares: true, span: [steps[0], steps.at(-1)] } : undefined;
      }
      case 'function_definition': return { kind: 'function', name: name.text, at: name, body };
      // Names bound in a class body are not in scope inside its methods.
      case 'class_definition': return { kind: 'class', name: name.text, at: name, body, hidden: true };
      case 'lambda': return { kind: 'closure', body };
      case 'generator_expression': return { kind: 'generator', body };
    }
  },
  *binds(node) {
    switch (node.kind) {
      case 'assignment': case 'augmented_assignment': case 'for_statement': case 'for_in_clause':
        yield* pythonTargets(node.child('left')); break;
      case 'named_expression': yield node.child('name').text; break;
      case 'as_pattern': yield* pythonTargets(node.child('alias')); break;
      case 'except_clause': case 'except_group_clause': yield* pythonTargets(node.child('alias')); break;
      case 'parameters': case 'lambda_parameters':
        for (const child of node.children) { const name = pythonParameterName(child); if (name) yield name.text; }
        break;
      case 'function_definition': case 'class_definition': yield node.child('name').text; break;
      case 'import_statement': case 'import_from_statement': for (const [name] of pythonImports(node)) yield name; break;
      case 'case_clause': for (const child of node.children) if (child.kind === 'case_pattern') yield* pythonCaptures(child); break;
    }
  },
  bindsOutside: node => node.kind === 'function_definition' || node.kind === 'class_definition',
  *unbinds(node) {
    if (node.kind === 'global_statement' || node.kind === 'nonlocal_statement') for (const child of node.children) yield child.text;
  },
  imports(root) {
    const found = new Map();
    const collect = node => {
      for (const [name, origin] of pythonImports(node)) found.set(name, origin);
      if (/^(if|try|else|except)_/.test(node.kind) || node.kind === 'block') node.children.forEach(collect);
    };
    root.children.forEach(collect);
    return found;
  },
  external: path => path.startsWith('.') ? undefined : path,
  calleeName(node, callee = node.child('function')) { return callee?.child('attribute') ?? callee; },
  path(node) {
    return (node.kind === 'identifier' || node.kind === 'attribute') && /^[\w.]+$/.test(node.text) ? node.text.split('.') : undefined;
  },
  holder: path => pythonHolders[path.join('.')],
  define: pythonDefine,
  limitations: [
    'Python binds names at run time. A call resolves only where the graph has a static edge; overrides and monkey patches are unknown.',
    'Exceptions are drawn from calls inside try and with. Operators, attributes and imports can raise too.',
    'A generator or coroutine body runs when it is resumed, not where it is called.',
  ],
  enter(f, node, at, spec) {
    // A lone `/` or `*` only says how the parameters beside it are passed.
    for (const parameter of node.child('parameters')?.children ?? [])
      if (!/^(positional|keyword)_separator$/.test(parameter.kind)) f.emit(at, 'input', parameter);
    if (node.kind === 'module') { inOrder(f, node, at, {}); return null; }
    if (node.kind === 'class_definition') { f.visit(spec.body, at, {}); return null; }
    if (node.kind === 'lambda') {
      at = f.visit(spec.body, at, {});
      return at && f.exitsFrom(at, spec.body, 'return', {});
    }
    if (node.kind === 'generator_expression') {
      const [first, ...rest] = node.children.filter(child => child !== spec.body);
      const target = first.child('left');
      return f.loop(at, {}, {
        test(head) {
          if (first.has('async')) head = f.suspend(head, stretch(first, { end: target.start }), {});
          const [enter, stop] = f.fork(head, first, 'loop');
          return [f.write(enter, target, target), stop];
        },
        body: enter => pythonComprehension(f, rest, enter, {}, here => {
          here = f.visit(spec.body, here, {});
          return here && f.pause(here, spec.body);
        }),
      });
    }
    return f.visit(spec.body, at, {});
  },
  handlers: {
    ...table(
      ['future_import_statement global_statement nonlocal_statement type_alias_statement type', nothing],
      // The file's own imports are its header. Any other one runs where it is written.
      ['import_statement import_from_statement', (f, node, at) => node.parent.kind === 'module' ? at : whole(f, node, at)],
      ['block expression_list argument_list else_clause interpolation format_expression', inOrder],
      ['parenthesized_expression', only],
      ['integer float true false none ellipsis pass_statement', whole],
      ['identifier', read],
      ['tuple list set dictionary pair comparison_operator not_operator unary_operator binary_operator concatenated_string slice ' +
        'list_splat dictionary_splat print_statement', parts],
      ['return_statement', leave('return')],
      ['raise_statement', leave('throw')],
      ['list_comprehension set_comprehension dictionary_comprehension', pythonCollect],
      ['try_statement', pythonTry],
      ['with_statement', pythonWith],
      ['for_statement while_statement', (f, node, at, context) =>
        pythonLoop(f, node, at, context, (enter, inner) => f.visit(node.child('body'), enter, inner))],
    ),
    expression_statement: (f, node, at, context) => pythonDocs(node) ? at : f.all(node.children, at, context),
    string: (f, node, at, context) => f.compose(at, node, node.children.filter(child => child.kind === 'interpolation')
      .map(child => child.child('expression') ?? child.children[0]), context),
    keyword_argument: (f, node, at, context) => f.visit(node.child('value'), at, context),
    attribute(f, node, at, context) {
      at = f.visit(node.child('object'), at, context);
      return at && read(f, node, at);
    },
    subscript(f, node, at, context) {
      at = f.all(node.children, at, context);
      return at && read(f, node, at);
    },
    call(f, node, at, context) {
      const callee = node.child('function'), given = node.child('arguments');
      if (callee.kind === 'attribute') at = f.visit(callee.child('object'), at, context);
      else if (callee.kind !== 'identifier') at = f.visit(callee, at, context);
      at = f.visit(given, at, context);
      return f.call(at, node, callee, context);
    },
    decorated_definition(f, node, at, context) {
      const decorators = node.children.filter(child => child.kind === 'decorator').map(child => [child, child.children[0]]);
      for (const [, expression] of decorators) at = f.visit(expression, at, context);
      at = f.visit(node.child('definition'), at, context);
      for (const [decorator, expression] of decorators.reverse()) {
        if (!at) return at;
        // A called decorator's edge belongs to the call that made it.
        at = f.call(at, decorator, expression.kind === 'call' ? undefined : expression, context);
      }
      return at;
    },
    boolean_operator: (f, node, at, context) =>
      f.shortCircuit(at, node, node.child('left'), node.child('right'), node.child('operator').kind === 'and', context),
    conditional_expression(f, node, at, context) {
      const [yes, test, no] = node.children;
      at = f.visit(test, at, context);
      if (!at) return at;
      const [taken, other] = f.fork(at, test);
      return f.merge(f.visit(yes, taken, context), f.visit(no, other, context));
    },
    named_expression(f, node, at, context) {
      return f.write(f.visit(node.child('value'), at, context), node, node.child('name'));
    },
    await(f, node, at, context) {
      at = f.visit(node.children[0], at, context);
      return at && f.suspend(at, node, context);
    },
    yield(f, node, at, context) {
      at = f.all(node.children, at, context);
      return at && f.suspend(at, node, context);
    },
    assignment(f, node, at, context) {
      // `a = b = v` evaluates v once, then assigns a before b.
      const chain = [node];
      while (chain.at(-1).child('right')?.kind === 'assignment') chain.push(chain.at(-1).child('right'));
      const value = chain.at(-1).child('right');
      if (!value) return whole(f, node, at);
      at = f.visit(value, at, context);
      for (const step of chain) {
        const target = step.child('left');
        at = f.write(pythonPlace(f, target, at, context), step, target, upTo(step, step.child('right')));
      }
      return at;
    },
    augmented_assignment(f, node, at, context) {
      at = f.all([node.child('left'), node.child('right')], at, context);
      return f.write(at, node, node.child('left'));
    },
    delete_statement(f, node, at, context) {
      for (const target of node.children) at = pythonPlace(f, target, at, context);
      return f.write(at, node, node.children[0]);
    },
    assert_statement(f, node, at, context) {
      const [test, message] = node.children;
      at = f.visit(test, at, context);
      if (!at) return at;
      const [held, failed] = f.fork(at, test);
      const raised = f.visit(message, failed, context);
      if (raised) f.exitsFrom(raised, node, 'throw', context);
      return held;
    },
    if_statement(f, node, at, context) {
      const branches = [node, ...node.all('alternative').filter(child => child.kind === 'elif_clause')];
      const otherwise = node.all('alternative').find(child => child.kind === 'else_clause');
      const ends = [];
      for (const branch of branches) {
        at = f.visit(branch.child('condition'), at, context);
        if (!at) break;
        const [yes, no] = f.fork(at, branch.child('condition'));
        ends.push(f.visit(branch.child('consequence'), yes, context));
        at = no;
      }
      return f.merge(...ends, otherwise ? f.visit(otherwise, at, context) : at);
    },
    match_statement(f, node, at, context) {
      at = f.all(node.all('subject'), at, context);
      const cases = node.child('body').children.filter(child => child.kind === 'case_clause');
      return at && f.choose(at, cases.map(clause => here => {
        const patterns = clause.children.filter(child => child.kind === 'case_pattern');
        const guard = clause.child('guard'), body = clause.child('consequence');
        const [only] = patterns;
        // A bare name or underscore matches anything, so nothing falls past it.
        const open = patterns.length === 1 && !guard && /^\w+$/.test(only.text) && !/^(None|True|False|\d+)$/.test(only.text);
        let entry, next = null;
        if (open) {
          f.emit(here, 'branch', clause, undefined, body.start);
          f.edge(here, entry = f.block(), 'true');
        } else [entry, next] = f.fork(here, clause, 'branch', body.start);
        for (const pattern of patterns) if (!pythonCaptures(pattern).next().done) entry = f.write(entry, pattern, pattern);
        if (guard) {
          const test = guard.children[0];
          const [yes, no] = f.fork(f.visit(test, entry, context), test);
          f.edge(no, next);
          entry = yes;
        }
        return { entry, next, run: from => f.visit(body, from, context) };
      }));
    },
    break_statement: (f, node, at, context) => f.jump(at, node, undefined, 'breakTo', context),
    continue_statement: (f, node, at, context) => f.jump(at, node, undefined, 'continueTo', context),
  },
};

/* Go */

const goList = node => node?.kind === 'expression_list' ? node.children : node ? [node] : [];
const goStatements = node => node?.children.flatMap(child => child.kind === 'statement_list' ? child.children : [child]) ?? [];
function* goNames(node) {
  for (const child of goList(node)) if (child.kind === 'identifier' && child.text !== '_') yield child.text;
}

function goPlace(f, left, at, context) {
  for (const target of goList(left)) {
    if (target.kind === 'selector_expression') at = f.visit(target.child('operand'), at, context);
    else if (target.kind === 'index_expression') at = f.all(target.children, at, context);
    else if (target.kind === 'unary_expression') at = f.visit(target.child('operand'), at, context);
  }
  return at;
}

function goAssign(f, node, at, context) {
  const left = node.child('left'), right = node.child('right'), operator = node.child('operator')?.kind;
  // A compound assignment reads its target, which already runs the target's own operands.
  const compound = operator && operator !== '=';
  // A plain one runs them too, before the value on its right.
  at = f.visit(right, compound ? f.visit(left, at, context) : goPlace(f, left, at, context), context);
  const targets = goList(left);
  return f.write(at, node, targets.length === 1 ? targets[0] : left, upTo(node, right));
}

function goSpec(f, node, at, context) {
  const value = node.child('value');
  if (!value) return whole(f, node, at);
  return f.write(f.visit(value, at, context), node, node.child('name'), upTo(node, value));
}

/** `go` and `defer` evaluate the call's operands now and run it elsewhere. */
const goLater = role => (f, node, at, context) => {
  const call = node.children[0];
  if (role === 'deferred')
    f.limitations.add('Deferred calls run as the function leaves, last first. They are shown where they are registered.');
  if (call.kind !== 'call_expression') return f.opaque(at, node, 'A deferred or concurrent expression is an unresolved boundary.');
  const callee = call.child('function');
  at = goOperands(f, call, at, context);
  return f.call(at, node, callee, context, { role });
};

function goOperands(f, node, at, context) {
  const callee = node.child('function');
  if (callee.kind === 'selector_expression') at = f.visit(callee.child('operand'), at, context);
  else if (callee.kind !== 'identifier') at = f.visit(callee, at, context);
  const given = node.child('arguments').children.filter(child => !/_type$|^type_/.test(child.kind));
  return f.all(given, at, context);
}

/** Cases of a switch. Only an explicit fallthrough enters the next one. */
function goSwitch(f, node, at, context) {
  at = f.visit(node.child('initializer'), at, context);
  at = f.visit(node.child('value'), at, context);
  if (!at) return at;
  const typed = node.kind === 'type_switch_statement', alias = node.child('alias');
  const cases = node.children.filter(child => /_case$/.test(child.kind)).map(clause => ({ clause, entry: f.block() }));
  const done = f.landing();
  let fallback;
  for (const { clause, entry } of cases) {
    if (clause.kind === 'default_case') { fallback = entry; continue; }
    const tests = typed ? clause.all('type').filter(type => type.named) : goList(clause.child('value'));
    for (const test of tests) {
      if (!typed) at = f.visit(test, at, context);
      f.emit(at, 'branch', test);
      f.edge(at, entry, 'true');
      const next = f.block();
      f.edge(at, next, 'false');
      at = next;
    }
  }
  const label = f.labelOf(node);
  const inner = f.labelled(context, label, { ...(label && { continueTo: context.continueTo }), breakTo: done });
  const ends = cases.map(({ clause, entry }, i) => {
    const values = new Set([...clause.all('value'), ...clause.all('type')].map(child => child.row));
    const body = goStatements(clause).filter(child => !values.has(child.row));
    if (alias && body.length) f.write(entry, alias, alias);
    return f.all(body, entry, { ...inner, fallTo: cases[i + 1] && (() => cases[i + 1].entry) });
  });
  if (fallback) f.edge(at, fallback);
  return f.merge(...ends, fallback ? null : at, done.reached);
}

function goSelect(f, node, at, context) {
  const cases = node.children.filter(child => /_case$/.test(child.kind));
  for (const clause of cases) {
    const step = clause.child('communication');
    if (step?.kind === 'send_statement') at = f.all([step.child('channel'), step.child('value')], at, context);
    const receive = step?.kind === 'receive_statement' ? step.child('right') : step?.kind === 'expression_statement' ? step.children[0] : step;
    if (receive?.kind === 'unary_expression') at = f.visit(receive.child('operand'), at, context);
  }
  if (!at) return at;
  f.emit(at, 'await', node, { role: 'channel' }, cases[0]?.start);
  const done = f.landing(), label = f.labelOf(node);
  const inner = f.labelled(context, label, { breakTo: done });
  return f.merge(...cases.map(clause => {
    let entry = f.block();
    f.edge(at, entry, clause.kind === 'default_case' ? 'next' : 'resolve');
    const step = clause.child('communication');
    if (step) {
      if (step.child('left')) entry = f.write(entry, step, step.child('left'));
      else f.emit(entry, step.kind === 'send_statement' ? 'write' : 'read', step, { role: 'channel' });
    }
    return f.all(goStatements(clause).filter(child => child.row !== step?.row), entry, inner);
  }), done.reached);
}

function goFor(f, node, at, context) {
  const body = node.child('body');
  const clause = node.children.find(child => child !== body && child.row !== body.row);
  const classic = clause?.kind === 'for_clause', range = clause?.kind === 'range_clause';
  if (classic) at = f.visit(clause.child('initializer'), at, context);
  if (range) at = f.visit(clause.child('right'), at, context);
  const condition = classic ? clause.child('condition') : range ? undefined : clause;
  const update = classic && clause.child('update');
  return f.loop(at, context, {
    label: f.labelOf(node),
    test(head) {
      head = f.visit(condition, head, context);
      if (!condition && !range) {
        f.emit(head, 'loop', node, undefined, body.start);
        const enter = f.block();
        f.edge(head, enter);
        return [enter];
      }
      const [enter, stop] = f.fork(head, node, 'loop', body.start);
      const left = range && clause.child('left');
      return [left ? f.write(goPlace(f, left, enter, context), left, left) : enter, stop];
    },
    body: (enter, inner) => f.visit(body, enter, inner),
    step: update && (next => f.visit(update, next, context)),
  });
}

const goHolders = {
  'context.WithCancel': 'context', 'context.WithTimeout': 'context', 'context.WithDeadline': 'context', 'context.WithValue': 'context',
  'context.Background': 'context', 'context.TODO': 'context',
  'sync.OnceFunc': 'memo', 'sync.OnceValue': 'memo', 'sync.OnceValues': 'memo', 'sync.NewCond': 'lock',
};

const go = {
  blockScoped: true,
  transparent: set('parenthesized_expression expression_list literal_element'),
  argumentLists: set('argument_list'),
  names: set('identifier'),
  members: set('selector_expression index_expression'),
  targets: goNames,
  room(node) {
    const name = node.child('name'), body = node.child('body');
    if (node.kind === 'function_declaration' && body) return { kind: 'function', name: name.text, at: name, body, closed: true };
    if (node.kind === 'method_declaration' && body) return { kind: 'method', name: name.text, at: name, body, closed: true };
    if (node.kind === 'func_literal') return { kind: 'closure', body };
    if ((node.kind === 'var_spec' || node.kind === 'const_spec') && node.child('value')) {
      let top = node.parent;
      while (/_declaration$|_list$/.test(top.kind)) top = top.parent;
      if (top.kind === 'source_file') return { kind: node.kind.slice(0, -5), name: name.text, at: name, body: node, closed: true };
    }
  },
  *binds(node) {
    switch (node.kind) {
      case 'short_var_declaration': yield* goNames(node.child('left')); break;
      case 'range_clause': case 'receive_statement': yield* goNames(node.child('left')); break;
      case 'type_switch_statement': yield* goNames(node.child('alias')); break;
      case 'var_spec': case 'const_spec': case 'parameter_declaration': case 'variadic_parameter_declaration':
        for (const name of node.all('name')) yield name.text; break;
      case 'function_declaration': yield node.child('name').text; break;
    }
  },
  bindsOutside: node => /^(function_declaration|var_spec|const_spec)$/.test(node.kind),
  imports(root) {
    const found = new Map();
    const collect = node => {
      if (node.kind !== 'import_spec') return node.children.forEach(collect);
      const path = node.child('path').text.slice(1, -1), name = node.child('name')?.text;
      // The last path element is the usual package name, less a major version.
      if (name !== '_' && name !== '.') found.set(name ?? path.replace(/\/v\d+$/, '').split('/').at(-1), { path, module: path });
    };
    for (const node of root.children) if (node.kind === 'import_declaration') collect(node);
    return found;
  },
  external: path => path,
  calleeName(node, callee = node.child('function')) { return callee?.child('field') ?? callee; },
  path(node) {
    return node.kind === 'selector_expression' && node.child('operand').kind === 'identifier' ?
      [node.child('operand').text, node.child('field').text] : undefined;
  },
  holder(path) {
    if (path[0] === 'sync/atomic') return 'state';
    return goHolders[path.join('.')];
  },
  limitations: [
    'Calls through interfaces, methods and function values stay unresolved unless the graph has a static edge.',
    'Panics raised by called functions, run-time checks and recovery are not drawn.',
    'Build constraints are not evaluated.',
  ],
  enter(f, node, at, spec) {
    if (node === spec.body) { goSpec(f, node, at, {}); return null; }
    const inputs = [node.child('receiver'), node.child('parameters')].flatMap(list => list?.children ?? []);
    for (const input of inputs) f.emit(at, 'input', input);
    return f.visit(spec.body, at, { gotos: new Map() });
  },
  handlers: {
    ...table(
      ['type_declaration empty_statement', nothing],
      ['block statement_list expression_statement expression_list var_declaration const_declaration var_spec_list', inOrder],
      ['parenthesized_expression literal_element variadic_argument', only],
      ['int_literal float_literal imaginary_literal rune_literal interpreted_string_literal raw_string_literal true false nil iota', whole],
      ['identifier', read],
      ['slice_expression', parts],
      ['var_spec const_spec', goSpec],
      ['inc_statement dec_statement', (f, node, at, context) =>
        f.write(f.visit(node.children[0], at, context), node, node.children[0])],
      ['short_var_declaration assignment_statement', goAssign],
      ['return_statement', leave('return')],
      ['expression_switch_statement type_switch_statement', goSwitch],
      ['select_statement', goSelect],
      ['for_statement', goFor],
      ['go_statement', goLater('task')],
      ['defer_statement', goLater('deferred')],
    ),
    selector_expression(f, node, at, context) {
      at = f.visit(node.child('operand'), at, context);
      return at && read(f, node, at);
    },
    index_expression(f, node, at, context) {
      at = f.all(node.children, at, context);
      return at && read(f, node, at);
    },
    type_assertion_expression: (f, node, at, context) => f.compose(at, node, [node.child('operand')], context),
    type_conversion_expression: (f, node, at, context) => f.compose(at, node, [node.child('operand')], context),
    type_instantiation_expression: read,
    composite_literal(f, node, at, context) {
      return f.compose(at, node, [node.child('body')], context);
    },
    literal_value: inOrder,
    keyed_element(f, node, at, context) {
      // A field name is not evaluated. A map or index key can be.
      const [key, value] = node.children, name = key.kind === 'literal_element' ? key.children[0] : key;
      if (name?.kind !== 'identifier') at = f.visit(key, at, context);
      return f.visit(value, at, context);
    },
    unary_expression(f, node, at, context) {
      const received = node.child('operator').kind === '<-';
      at = f.visit(node.child('operand'), at, context);
      if (!at || !received) return at && whole(f, node, at);
      return f.pause(at, node, { role: 'channel' });
    },
    binary_expression(f, node, at, context) {
      const operator = node.child('operator').kind, left = node.child('left'), right = node.child('right');
      return operator === '&&' || operator === '||' ? f.shortCircuit(at, node, left, right, operator === '&&', context) :
        f.compose(at, node, [left, right], context);
    },
    send_statement(f, node, at, context) {
      at = f.all([node.child('channel'), node.child('value')], at, context);
      if (at) f.emit(at, 'write', stretch(node, { target: node.child('channel') }), { role: 'channel' });
      return at;
    },
    call_expression(f, node, at, context) {
      const callee = node.child('function'), name = callee.kind === 'identifier' ? callee.text : undefined;
      const builtin = name && !f.declares(name);
      at = goOperands(f, node, at, context);
      if (!at) return at;
      if (builtin && name === 'panic') return f.exitsFrom(at, node, 'throw', context);
      const made = builtin && name === 'make' && node.child('arguments').children[0]?.kind === 'channel_type';
      return f.call(at, node, callee, context, made ? { role: 'channel' } : undefined);
    },
    if_statement(f, node, at, context) {
      at = f.visit(node.child('initializer'), at, context);
      const test = node.child('condition'), otherwise = node.child('alternative');
      at = f.visit(test, at, context);
      if (!at) return at;
      const [yes, no] = f.fork(at, test);
      return f.merge(f.visit(node.child('consequence'), yes, context), otherwise ? f.visit(otherwise, no, context) : no);
    },
    labeled_statement(f, node, at, context) {
      const label = node.child('label') ?? node.children[0], body = node.children.find(child => child.row !== label.row);
      const entry = goLabel(f, context, label.text);
      f.edge(at, entry);
      return f.visit(body, entry, context);
    },
    goto_statement(f, node, at, context) {
      f.emit(at, 'operation', node);
      f.edge(at, goLabel(f, context, node.children[0].text));
      return null;
    },
    fallthrough_statement: (f, node, at, context) => f.jump(at, node, undefined, 'fallTo', context),
    break_statement: (f, node, at, context) => f.jump(at, node, node.children[0], 'breakTo', context),
    continue_statement: (f, node, at, context) => f.jump(at, node, node.children[0], 'continueTo', context),
  },
};

function goLabel(f, context, name) {
  const labels = context.gotos;
  if (!labels.has(name)) labels.set(name, f.block());
  return labels.get(name);
}

export const languages = { rust, python, go };

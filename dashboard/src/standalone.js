const token = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const element = id => document.getElementById(id);
const article = document.querySelector('article');
const lookup = element('lookup');
const save = element('save');
const statusLine = element('status');
let selection;

async function query(method, input, signal) {
  const response = await fetch('/api/' + method, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.state);
  return answer;
}

function list(id, rows, describe) {
  element(id).replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    item.textContent = describe(row);
    return item;
  }));
}

async function inspect(path, symbol, signal) {
  selection = undefined;
  article.hidden = true;
  const source = await query('source', { symbol: { filePath: path, name: symbol } }, signal);
  if (source.state !== 'source') throw new Error(source.state);
  const result = await query('fileImpact', { path, symbol }, signal);
  signal.throwIfAborted();
  const analysis = result.analysis;
  if (analysis.state !== 'ready') throw new Error(analysis.state);
  if (analysis.digest !== source.digest) throw new Error('stale');
  if (analysis.selection !== 'symbol') throw new Error(analysis.selection);
  element('location').textContent = path + ' · lines ' + source.startLine + '–' + source.endLine;
  element('source').textContent = source.text;
  element('digest').textContent = 'SHA-256 ' + source.digest + (source.truncated ? ' · excerpt truncated' : '');
  for (const kind of ['callers', 'tests']) {
    list(kind, analysis[kind], row => row.name + ' · ' + row.path + ':' + row.line);
    if (!analysis[kind].length) element(kind).textContent = 'None found in the indexed files.';
  }
  const { coverage } = analysis;
  statusLine.textContent = 'Static candidates · partial coverage · ' + coverage.filesIndexed + ' of ' +
    coverage.filesListed + ' files indexed' + (coverage.resultLimitReached ? ' · result limit reached' : '');
  list('decisions', result.decisions, row => row.note + ' · revision ' + row.revision + ' · ' + row.source);
  const enabled = document.body.dataset.history === 'enabled';
  element('history').textContent = !enabled ? 'Start with --history to read and save decisions.' :
    result.more ? 'Showing the most recent decisions.' : result.decisions.length ? '' : 'No saved decisions for this file.';
  save.hidden = !enabled;
  selection = { path, symbol, digest: source.digest, worktree: analysis.worktree, projectRevision: result.projectRevision };
  article.hidden = false;
}

async function submit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!selectedCheckout?.primary) return;
  if (form === save && !selection) return;
  const signal = startRead();
  const data = new FormData(form);
  const fields = [...lookup.elements, ...save.elements];
  for (const field of fields) field.disabled = true;
  statusLine.textContent = form === save ? 'Saving decision…' : 'Reading checkout…';
  try {
    if (form === save) {
      const { symbol, ...citation } = selection;
      await query('remember', { ...citation, note: data.get('note') }, signal);
      signal.throwIfAborted();
      save.reset();
      await inspect(citation.path, symbol, signal);
    } else {
      save.reset();
      await inspect(data.get('path'), data.get('symbol'), signal);
    }
  } catch (error) {
    if (!signal.aborted) {
      article.hidden = true;
      statusLine.textContent = error.message + '. Inspect the file again before saving.';
    }
  } finally {
    for (const field of fields) field.disabled = false;
  }
}
lookup.onsubmit = save.onsubmit = submit;
lookup.oninput = () => { article.hidden = true; selection = undefined; };

const checkout = element('checkout');
const browse = element('browse');
const routeReading = element('route-reading');
const fileReading = element('file-reading');
let registry = [];
let selectedCheckout, pending;
let directory = '';

function startRead() {
  pending?.abort();
  pending = new AbortController();
  return pending.signal;
}

function buttons(id, rows, label, open) {
  element(id).replaceChildren(...rows.map(row => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label(row);
    button.onclick = () => open(row);
    li.append(button);
    return li;
  }));
}

function clearReadings() {
  article.hidden = routeReading.hidden = fileReading.hidden = true;
  selection = undefined;
  lookup.reset();
  save.reset();
  for (const id of ['location', 'source', 'digest', 'callers', 'tests', 'history', 'decisions', 'route-coverage',
    'routes', 'file-location', 'file-source', 'file-digest', 'symbol-coverage', 'symbols']) element(id).replaceChildren();
}

async function readProject(method, input, update) {
  const signal = startRead();
  const { projectId, checkoutId } = selectedCheckout;
  statusLine.textContent = 'Reading checkout…';
  try {
    const result = await query(method, { projectId, checkoutId, ...input }, signal);
    signal.throwIfAborted();
    if (result.projectId !== projectId || result.checkoutId !== checkoutId) throw new Error('denied');
    update(result);
    statusLine.textContent = '';
  } catch (error) {
    if (signal.aborted) return;
    clearReadings();
    if (error.message === 'denied') return refresh(false);
    if (error.message === 'stale') browse.hidden = true;
    statusLine.textContent = error.message === 'stale' ? 'The checkout changed. Refresh to read current evidence.' : error.message;
  }
}

function openDirectory(path, next = { offset: 0 }) {
  directory = path;
  clearReadings();
  browse.hidden = true;
  for (const id of ['directory', 'directory-coverage', 'entries']) element(id).replaceChildren();
  for (const id of ['parent', 'next-directory', 'read-routes']) element(id).onclick = null;
  return readProject('directory', { directory: path, branches: false, ...next }, page => {
    directory = page.directory;
    element('directory').textContent = directory || 'Checkout root';
    element('directory-coverage').textContent = page.coverage.entries + ' entries · ' + page.coverage.files + ' files' +
      (page.coverage.partial ? ' · partial census' : '') + ' · revision ' + (page.head ?? 'unborn') +
      ' · census ' + page.generation;
    element('parent').hidden = !directory;
    element('parent').onclick = () => openDirectory(directory.split('/').slice(0, -1).join('/'));
    buttons('entries', page.entries, row => row.path + (row.folder ? '/' : ''), row =>
      row.folder ? openDirectory(row.path) : openFile(row.path, page.head));
    const nextPage = element('next-directory');
    nextPage.hidden = page.next === null;
    nextPage.onclick = () => openDirectory(directory, page.next);
    const routes = element('read-routes');
    routes.hidden = page.entries.length === 0;
    routes.onclick = () => openRoutes(page.head, page.entries.map(row => row.path));
    browse.hidden = false;
  });
}

function openRoutes(head, paths) {
  clearReadings();
  return readProject('routes', { head, paths }, graph => {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const rows = graph.edges.map(edge => ({ ...edge, from: nodes.get(edge.source), to: nodes.get(edge.target) }));
    const { filesIndexed, filesListed, unresolved, limitations, truncated } = graph.coverage;
    element('route-coverage').textContent = filesIndexed + ' of ' + filesListed + ' files indexed · ' + unresolved +
      ' unresolved references' + (truncated ? ' · limited' : '') + ' · ' + limitations.join(' ');
    const endpoint = node => node.path + ' [' + node.id + ']';
    buttons('routes', rows, edge => endpoint(edge.from) + ' → ' + endpoint(edge.to) +
      ' · ' + edge.kind + ' (' + edge.authority + ')', edge =>
      openFile(edge.to.path, head, { head, paths, generation: graph.generation, edgeId: edge.id }));
    if (!rows.length) element('routes').textContent = 'No verified routes in this sample.';
    routeReading.hidden = false;
  });
}

function openFile(path, head, route, startLine = 1, digest) {
  fileReading.hidden = true;
  return readProject('file', { path, head, startLine, endLine: startLine + 199, route, digest }, file => {
    const isSource = file.state === 'source';
    element('file-location').textContent = path + (isSource ? ' · lines ' + file.startLine + '–' + file.endLine : '');
    element('file-source').hidden = !isSource;
    element('file-source').textContent = isSource ? file.text : '';
    element('file-digest').textContent = isSource
      ? 'SHA-256 ' + file.digest + (file.truncated ? ' · source excerpt truncated' : '') : file.reason;
    element('symbol-coverage').textContent = !isSource || file.coverage.state !== 'indexed'
      ? 'Symbol analysis unavailable.' : file.coverage.limited ? 'Partial symbol directory.' : '';
    list('symbols', file.symbols ?? [], row => row.qualifiedName + ' · ' + row.kind + ' · lines ' +
      row.startLine + '–' + row.endLine + ' · ' + (row.identity ?? row.id));
    const next = element('next-source');
    const nextLine = file.nextLine ?? file.endLine + 1;
    next.hidden = !isSource || !(nextLine <= file.totalLines);
    next.onclick = () => openFile(path, head, route, nextLine, file.digest);
    fileReading.hidden = false;
  });
}

async function refresh(reopen) {
  const signal = startRead();
  const previous = selectedCheckout?.checkoutId;
  selectedCheckout = undefined;
  clearReadings();
  lookup.hidden = browse.hidden = true;
  element('entries').replaceChildren();
  try {
    const projects = await query('projects', {}, signal);
    signal.throwIfAborted();
    registry = projects;
    checkout.replaceChildren(...registry.map(row => new Option(row.label, row.checkoutId)));
    const same = registry.find(row => row.checkoutId === previous);
    selectedCheckout = same ?? registry[0];
    if (!selectedCheckout) throw new Error('No authorized checkout.');
    checkout.value = selectedCheckout.checkoutId;
    lookup.hidden = !selectedCheckout.primary;
    await openDirectory(same && reopen ? directory : '');
  } catch (error) {
    if (!signal.aborted) statusLine.textContent = error.message;
  }
}

checkout.onchange = () => {
  selectedCheckout = registry.find(row => row.checkoutId === checkout.value);
  if (!selectedCheckout) return;
  lookup.hidden = !selectedCheckout.primary;
  return openDirectory('');
};
element('refresh').onclick = () => refresh(true);
void refresh(false);

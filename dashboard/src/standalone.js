const token = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const element = id => document.getElementById(id);
const article = document.querySelector('article');
const lookup = element('lookup');
const save = element('save');
const statusLine = element('status');
let selection;

async function query(method, input) {
  const response = await fetch('/api/' + method, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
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

async function inspect(path, symbol) {
  selection = undefined;
  article.hidden = true;
  const source = await query('source', { symbol: { filePath: path, name: symbol } });
  if (source.state !== 'source') throw new Error(source.state);
  const result = await query('fileImpact', { path, symbol });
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
  if (form === save && !selection) return;
  const data = new FormData(form);
  for (const field of document.querySelectorAll('input, textarea, button')) field.disabled = true;
  statusLine.textContent = form === save ? 'Saving decision…' : 'Reading checkout…';
  try {
    if (form === save) {
      const { symbol, ...citation } = selection;
      await query('remember', { ...citation, note: data.get('note') });
      save.reset();
      await inspect(citation.path, symbol);
    } else {
      save.reset();
      await inspect(data.get('path'), data.get('symbol'));
    }
  } catch (error) {
    article.hidden = true;
    statusLine.textContent = error.message + '. Inspect the file again before saving.';
  } finally {
    for (const field of document.querySelectorAll('input, textarea, button')) field.disabled = false;
  }
}
lookup.onsubmit = save.onsubmit = submit;
lookup.oninput = () => { article.hidden = true; selection = undefined; };

import { fork } from 'node:child_process';
import { once } from 'node:events';
import { realpath, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Group } from 'three';
import { createReader } from '../../../plugin/t3/engine.mjs';
import { runGit } from '../../../plugin/t3/src/core/git.mjs';
import { fileHouse } from '../../src/workspaces/agents/squad/village/fileHouse.ts';
import { functionRoom } from '../../src/workspaces/agents/squad/village/functionRoom.ts';
import { readPlace } from '../../src/workspaces/agents/squad/village/program.ts';
import { displayFloor } from '../../src/workspaces/agents/squad/village/studyMachinery.ts';

// Count what a player can reach. The survey, file reader and room builders are
// the ones the installed world runs, so a door counts only if the game opens it.
const environmentId = 'coverage';
const never = new AbortController().signal;
const byPath = (a, b) => a.path < b.path ? -1 : Number(a.path > b.path);

function openReader(root, addon) {
  const reader = createReader({ projectId: 'coverage', workspaceRoot: root }, addon);
  return {
    survey: (directory, offset) =>
      reader.query(null, { survey: { environmentId, directory, offset, branches: false } }),
    places: query => reader.query(null, { worldPlaces: { environmentId, ...query } }),
  };
}

// Git reads carry a deadline. On a busy machine a late reply rejects or looks
// like a refusal, so only a repeated one is evidence about the checkout.
async function insist(ask, refused) {
  let answer = await ask();
  for (let again = 0; again < 2 && refused(answer); again++) answer = await ask();
  return answer;
}

async function readStreet(survey, directory, offset) {
  const page = await insist(() => survey(directory, offset).catch(() => ({})), reply => !reply.entries?.length);
  if (!page.entries) return { directory };
  return { directory, address: { checkoutId: page.checkoutId, head: page.head }, total: page.total, size: page.entries.length,
    entries: page.entries.map(({ path, folder, parcel }) => ({ path, folder, door: Number.isSafeInteger(parcel) })) };
}

async function walkStreets(players, tracked) {
  // Untracked build output also has doors. Skip folders that hold nothing else.
  const owned = new Set(tracked.flatMap(path => Array.from(path.matchAll(/\//g), cut => path.slice(0, cut.index))));
  const doors = new Set(), unread = new Set();
  let address;
  await players.ask([{ directory: '', offset: 0 }], (street, { directory, offset }) => {
    if (!street.entries) {
      unread.add(directory);
      return [];
    }
    address ??= street.address;
    if (street.address.checkoutId !== address.checkoutId || street.address.head !== address.head)
      throw new Error('The checkout changed during the survey. Run the report again.');
    const ahead = [];
    for (const { path, folder, door } of street.entries) {
      if (folder && owned.has(path)) ahead.push({ directory: path, offset: 0 });
      else if (!folder && door) doors.add(path);
    }
    // The first page of a street says how many more its walker would turn.
    if (!offset && street.size)
      for (let next = street.size; next < street.total; next += street.size) ahead.push({ directory, offset: next });
    return ahead;
  });
  if (!address) throw new Error('The game cannot survey this checkout.');
  return { address, doors, unread: [...unread].sort() };
}

// fileHouse decides how many bays fit on a floor. Keep turning floors until
// every declaration has one, as the room's own floor control does.
function furnishFile(file) {
  const rooms = new Set();
  let rest = file.definitions;
  while (rest.length) {
    const floor = new Group();
    fileHouse(floor, file, rest);
    const mounted = floor.children.filter(part => part.name === 'file-declaration');
    if (!mounted.length) break;
    for (const bay of mounted) rooms.add(bay.userData.definitionId);
    rest = rest.slice(mounted.length);
  }
  return rooms;
}

function hasMachine(definition) {
  const [station] = displayFloor([definition])[0];
  if (!station) return false;
  const workshop = new Group();
  functionRoom(workshop, definition, station.block, undefined, station.index);
  return workshop.children.some(part => part.name === 'function-operation' &&
    part.userData.operationId === station.operation.id);
}

async function visit(places, address, path) {
  const { index, reason } = await insist(() => readPlace(places, { ...address, path }, never)
    .then(index => ({ index }), error => ({ reason: error.message.slice(0, 200) })), reply => !reply.index);
  if (!index) return { path, status: 'refused', symbols: 0, machinery: 0, reason };
  const file = index.files.get(path);
  const { analyzer, configuration, dirty } = index.program;
  const row = { path, status: file.status, digest: file.digest, analyzer, configuration, dirty,
    symbols: 0, machinery: 0, limitations: file.limitations };
  const [diagnostic] = file.diagnostics;
  if (diagnostic) row.diagnostic = `${diagnostic.source} L${diagnostic.line}: ${diagnostic.message}`;
  try {
    const rooms = furnishFile(file);
    for (const definition of file.definitions) {
      const symbol = [definition.owner, definition.name].filter(Boolean).join('.') + ' L' + definition.line;
      if (!rooms.has(definition.id)) {
        row.unhoused ??= { symbol, reason: 'The file room mounted no bay for this declaration.' };
        continue;
      }
      row.symbols++;
      if (hasMachine(definition)) row.machinery++;
      else {
        const reason = definition.limitations[0] ?? (definition.blocks.some(block => block.operations.length)
          ? 'Every operation is an explicit unsupported boundary.' : 'The declaration has no analyzed operations.');
        row.bare ??= { symbol, reason };
        const kinds = (row.signs ??= {})[reason] ??= {};
        kinds[definition.kind] = (kinds[definition.kind] ?? 0) + 1;
      }
    }
  } catch (error) {
    return { ...row, symbols: 0, machinery: 0, broken: error.message.slice(0, 200) };
  }
  return row;
}

// Each player process owns one native reader and compiler heap.
function invite(count, root, addon) {
  const team = Array.from({ length: count }, () => {
    const player = fork(import.meta.filename, ['--player'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    player.send({ root, addon });
    return { player, exited: once(player, 'exit') };
  });
  return {
    // A reply can add requests, so an idle player waits for the last open one.
    async ask(requests, more = () => []) {
      const queue = [...requests], replies = [];
      let next = 0, open = 0;
      let wake = Promise.withResolvers();
      await Promise.all(team.map(async ({ player, exited }) => {
        while (next < queue.length || open) {
          if (next === queue.length) {
            await wake.promise;
            continue;
          }
          const i = next++, request = queue[i];
          open++;
          player.send(request);
          const reply = await Promise.race([once(player, 'message'), exited.then(() => undefined)]);
          if (!reply) throw new Error(`The reader stopped at ${request.path ?? (request.directory || 'the project root')}.`);
          replies[i] = reply[0];
          queue.push(...more(reply[0], request));
          open--;
          wake.resolve();
          wake = Promise.withResolvers();
        }
      }));
      return replies;
    },
    async leave() {
      for (const { player } of team) if (player.connected) player.disconnect();
      await Promise.all(team.map(({ exited }) => exited));
    },
  };
}

function play() {
  let reader;
  process.on('message', message => {
    if (!reader) {
      reader = openReader(message.root, message.addon);
      return;
    }
    const { path, directory, offset, address } = message;
    const reply = path === undefined ? readStreet(reader.survey, directory, offset) : visit(reader.places, address, path);
    void reply.then(value => process.send(value));
  });
  process.on('disconnect', () => process.exit());
}

function category(rows) {
  return { count: rows.length, first: rows[0] ?? null };
}

function summarize({ tracked, doors, unread, rows }) {
  const reason = ({ path, reason, diagnostic, limitations }) =>
    ({ path, reason: diagnostic ?? reason ?? limitations[0] ?? 'No declarations found in this file.' });
  const having = status => category(rows.filter(row => row.status === status).map(reason));
  const symbols = key => rows.filter(row => row[key]).map(row => ({ path: row.path, ...row[key] }));
  const total = key => rows.reduce((sum, row) => sum + row[key], 0);
  const languages = {};
  for (const row of rows) {
    const language = languages[extname(row.path).toLowerCase() || '(none)'] ??=
      { files: 0, enterable: 0, symbols: 0, machinery: 0, signs: {} };
    language.files++;
    language.enterable += Number(row.symbols > 0);
    language.symbols += row.symbols;
    language.machinery += row.machinery;
    // Why each declaration has only a sign, and what kind of declaration it is.
    for (const [reason, kinds] of Object.entries(row.signs ?? {}))
      for (const [kind, count] of Object.entries(kinds)) {
        const total = language.signs[reason] ??= {};
        total[kind] = (total[kind] ?? 0) + count;
      }
  }
  return {
    counts: {
      trackedFiles: tracked.length,
      fileDestinations: rows.length,
      enterableInteriors: rows.filter(row => row.symbols > 0).length,
      supportedSymbols: total('symbols'),
      symbolsWithMachinery: total('machinery'),
    },
    categories: {
      withoutDestination: category(tracked.filter(path => !doors.has(path)).map(path => ({ path,
        reason: 'The survey gives this tracked path no door.' }))),
      unreadFolders: category(unread.map(path => ({ path, reason: 'The survey could not open this folder.' }))),
      refused: having('refused'),
      failed: having('failed'),
      unsupported: having('unsupported'),
      partial: having('partial'),
      withoutDeclarations: category(rows.filter(row => row.status !== 'refused' && row.status !== 'failed' &&
        row.status !== 'unsupported' && !row.symbols && !row.broken).map(reason)),
      brokenRooms: category([...rows.filter(row => row.broken).map(({ path, broken }) => ({ path, reason: broken })),
        ...symbols('unhoused')].sort(byPath)),
      symbolsWithoutMachinery: { count: total('symbols') - total('machinery'), first: symbols('bare')[0] ?? null },
    },
    languages,
  };
}

export async function coverage(checkout, { addon, jobs = 1 }) {
  const started = Date.now();
  const patient = { timeoutMs: 60_000 };
  const root = await realpath((await runGit(resolve(checkout), ['rev-parse', '--show-toplevel'], patient)).trimEnd());
  const listed = await runGit(root, ['ls-files', '--cached', '-z'], patient);
  const tracked = [...new Set(listed.split('\0').filter(Boolean))].sort();
  const players = invite(jobs, root, addon);
  try {
    const { address, doors, unread } = await walkStreets(players, tracked);
    const rows = await players.ask(tracked.filter(path => doors.has(path)).map(path => ({ path, address })));
    // Quick retries share the same busy moment. Ask again once the rush is over.
    for (const [i, { path, status }] of rows.entries())
      if (status === 'refused') [rows[i]] = await players.ask([{ path, address }]);
    const [last] = await players.ask([{ directory: '', offset: 0 }]);
    if (last.address?.head !== address.head || last.address.checkoutId !== address.checkoutId)
      throw new Error('The checkout changed during the report. Run it again.');
    const opened = rows.filter(row => row.analyzer);
    return {
      format: 'bramblewick.coverage/1',
      revision: address.head,
      modified: opened.some(row => row.dirty) ? true : opened.some(row => row.dirty === null) ? null : false,
      analyzers: [...new Set(opened.map(row => row.analyzer))].sort(),
      configurations: [...new Set(opened.map(row => row.configuration))].sort(),
      seconds: Math.round((Date.now() - started) / 1000),
      rules: [
        'A destination is a tracked file with its own surveyed parcel. Folders are not counted.',
        'An enterable interior is a destination whose verified read furnishes a bay for at least one declaration. A notice without rooms is not counted.',
        'Machinery is a workbench built from an analyzed operation. A declaration sign alone is not counted.',
        'These are static reads through the shipped reader and room builders. Walking, collision and rendering need an installed run.',
      ],
      ...summarize({ tracked, doors, unread, rows }),
      files: rows.map(({ analyzer: _, configuration: __, ...row }) => row),
    };
  } finally {
    await players.leave();
  }
}

async function main() {
  const { positionals: [checkout, output, ...extra], values } = parseArgs({ allowPositionals: true,
    options: { addon: { type: 'string' }, jobs: { type: 'string', default: '4' } } });
  const jobs = Number(values.jobs);
  const addon = values.addon ?? process.env.TRACEDECAY_ENGINE_ADDON;
  if (!checkout || !output || extra.length || !addon || !Number.isSafeInteger(jobs) || jobs < 1)
    throw new Error('Usage: node scripts/bramblewick-index/coverage.mjs REPO OUTPUT.json --addon ENGINE.node [--jobs N]');
  const report = await coverage(checkout, { addon: resolve(addon), jobs });
  await writeFile(output, JSON.stringify(report, null, 1) + '\n');
  const { files: _, rules: __, ...summary } = report;
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[2] === '--player' && process.send) play();
else if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

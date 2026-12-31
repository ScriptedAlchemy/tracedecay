import { fork } from 'node:child_process';
import { once } from 'node:events';
import { realpath, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Group } from 'three';
import { createReader } from '../../../plugin/t3/engine.ts';
import { runGit } from '../../../plugin/t3/src/core/git.ts';
import type { CheckoutAddress, ProjectWork } from '../../src/workspaces/agents/squad/model.ts';
import { fileHouse } from '../../src/workspaces/agents/squad/village/fileHouse.ts';
import { functionRoom } from '../../src/workspaces/agents/squad/village/functionRoom.ts';
import { readPlace, type Definition, type SourceFile } from '../../src/workspaces/agents/squad/village/program.ts';
import { displayFloor } from '../../src/workspaces/agents/squad/village/studyMachinery.ts';

// Count what a player can reach. The survey, file reader and room builders are
// the ones the installed world runs, so a door counts only if the game opens it.
const environmentId = 'coverage';
const never = new AbortController().signal;
const byPath = (a: { readonly path: string }, b: { readonly path: string }) => a.path < b.path ? -1 : Number(a.path > b.path);

/** The first message to a player. The ones after it are requests. */
type Invitation = { readonly root: string; readonly addon: string };
type StreetRequest = { readonly directory: string; readonly offset: number };
type FileRequest = { readonly path: string; readonly address: CheckoutAddress };
/** What this report reads from a page of the survey. A refusal has no entries. */
type SurveyPage = Partial<CheckoutAddress> & {
  readonly total?: number; readonly entries?: readonly { readonly path: string; readonly folder: boolean; readonly parcel?: number }[];
};
type Street = { readonly directory: string; readonly entries?: never } | {
  readonly directory: string; readonly address: CheckoutAddress; readonly total: number; readonly size: number;
  readonly entries: readonly { readonly path: string; readonly folder: boolean; readonly door: boolean }[];
};
type Finding = { readonly symbol: string; readonly reason: string };
/** How often each kind of declaration has only a sign, by the reason. */
type Signs = Record<string, Record<string, number>>;
type Row = {
  readonly path: string; readonly status: SourceFile['status'] | 'refused';
  symbols: number; machinery: number;
  /** Only a refused file has a reason, and it has nothing else. */
  readonly reason?: string | undefined;
  readonly digest?: string; readonly analyzer?: string; readonly configuration?: string; readonly dirty?: boolean | null;
  readonly limitations?: readonly string[];
  diagnostic?: string; unhoused?: Finding; bare?: Finding; signs?: Signs; readonly broken?: string;
};
type Reply<Request> = Request extends StreetRequest ? Street : Row;

function openReader({ root, addon }: Invitation) {
  const reader = createReader({ projectId: 'coverage', workspaceRoot: root }, addon);
  return {
    survey: (directory: string, offset: number) =>
      reader.query(null, { survey: { environmentId, directory, offset, branches: false } }) as Promise<SurveyPage>,
    places: (query => reader.query(null, { worldPlaces: { environmentId, ...query } })) as NonNullable<ProjectWork['readPlaces']>,
  };
}
type Reader = ReturnType<typeof openReader>;

// Git reads carry a deadline. On a busy machine a late reply rejects or looks
// like a refusal, so only a repeated one is evidence about the checkout.
async function insist<Answer>(ask: () => Promise<Answer>, refused: (answer: Answer) => boolean) {
  let answer = await ask();
  for (let again = 0; again < 2 && refused(answer); again++) answer = await ask();
  return answer;
}

async function readStreet(survey: Reader['survey'], directory: string, offset: number): Promise<Street> {
  const page = await insist(() => survey(directory, offset).catch((): SurveyPage => ({})), reply => !reply.entries?.length);
  if (!page.entries) return { directory };
  return { directory, address: { checkoutId: page.checkoutId!, head: page.head! }, total: page.total!, size: page.entries.length,
    entries: page.entries.map(({ path, folder, parcel }) => ({ path, folder, door: Number.isSafeInteger(parcel) })) };
}

async function walkStreets(players: Players, tracked: readonly string[]) {
  // Untracked build output also has doors. Skip folders that hold nothing else.
  const owned = new Set(tracked.flatMap(path => Array.from(path.matchAll(/\//g), cut => path.slice(0, cut.index))));
  const doors = new Set<string>(), unread = new Set<string>();
  let address: CheckoutAddress | undefined;
  await players.ask<StreetRequest>([{ directory: '', offset: 0 }], (street, { directory, offset }) => {
    if (!street.entries) {
      unread.add(directory);
      return [];
    }
    address ??= street.address;
    if (street.address.checkoutId !== address.checkoutId || street.address.head !== address.head)
      throw new Error('The checkout changed during the survey. Run the report again.');
    const ahead: StreetRequest[] = [];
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
function furnishFile(file: SourceFile) {
  const rooms = new Set<string>();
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

function hasMachine(definition: Definition) {
  const [station] = displayFloor([definition])[0]!;
  if (!station) return false;
  const workshop = new Group();
  functionRoom(workshop, definition, station.block, undefined, station.index);
  return workshop.children.some(part => part.name === 'function-operation' &&
    part.userData.operationId === station.operation.id);
}

async function visit(places: Reader['places'], address: CheckoutAddress, path: string): Promise<Row> {
  const { index, reason } = await insist<{ index?: Awaited<ReturnType<typeof readPlace>>; reason?: string }>(() => readPlace(places, { ...address, path }, never)
    .then(index => ({ index }), error => ({ reason: error.message.slice(0, 200) })), reply => !reply.index);
  if (!index) return { path, status: 'refused', symbols: 0, machinery: 0, reason };
  const file = index.files.get(path)!;
  const { analyzer, configuration, dirty } = index.program;
  const row: Row = { path, status: file.status, digest: file.digest, analyzer, configuration, dirty,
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
    return { ...row, symbols: 0, machinery: 0, broken: (error as Error).message.slice(0, 200) };
  }
  return row;
}

// Each player process owns one native reader.
function invite(count: number, invitation: Invitation) {
  const team = Array.from({ length: count }, () => {
    const player = fork(import.meta.filename, ['--player'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    player.send(invitation);
    return { player, exited: once(player, 'exit') };
  });
  return {
    // A reply can add requests, so an idle player waits for the last open one.
    async ask<Request extends StreetRequest | FileRequest>(requests: readonly Request[],
      more: (reply: Reply<Request>, request: Request) => readonly Request[] = () => []) {
      const queue = [...requests], replies: Reply<Request>[] = [];
      let next = 0, open = 0;
      let wake = Promise.withResolvers<void>();
      await Promise.all(team.map(async ({ player, exited }) => {
        while (next < queue.length || open) {
          if (next === queue.length) {
            await wake.promise;
            continue;
          }
          const i = next++, request = queue[i]!;
          open++;
          player.send(request);
          const reply = await Promise.race([once(player, 'message'), exited.then(() => undefined)]);
          if (!reply) throw new Error(`The reader stopped at ${'path' in request ? request.path : request.directory || 'the project root'}.`);
          replies[i] = reply[0];
          queue.push(...more(reply[0], request));
          open--;
          wake.resolve();
          wake = Promise.withResolvers<void>();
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

type Players = ReturnType<typeof invite>;

function play() {
  let reader: Reader | undefined;
  process.on('message', (message: Invitation | StreetRequest | FileRequest) => {
    if ('root' in message) {
      reader = openReader(message);
      return;
    }
    const { survey, places } = reader!;
    const reply = 'path' in message ? visit(places, message.address, message.path) : readStreet(survey, message.directory, message.offset);
    void reply.then(value => process.send!(value));
  });
  process.on('disconnect', () => process.exit());
}

function category<Item>(rows: readonly Item[]) {
  return { count: rows.length, first: rows[0] ?? null };
}

function summarize({ tracked, doors, unread, rows }: {
  readonly tracked: readonly string[]; readonly doors: ReadonlySet<string>; readonly unread: readonly string[]; readonly rows: readonly Row[];
}) {
  const reason = ({ path, reason, diagnostic, limitations }: Row) =>
    ({ path, reason: diagnostic ?? reason ?? limitations?.[0] ?? 'No declarations found in this file.' });
  const having = (status: Row['status']) => category(rows.filter(row => row.status === status).map(reason));
  const symbols = (key: 'unhoused' | 'bare') => rows.flatMap(row => row[key] ? [{ path: row.path, ...row[key] }] : []);
  const total = (key: 'symbols' | 'machinery') => rows.reduce((sum, row) => sum + row[key], 0);
  const languages: Record<string, { files: number; enterable: number; symbols: number; machinery: number; signs: Signs }> = {};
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
      brokenRooms: category([...rows.filter(row => row.broken).map(({ path, broken }) => ({ path, reason: broken! })),
        ...symbols('unhoused')].sort(byPath)),
      symbolsWithoutMachinery: { count: total('symbols') - total('machinery'), first: symbols('bare')[0] ?? null },
    },
    languages,
  };
}

export async function coverage(checkout: string, { addon, jobs = 1 }: { readonly addon: string; readonly jobs?: number }) {
  const started = Date.now();
  const patient = { timeoutMs: 60_000 };
  const root = await realpath((await runGit(resolve(checkout), ['rev-parse', '--show-toplevel'], patient)).trimEnd());
  const listed = await runGit(root, ['ls-files', '--cached', '-z'], patient);
  const tracked = [...new Set(listed.split('\0').filter(Boolean))].sort();
  const players = invite(jobs, { root, addon });
  try {
    const { address, doors, unread } = await walkStreets(players, tracked);
    const rows = await players.ask<FileRequest>(tracked.filter(path => doors.has(path)).map(path => ({ path, address })));
    // Quick retries share the same busy moment. Ask again once the rush is over.
    for (const [i, { path, status }] of rows.entries())
      if (status === 'refused') rows[i] = (await players.ask<FileRequest>([{ path, address }]))[0]!;
    const [last] = await players.ask<StreetRequest>([{ directory: '', offset: 0 }]);
    if (!last?.entries || last.address.head !== address.head || last.address.checkoutId !== address.checkoutId)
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
    throw new Error('Usage: node scripts/bramblewick-index/coverage.ts REPO OUTPUT.json --addon ENGINE.node [--jobs N]');
  const report = await coverage(checkout, { addon: resolve(addon), jobs });
  await writeFile(output, JSON.stringify(report, null, 1) + '\n');
  const { files: _, rules: __, ...summary } = report;
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[2] === '--player' && process.send) play();
else if (import.meta.main) main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});

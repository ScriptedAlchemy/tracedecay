import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, rs, type TestContext } from '@rstest/core';
import { isDeepStrictEqual } from 'node:util';
import type { ElementHandle, Locator, Page } from '@playwright/test';
import type { FeatureOperationDeclaration, OrchestrationProjectShell, PluginOperationError, PluginOperationInput, PluginOperationResult } from '@t3tools/contracts';
import type { FeaturePluginIdentity } from '@t3tools/plugin-api/feature';
import type { FeatureInvocationOptions } from '@t3tools/plugin-api/feature-client';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { Program } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import type { projectGraph, projectPlaces, projectSurvey } from '../../src/schema.ts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { identity as expectedIdentity } from '../../src/schema.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { editing } from '../installedVillageHost.mjs';
import { openPanel } from '../openPanel.mjs';
import { ownProcessTest } from '../ownProcess.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';
import {
  builtInTour, checkGraphReads, gateOf, placeProgram, plant, sha256, street, streetSize, tourWorkshops,
} from '../projectTravelWorld.mjs';

type CaseId = keyof typeof cases;
type ProjectLabel = { id: string; label: string };
type Project = ProjectLabel & {
  paths: string[];
  resident?: string;
  editing?: string;
  sources?: Record<string, string>;
  destination?: { path: string; definition: string };
  graphs?: Record<string, string>;
  links?: string[][];
  calls?: string[][];
};
type TourWorld = { projects: Project[]; listedOnly?: ProjectLabel[]; strideMs?: number; jumpAfterMs?: number };
type Road = {
  value: string; label: string | null; path?: string; checkoutId?: string; projectId?: string; landing?: string; civic?: boolean;
};
type Route = { environmentId: string; projectId: string; threadId?: string | undefined };
type Visit = { from: string; destination: string; qualifiedPageId: string; scope: Route | null };
type Survey = typeof projectSurvey.output.Type;
type PlacesPage = Extract<typeof projectPlaces.output.Type, { state: 'page' }>;
type Graph = typeof projectGraph.output.Type;
type ReadInput = Partial<{ directory: string; offset: number; locate: string; path: string; checkoutId: string; head: string; generation: string; paths: string[] }>;
type ReadValue = Partial<Pick<Survey, 'head' | 'total' | 'checkoutId' | 'partial' | 'entries'>> & { state?: string };
type ReadResult = ({ ok: true; value: ReadValue; code?: never; reason?: never } |
  { ok: false; value?: never; code: string; retryable: boolean; reason?: string });
type OperationCall = {
  operationId: string; operationVersion: string; input: ReadInput; scope: Route; route?: string; result?: ReadResult; defect?: string;
};
type SurveyCall = OperationCall & { result: { ok: true; value: Survey } };
type PlacesCall = OperationCall & { result: { ok: true; value: PlacesPage } };
type GraphCall = OperationCall & { result: { ok: true; value: Graph } };
type Principal = Awaited<ReturnType<typeof fixtureHost>>['principal'];
type Runtime = {
  catalog: readonly (FeaturePluginIdentity & { generation: string; available: boolean })[];
  invoke: (request: Omit<PluginOperationInput, 'scope' | 'input'> & { scope: Route; input: unknown }, principal: Principal) =>
    Effect.Effect<PluginOperationResult, PluginOperationError & { reason?: unknown }>;
};
type ProjectStore = { listShells: () => Effect.Effect<readonly OrchestrationProjectShell[], unknown> };
type ProjectsRow = Pick<OrchestrationProjectShell, 'id' | 'title' | 'workspaceRoot' | 'createdAt'> &
  { environmentId: string; archivedAt: OrchestrationProjectShell['archivedAt'] | null; isScratch: boolean };
type TourInvoke = (plugin: FeaturePluginIdentity, operationId: string, operationVersion: string, input: unknown, scope: Route,
  deadlineMs?: number, route?: string) => Promise<ReadResult>;
type BrowserInvoke = (plugin: FeaturePluginIdentity, operation: Pick<FeatureOperationDeclaration, 'localId' | 'version'>,
  input: unknown, options: FeatureInvocationOptions) => ReturnType<TourInvoke>;
type BrowserClient = {
  availability: () => { available: boolean }; commandAvailability: () => { available: boolean }; invoke: BrowserInvoke;
};
type Navigation = {
  readProject: BrowserInvoke;
  getSnapshot: () => readonly { projectId: string; label: string }[];
  subscribe: () => () => void;
  openProject: (projectId: string, qualifiedPageId: string) => Promise<
    { status: 'completed' } | { status: 'refused'; reason: 'inactive' | 'unavailable' }>;
};
type Matrix = { toArray: () => Coordinates; elements: Coordinates };
type Coordinates = [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
type Point = [number, number, number];
type Vector = {
  x: number; y: number; z: number; clone: () => Vector; min: (at: Vector) => void; max: (at: Vector) => void;
  set: (x: number, y: number, z: number) => Vector; toArray: () => Point; project: (camera: Camera) => Vector;
  setFromMatrixPosition: (matrix: Matrix) => Vector;
  fromBufferAttribute: (attribute: { count: number }, index: number) => Vector;
};
type SceneNode = {
  id: number; name: string; uuid: string; position: Vector; matrixWorld: Matrix; children: SceneNode[];
  geometry?: { getAttribute: (name: string) => { count: number } | undefined };
  userData: { threadId?: string; visit?: { key: string }; role?: string };
  updateWorldMatrix: (parents: boolean, children: boolean) => void;
  getObjectByName: (name: string) => SceneNode | undefined;
  traverse: (visit: (node: SceneNode) => void) => void;
  traverseVisible: (visit: (node: SceneNode) => void) => void;
  localToWorld: (point: Vector) => Vector;
};
type Camera = SceneNode & { projectionMatrix: Matrix; aspect: number; isPerspectiveCamera: boolean };
type Scene = SceneNode & {
  isScene: boolean; background: EventTarget;
  onAfterRender: (renderer: { domElement: HTMLCanvasElement }, world: Scene, camera: Camera) => void;
};
type WalkerPose = { scene: number; actor: number; matrix: Coordinates; feet: Point; eye: Point; camera: number; world: Coordinates; projection: Coordinates };
type GatePose = WalkerPose & { door: number; sign: number; foundation: Coordinates };
type MountedDoor = { key: string; building: number; sign: number; foundation: number[] };
type GateExpectation = { turnFrom?: Coordinates; address?: string; above?: Point; back?: Point };
type Viewport = readonly [number, number, number, number];
type SquareFrame = {
  aspect: number | undefined; visible: boolean | undefined; view: string | undefined; scene: string | undefined;
} & (
  | { ready: true; size: Viewport; rendered: WalkerPose; presented: WalkerPose }
  | { ready: false; size: Viewport | undefined; rendered: WalkerPose | undefined; presented: WalkerPose | undefined }
);
type FreeWalk = {
  width: number; touch: boolean; start?: FramedPose; free?: FramedPose; restored?: FramedPose; harbor?: FramedPose;
  returned?: FramedPose; trace?: unknown; last?: SquareFrame | null;
};
type FramedPose = WalkerPose & { size: Viewport };
type ViewEvent = {
  event: Event; type: string; at: number; time: number; trusted: boolean; detail: number;
  pointer: number; kind: string; touch: boolean | undefined; point: number[];
  target: string | null; bounds: number[]; pressed: string | null;
};
type WorkshopDoor = { path: string; checkoutId: string; value: string; pose: WalkerPose; walk: ElementHandle; lateral: number; panel: boolean; size: Viewport };
type TourResult = { surveyed: Project[]; entered: Project[]; withdrawn?: { checkoutId: string; head: string } };

declare const window: Window & {
  __THREE_DEVTOOLS__: EventTarget;
  tourInvoke: TourInvoke;
  tourProjects: () => Promise<ProjectsRow[]>;
  tourPlaces: () => Promise<ProjectLabel[]>;
  tourVisit: (from: string, destination: string, qualifiedPageId: string) => Promise<Route | null>;
  tourPageScope: (options: { page: { id: string; kind: string }; scope: Route }) => Route | null;
  tourProjectReads: (options: {
    environmentId: string; rows: ProjectsRow[]; isCurrent: () => boolean;
    entry: Pick<FeaturePluginIdentity, 'pluginId' | 'releaseId'> & { id: string; instanceId: string }; invoke: BrowserInvoke;
  }) => BrowserInvoke;
  mount: (client: BrowserClient, props: { scope: Route; projectNavigation: Navigation; actions?: object; key?: string;
    pageInstance?: object; openPluginView?: () => Promise<boolean> }, kind?: string) => Promise<void>;
  showPanel: (scope: Route) => Promise<void>;
  showPage: (scope: Route) => Promise<void>;
  renderedWalker: (atCurrentPose?: boolean) => WalkerPose | undefined;
  renderedGate: (key: string, stopped?: boolean) => GatePose | undefined;
  squareFrame: () => SquareFrame;
  agentsAtDoors: () => { threadId: string; door: string }[] | undefined;
  gateBoards: (key: string) => Record<string, Point[]>;
  bodyPoints: (role: string) => Point[];
  hasDoor: (key: string) => boolean;
  mountedDoors: () => MountedDoor[];
  observeDeparture: () => void;
  sceneDisposed: (id: number) => boolean;
  crossingFrames?: WalkerPose[];
  finishViewTrace?: () => unknown;
};

// What is real here and what stands in for T3's web shell.
//
// Real: the web remote of the installed package, T3's FeatureRuntime, project store and project workers, the
// packaged Node artifact with its native engine, and Git reading repositories this test plants in a temporary
// directory. Every roster, directory survey and graph read in the page goes through runtime.invoke.
//
// Partly simulated: the shell around the remote. Its project list and visits are built here to the contract
// of T3's useProjectNavigation. Its places are the host project store's rows, a visit is refused unless the page
// ID is this release's navigation page and the destination is in that store, and an accepted visit renders the
// page with the scope that T3's own pluginPageLink and validatePluginPageSearch produce. Every read of another
// project, such as crossing into its region, goes through T3's own bindProjectNavigation, which checks the scope,
// access, release, listed destination and owner lifetime. T3's router and session checks are not run here.
// T3 covers those in HostWorkspacePanel.browser.test.tsx, and installedWorld.test.ts runs the real router.

// Optional JSON with other worlds, each a project ID, a label, a list of repository paths and optional sources
// for some of them. Other paths are planted as empty files. Without it the worlds of projectTravelWorld.mjs are used.
// The first and third projects each need a destination, so the cases check both file-gate returns.
const worldsFile = process.env.TRACEDECAY_TOUR_WORLDS;
// Optional directory for screenshots and a log of every runtime read. Each case writes its own subdirectory.
const evidenceRoot = process.env.TRACEDECAY_TOUR_EVIDENCE;

const configureHost = navigationHost(join(import.meta.dirname, '../projectTravelWeb.mjs'));

const firstFolder = (paths: string[]) => {
  const folder = street(paths, '').first.find(entry => entry.folder);
  assert.ok(folder, 'A tour world needs a folder on its first street.');
  return folder.path;
};

// Streets keep permanent places hundreds of units inland, and a case walks there from the quay at walking speed.
// Each case therefore opens the project it is about instead of walking on from the previous one.
const cases = {
  worktree: 'a surveyed worktree has a two-way landing independent of the current checkout’s imports',
  crossing: 'a walk crosses into another project on foot and opens it at its root',
  hall: 'a project hall returns to the folder gate and visits another project',
  refusal: 'a refused visit leaves the walker in place, and a reload keeps only each scope’s resident',
  thread: 'a project page returns to the file gate its thread panel left',
  file: 'a project page returns to its own file gate and keeps the shared coast',
};
// Each case renders WebGL and runs its own host. More than this beside other work slows every walk.
// A caller that runs nothing else at the time can ask for more.
const together = Number(process.env.TD_TRAVEL_CASES) || Math.max(1, Math.floor(availableParallelism() / 6));
rs.setConfig({ maxConcurrency: together });
describe.concurrent('installed project travel', () => {
  for (const [id, name] of Object.entries(cases) as [CaseId, string][]) ownProcessTest(import.meta.filename, name, {
    timeout: worldsFile ? 1_200_000 : 420_000,
    skip: (!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || !process.env.T3_ROOT) &&
      'Requires an installed TraceDecay distribution and T3_ROOT.',
  }, (t: TestContext) => travel(t, id));
});

function worktreeTour(): TourWorld {
  const paths = ['main.ts', 'routes.ts'];
  const links = [['main.ts', 'routes.ts']];
  return { projects: [
    { id: 'orchard', label: 'Orchard', resident: 'Gardener', paths, links, sources: {
      'main.ts': "import { route } from './routes';\nexport const path = route;\n",
      'routes.ts': "export const route = '/orchard';\n",
    } },
    { id: 'grove', label: 'Grove', paths, links },
  ] };
}

async function travel(t: TestContext, id: CaseId) {
  const evidence = evidenceRoot && join(evidenceRoot, id);
  const linked = id === 'worktree';
  const world: TourWorld = linked ? worktreeTour() : worldsFile ? JSON.parse(await readFile(worldsFile, 'utf8')) : builtInTour;
  if (!linked) assert.ok(world.projects.length >= 3, 'A tour needs three projects.');
  const origin = world.projects[0]!;
  const second = world.projects[1]!;
  const third = world.projects[2]!;
  const routes: Map<Project, string[]> = linked ? new Map() : tourWorkshops(world);
  const folders = routes.get(origin)!;
  const refusedPlace = world.listedOnly?.[0];
  // A walk must reach its gate within this time, by a held key or guided. Both advance by a bounded step per
  // drawn frame, so a busy machine walks more slowly. A larger world may allow a jump after it.
  const strideMs = world.strideMs ?? 60_000;
  const jumpAfterMs = world.jumpAfterMs;

  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store);
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { enabled: boolean; release: FeaturePluginRelease }[] } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.enabled && row.release.pluginId === expectedIdentity.pluginId);
  assert.ok(selected);
  const { release } = selected;
  const { pluginId, releaseId, hostApiVersion } = release;
  const identity = { pluginId, releaseId, hostApiVersion };
  const remote = dirname(join(store, '..', 'public', release.artifacts.web!.entry));

  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-project-travel-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const git = (cwd: string, args: string[], input?: string | Buffer) => execFileSync('git', args, {
    cwd, ...(input !== undefined && { input }), encoding: 'utf8', maxBuffer: 1 << 28,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  const commit = (root: string, message: string) => git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', message]);
  const planted = new Map<string, { root: string; head: string }>();
  for (const project of world.projects) {
    const root = join(scratch, 'worlds', project.id);
    if (linked && project === second) {
      const primary = planted.get(origin.id)!;
      git(primary.root, ['worktree', 'add', '-q', '-b', 'sprout', root]);
      planted.set(project.id, { root, head: primary.head });
      continue;
    }
    await mkdir(root, { recursive: true });
    git(root, ['init', '-q', '-b', 'main', '--template=']);
    plant(git, root, project);
    git(root, ['checkout-index', '-a', '-q']);
    commit(root, project.label);
    planted.set(project.id, { root, head: git(root, ['rev-parse', 'HEAD']) });
  }

  const host = await fixtureHost(t, origin.id, release);
  const { environmentId } = host;
  const threadOf = (project: Project) => project.resident && project.id + '-thread';
  const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
  const iso = DateTime.formatIso(now);
  await host.run(Effect.gen(function* () {
    const sink = yield* host.Sink.EventSinkV2;
    for (const project of world.projects) {
      const commandId = 'create-' + project.id;
      yield* sink.commitProjectCommand({
        commandId, projectId: project.id, commandType: 'project.create', acceptedAt: now,
        event: {
          eventId: 'created-' + project.id, aggregateKind: 'project', aggregateId: project.id, commandId,
          causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.created',
          payload: { projectId: project.id, title: project.label, workspaceRoot: planted.get(project.id)!.root,
            trackedFolders: [], defaultModelSelection: null, scripts: [], createdAt: iso, updatedAt: iso },
        },
      });
      if (project.resident) yield* sink.write({ events: [
        host.threadCreated({ projectId: project.id, threadId: threadOf(project) }, { title: project.resident }),
        ...(project.editing ? editing(threadOf(project), project.editing) : []),
      ] });
    }
  }), host.infrastructure);
  assert.ok(origin.resident, 'The first project needs a resident, because the walk starts in its thread panel.');

  const page = await openPanel(t, { remote, configureHost, pageOptions: { viewport: { width: 460, height: 840 }, hasTouch: true } });
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let shots = 0;
  const shot = async (name: string) => {
    if (!evidence) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(evidence, String(++shots).padStart(2, '0') + '-' + name + '.png') });
  };
  const squareShot = async (name: string) => {
    if (!evidence) return;
    await page.waitForFunction(() => window.squareFrame().ready);
    await shot(name);
  };
  if (evidence) await mkdir(evidence, { recursive: true });

  const { load } = serverImports();
  const projectStore = await load('orchestration-v2/ProjectStore');
  const calls: OperationCall[] = [];
  let withheld: { projectId: string; released: Promise<void> } | undefined;
  const visits: Visit[] = [];
  const walks: { road: string | null; ms: number; guided?: boolean; jumped?: boolean }[] = [];
  const covered: { place: string; control: string | null; share: number; center: boolean; under: string }[] = [];
  const inspections: { project: string }[] = [];
  const gates: { pose: WalkerPose; viewport: number[] }[] = [];
  const freeWalks: FreeWalk[] = [];

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const projects = yield* (projectStore.ProjectStoreV2 as Effect.Effect<ProjectStore>);
    const active = runtime.catalog[0]!;
    assert.equal(active.available, true, 'The installed release must activate in T3’s runtime.');
    assert.equal(active.releaseId, releaseId);
    const binding = { ...identity, generation: active.generation };
    const execute = Effect.runPromiseWith(yield* Effect.context());
    const stored = () => execute(projects.listShells());

    yield* Effect.promise(async () => {
      const tourInvoke: TourInvoke = async (plugin, operationId, operationVersion, input, scope, deadlineMs, route) => {
        assert.deepEqual(plugin, identity);
        const call: OperationCall = { operationId, operationVersion, input: input as ReadInput, scope, ...(route && { route }) };
        calls.push(call);
        if (operationId === 'project-map' && scope.projectId === withheld?.projectId) await withheld.released;
        try {
          call.result = await execute(runtime.invoke({
            ...binding, scope, operationId, operationVersion, input, requestId: 'tour-' + calls.length,
            ...(deadlineMs !== undefined && { deadlineMs }),
          }, host.principal).pipe(
            Effect.map(({ value }) => ({ ok: true as const, value: value as ReadValue })),
            Effect.catch(error => Effect.succeed({ ok: false as const, code: error.code, retryable: error.retryable,
              reason: String((error.pluginError as { reason?: unknown } | undefined)?.reason ?? error.reason ?? error._tag ?? error.name) })),
          ));
        } catch (error) {
          // A defect inside the host reaches the page as an unavailable read and fails the tour at its end.
          call.result = { ok: false, code: 'unavailable', retryable: false };
          call.defect = String((error as Error | undefined)?.message ?? error).slice(0, 200);
        }
        return call.result;
      };
      await page.exposeFunction('tourInvoke', tourInvoke);
      // The rows T3's project navigation derives its destinations from.
      await page.exposeFunction('tourProjects', async () => (await stored()).map(row => ({
        environmentId, id: row.id, title: row.title, archivedAt: row.archivedAt ?? null, isScratch: false,
        workspaceRoot: row.workspaceRoot, createdAt: row.createdAt,
      })));
      await page.exposeFunction('tourPlaces', async () => [
        ...(await stored()).filter(row => row.archivedAt == null).map(({ id, title }) => ({ id, label: title })),
        ...(world.listedOnly ?? []),
      ]);
      await page.exposeFunction('tourVisit', async (from: string, destination: string, qualifiedPageId: string) => {
        const target = release.contributions.find(row =>
          row.kind === 'navigation.page' && pluginId + '/' + row.localId === qualifiedPageId);
        const rows = await stored();
        const allowed = !!target && [from, destination].every(id => rows.some(row => row.id === id && row.archivedAt == null));
        const scope = allowed ? await page.evaluate(args => window.tourPageScope(args), {
          page: { id: qualifiedPageId, kind: target!.kind },
          scope: { environmentId, projectId: destination },
        }) : null;
        visits.push({ from, destination, qualifiedPageId, scope });
        return scope;
      });
      const install = () => page.evaluate(({ identity, pageId }) => {
        const disposed = new Set<number>();
        let frame: Scene | undefined, canvas: HTMLCanvasElement | undefined, lens: Camera | undefined;
        let rendered: WalkerPose | undefined, presented: WalkerPose | undefined;
        // Software rendering stages an offscreen draw. The street publishes
        // data-view only when that draw reaches the canvas.
        const presentation = new MutationObserver(() => { presented = rendered; });
        window.__THREE_DEVTOOLS__ = new EventTarget();
        window.__THREE_DEVTOOLS__.addEventListener('observe', event => {
          const scene = (event as CustomEvent<Scene>).detail;
          if (!scene.isScene) return;
          const after = scene.onAfterRender;
          scene.onAfterRender = function (renderer, world, camera) {
            after.call(this, renderer, world, camera);
            if (camera.isPerspectiveCamera && renderer.domElement.isConnected) {
              frame = scene;
              if (canvas !== renderer.domElement) {
                presentation.disconnect();
                canvas = renderer.domElement;
                presented = undefined;
                presentation.observe(canvas, { attributes: true, attributeFilter: ['data-view'] });
              }
              lens = camera;
              // A key event can already have moved the actor and lens while
              // the next GPU submission waits. Compare one completed draw.
              const actor = scene.getObjectByName('actor');
              rendered = actor && {
                scene: scene.id, actor: actor.id, matrix: actor.matrixWorld.toArray(),
                feet: actor.position.clone().setFromMatrixPosition(actor.matrixWorld).project(camera).toArray(),
                eye: camera.position.toArray(), camera: camera.id,
                world: camera.matrixWorld.toArray(), projection: camera.projectionMatrix.toArray(),
              };
              if (rendered && window.crossingFrames) window.crossingFrames.push(rendered);
            }
          };
        });
        window.renderedWalker = (atCurrentPose = false) => {
          if (!rendered || disposed.has(rendered.scene)) return;
          if (atCurrentPose) {
            const actor = frame!.getObjectByName('actor');
            if (actor?.id !== rendered.actor || lens!.id !== rendered.camera) return;
            // Gate controls can mount before the stopped actor and camera have been drawn.
            actor.updateWorldMatrix(true, false);
            lens!.updateWorldMatrix(true, false);
            const matches = (drawn: readonly number[], current: readonly number[]) => drawn.every((value, i) => Object.is(value, current[i]));
            if (!matches(rendered.matrix, actor.matrixWorld.elements) ||
              !matches(rendered.eye, lens!.position.toArray()) ||
              !matches(rendered.world, lens!.matrixWorld.elements) ||
              !matches(rendered.projection, lens!.projectionMatrix.elements)) return;
          }
          return rendered;
        };
        window.squareFrame = () => {
          const size = canvas && [canvas.clientWidth, canvas.clientHeight, canvas.width, canvas.height] as const;
          const visible = canvas?.isConnected && canvas.checkVisibility({ visibilityProperty: true });
          const view = canvas?.dataset.view;
          const scene = canvas?.dataset.scene;
          const ready = visible && view === 'walk' && scene === 'street' && size!.every(n => n > 0) &&
            lens!.aspect === size![0] / size![1] && presented === rendered && window.renderedWalker(true);
          return { size, aspect: lens?.aspect, visible, view, scene, rendered, presented, ready: !!ready } as SquareFrame;
        };
        window.agentsAtDoors = () => {
          if (!frame) return;
          const agents: { threadId: string; door: string }[] = [];
          frame.traverse(node => {
            const { threadId, visit } = node.userData;
            if (threadId && visit) agents.push({ threadId, door: visit.key });
          });
          return agents;
        };
        /** Points across a project's name and its two notices on the front of its gate, as drawn, from -1 to 1. */
        window.gateBoards = key => {
          const boards: Record<'name' | 'left' | 'right', { node: SceneNode; at: Vector }[]> = { name: [], left: [], right: [] };
          frame!.getObjectByName('directory-sign-' + key)!.traverse(node => {
            const points = node.geometry?.getAttribute('position');
            for (let i = 0; points && i < points.count; i++) {
              const at = node.position.clone().fromBufferAttribute(points, i);
              const board = at.z < 0 ? undefined : at.y > 3.3 ? 'name' : at.y < 2.05 ? at.x < 0 ? 'left' : 'right' : undefined;
              if (board) boards[board].push({ node, at });
            }
          });
          return Object.fromEntries(Object.entries(boards).map(([board, corners]) => {
            if (!corners.length) return [board, []];
            const least = corners[0]!.at.clone(), most = least.clone();
            for (const { at } of corners) { least.min(at); most.max(at); }
            // The lettering of a name fills the middle of its board. A notice is lettered from edge to edge.
            const [across, down] = board === 'name' ? [[.08, .25, .42, .58, .75, .92], [.3, .5, .7]] : [[0, .25, .5, .75, 1], [0, .5, 1]];
            return [board, across.flatMap(u => down.map(v => corners[0]!.node.localToWorld(
              least.clone().set(least.x + (most.x - least.x) * u, least.y + (most.y - least.y) * v, most.z)).project(lens!).toArray()))];
          }));
        };
        /** Where a character's feet, waist and head were drawn, across and up the canvas from -1 to 1. */
        window.bodyPoints = role => {
          let body: SceneNode | undefined;
          frame!.traverseVisible(node => { if (node.userData.role === role) body ??= node; });
          if (!body) return [];
          const origin = body.position.clone();
          const height = role === 'traveller' ? 1 : 2.2;
          return [.1, .5, .9].map(share => body!.localToWorld(origin.clone().set(0, share * height, 0)).project(lens!).toArray());
        };
        window.hasDoor = key => !!frame?.getObjectByName(key);
        window.mountedDoors = () => {
          const mounted: MountedDoor[] = [];
          frame!.traverseVisible(node => {
            if (node.name.startsWith('directory-sign-')) {
              const key = node.name.slice('directory-sign-'.length);
              const building = frame!.getObjectByName(key)!;
              mounted.push({ key, building: building.id, sign: node.id,
                foundation: building.matrixWorld.toArray().slice(12, 15) });
            }
          });
          return mounted;
        };
        window.renderedGate = (key, stopped = false) => {
          const building = frame?.getObjectByName(key);
          if (stopped && (!canvas?.isConnected || canvas.dataset.scene !== 'street' ||
            canvas.dataset.gate !== key || canvas.dataset.building !== building?.uuid)) return;
          // An entrance has no house sign. Its arch is the first thing built on the spot.
          const sign = building?.getObjectByName('directory-sign-' + key) ?? building?.children[0];
          const walker = window.renderedWalker(stopped);
          if (walker && sign) return { ...walker, door: building!.id, sign: sign.id, foundation: building!.matrixWorld.toArray() };
        };
        window.observeDeparture = () => {
          const id = frame!.id;
          frame!.background.addEventListener('dispose', () => disposed.add(id));
        };
        window.sceneDisposed = id => disposed.has(id);

        const client: BrowserClient = {
          availability: () => ({ available: true }),
          commandAvailability: () => ({ available: false }),
          invoke: (plugin, operation, input, options) => window.tourInvoke(
            plugin, operation.localId, operation.version, input, options.scope, options.deadlineMs),
        };
        let lease = 0;
        // T3 gives each render its own navigation and refuses one kept from before a route change.
        const navigation = async (scope: Route) => {
          const held = ++lease;
          const empty = Object.freeze([]);
          const projects = Object.freeze((await window.tourPlaces()).map(({ id, label }) => ({ projectId: id, label })));
          const readProject = window.tourProjectReads({
            environmentId: scope.environmentId, rows: await window.tourProjects(), isCurrent: () => held === lease,
            entry: { id: pageId, pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'tour' },
            invoke: (plugin, operation, input, options) => window.tourInvoke(plugin, operation.localId,
              operation.version, input, options.scope, options.deadlineMs, 'project-navigation'),
          });
          return Object.freeze({
            readProject,
            getSnapshot: () => held === lease ? projects : empty,
            subscribe: () => () => {},
            async openProject(projectId: string, qualifiedPageId: string) {
              if (held !== lease) return { status: 'refused' as const, reason: 'inactive' as const };
              const next = await window.tourVisit(scope.projectId, projectId, qualifiedPageId);
              if (!next || held !== lease) return { status: 'refused' as const, reason: 'unavailable' as const };
              await window.showPage(next);
              return { status: 'completed' as const };
            },
          });
        };
        window.showPanel = async scope => window.mount(client, {
          scope, actions: {}, projectNavigation: await navigation(scope),
        });
        // T3 replaces the keyed feature provider for each owner. Only the page
        // identity survives that remount, including on a return visit.
        const pageInstance = Object.freeze({});
        window.showPage = async scope => window.mount(client, {
          key: JSON.stringify([scope.environmentId, scope.projectId, scope.threadId]), pageInstance,
          scope, openPluginView: async () => false, projectNavigation: await navigation(scope),
        }, 'navigation.page');
      }, { identity, pageId: pluginId + '/squad' });
      await install();

      const street$ = page.getByRole('group', { name: 'Walk Bramblewick' });
      const footpath = street$.getByRole('combobox', { name: 'Village footpath' });
      const sign = street$.locator('.td-walk-sign strong');
      // The walk is disabled until its coast stands. Keys pressed before that are dropped.
      const zone = (name: string) => page.locator('.td-walk[data-zone="' + name + '"]:not([aria-disabled="true"])');
      const button = (name: string, parent: Page | Locator = page) => parent.getByRole('button', { name, exact: true });
      const town = page.locator('.td-town[data-ready=true]');
      const streetSizeInPixels = () => town.locator('canvas[data-view="walk"]').evaluate(canvas =>
        [canvas.clientWidth, canvas.clientHeight, (canvas as HTMLCanvasElement).width, (canvas as HTMLCanvasElement).height] as const);
      const selectedAgent = page.getByRole('region', { name: 'Selected agent' }).locator('h3');
      // The overview offers this control only while a resident is selected, whether or not a drawer is open.
      const agentDetails = page.getByRole('button', { name: 'Agent details', exact: true });
      const remembered = () => page.evaluate(() =>
        JSON.parse(sessionStorage.getItem('tracedecay.workspace.selection') ?? '[]').map(([panel]: [string]) => JSON.parse(panel)) as [string, string, string | null][]);
      const choose = async (resident: string | undefined) => {
        await button('Residents').click();
        await page.getByRole('region', { name: 'Agent roster' })
          .getByRole('button', { name: new RegExp('^' + resident + ',') }).click();
        assert.equal(await selectedAgent.textContent(), resident);
      };
      const chosen = async (resident: string | undefined) => {
        // A project page opens the details of its remembered resident. A thread panel leaves them closed.
        await agentDetails.waitFor();
        if (await agentDetails.getAttribute('aria-expanded') !== 'true') await agentDetails.click();
        assert.equal(await selectedAgent.textContent(), resident);
      };
      const projectLabel = (project: ProjectLabel) => {
        const twins = [...world.projects, ...(world.listedOnly ?? [])].filter(other => other.label === project.label);
        return 'Project · ' + (twins.length > 1 ? [project.label, environmentId, project.id].join(' · ') : project.label);
      };
      const projectRoad = (project: ProjectLabel) => JSON.stringify(['project', project.id]);
      const roads = async (): Promise<Road[]> => (await footpath.locator('option').evaluateAll(options =>
        options.map(option => ({ value: (option as HTMLOptionElement).value, label: option.textContent })))).map(road => {
        try {
          const [kind, owner, path] = JSON.parse(road.value);
          if (kind === 'path') return { ...road, checkoutId: owner, path };
          return kind === 'project' ? { ...road, projectId: owner } : { ...road, landing: kind, checkoutId: owner };
        } catch {
          return { ...road, civic: true };
        }
      });
      const projectGates = async () => (await roads()).filter(road => road.projectId);
      const mapReads = (since: number, project: Project, operationId: string, directory: string) => calls.slice(since).filter((call): call is SurveyCall =>
        call.operationId === operationId && call.scope.projectId === project.id &&
        call.input.directory === directory && call.input.offset === 0 && call.result?.ok === true);

      async function surveyed(project: Project, directory: string, operationId: string, since: number, located?: SurveyCall) {
        const { all } = street(project.paths, directory);
        const index = located ? all.findIndex(entry => entry.path === located.input.locate) : 0;
        assert.ok(index >= 0);
        const offset = index - index % streetSize;
        const expected = all.slice(offset, offset + streetSize);
        // The root has a signpost. A folder is listed by the gate that opens on it.
        const signs = [...(directory || offset ? [] : ['Project root']),
          ...expected.map(entry => entry.folder ? gateOf(project.paths, entry.path) : entry.path)];
        await street$.getByRole('navigation', { name: 'Repository streets' }).waitFor({ state: 'attached' });
        await page.waitForFunction(first => [...document.querySelectorAll('[aria-label="Village footpath"] option')]
          .some(option => option.textContent === first), signs[0]);
        // A street the walker approached earlier was already read.
        // Every root is listed as "Project root", so the option above can still be the last project's.
        const read = await rs.waitFor(() => {
          const read = located ?? mapReads(since, project, operationId, directory)[0] ??
            mapReads(0, project, operationId, directory).at(-1);
          assert.ok(read, `${operationId} read ${directory || 'the root'} of ${project.id} through the runtime`);
          return read;
        }, { timeout: 20_000 });
        const { value } = read.result;
        assert.equal(value.head, planted.get(project.id)!.head, 'the survey names the planted commit');
        assert.equal(value.branch, 'main');
        assert.equal(value.total, all.length);
        assert.deepEqual(value.entries.map(({ path, folder, files }) => ({ path, folder, files })), expected);
        // The read is recorded as T3 answers it, before the page has drawn it.
        const shown = await rs.waitFor(async () => {
          const shown = (await roads()).filter(road => road.path !== undefined);
          const own = shown.filter(road => road.checkoutId === value.checkoutId).map(road => road.label);
          assert.deepEqual(own.filter(label => signs.includes(label!)), signs, 'every address of the street is listed in order');
          return shown;
        }, { timeout: 20_000 });
        // Neighbouring streets of this checkout and of other projects may be loaded too, each door once.
        assert.equal(new Set(shown.map(road => road.value)).size, shown.length, 'no door is listed twice');
        for (const road of shown.filter(road => road.path && road.checkoutId === value.checkoutId))
          assert.ok(project.paths.some(path => path === road.path || path.startsWith(road.path + '/')),
            `${road.path} is not in ${project.id}`);
        return value;
      }

      /** Chooses a road at the square with the left and right arrow keys alone. */
      async function turnTo(value: string) {
        await zone('Market square').waitFor();
        await street$.focus();
        const all = await roads();
        const to = all.findIndex(road => road.value === value);
        assert.ok(to >= 0, 'no footpath ' + value);
        const current = await footpath.inputValue();
        const at = all.findIndex(road => road.value === current);
        assert.ok(at >= 0);
        const right = (to - at + all.length) % all.length;
        const key = right <= all.length - right ? 'ArrowRight' : 'ArrowLeft';
        for (let presses = Math.min(right, all.length - right); presses > 0; presses--) await page.keyboard.press(key);
        assert.equal(await footpath.inputValue(), value, 'the arrow keys chose the road');
        return all[to]!;
      }

      /** Guides long project approaches and walks local paths with the up arrow. */
      async function walkTo(value: string) {
        const road = await turnTo(value);
        const started = Date.now();
        if (road.projectId) {
          await button('Walk to gate', street$).click();
          await zone('Gate').and(page.locator(':not([data-follow="walking"])')).waitFor({ timeout: strideMs });
          assert.equal(await sign.textContent(), road.label);
          walks.push({ road: road.label, ms: Date.now() - started, guided: true });
          return road;
        }
        let jumped = false;
        await page.keyboard.down('ArrowUp');
        try {
          await page.locator('.td-walk:not([data-zone="Market square"])').waitFor();
          if (evidence && road.path) await shot('street-approach');
          await zone('Gate').waitFor({ timeout: jumpAfterMs ?? strideMs }).catch(error => {
            if (!jumpAfterMs) throw error;
            jumped = true;
          });
        } finally {
          await page.keyboard.up('ArrowUp');
        }
        if (jumped) {
          await button('Go to gate', street$).click();
          await zone('Gate').waitFor();
        }
        assert.equal(await sign.textContent(), road.label);
        walks.push({ road: road.label, ms: Date.now() - started, jumped });
        return road;
      }

      async function checkLanding(address: string) {
        await page.waitForFunction(key => {
          const gate = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
          return gate?.querySelector<HTMLElement>('.td-walk-sign strong')?.title === key;
        }, address, { timeout: strideMs });
      }

      /** Presses the step-right key at a gate until the wanted door has been reached. No control changes the page. */
      async function strollTo(project: Project, path: string, checkoutId: string) {
        const value = JSON.stringify(['path', checkoutId, path]);
        if ((await roads()).some(road => road.value === value)) return;
        const start = (await roads()).find(road => road.checkoutId === checkoutId && road.path !== undefined);
        assert.ok(start, project.id + ' has no surveyed road toward ' + path);
        await walkTo(start.value);
        const visited = new Set<string | null>([start.value]);
        while (await street$.getAttribute('data-road') !== value) {
          const here = await street$.getAttribute('data-road');
          await street$.getByRole('button', { name: 'Walk to next door' }).waitFor();
          await page.keyboard.press('ArrowRight');
          await page.waitForFunction(from => {
            const gate = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
            return gate && gate.dataset.road !== from;
          }, here, { timeout: strideMs });
          const next = await street$.getAttribute('data-road');
          assert.ok(!visited.has(next), 'the road ahead never loops before ' + path);
          visited.add(next);
        }
        await button('Return to square', street$).press('Enter');
        await zone('Market square').waitFor();
      }

      /** Walks to a folder's gate and in under it, to the first file inside. No control opens the folder. */
      async function enterFolder(project: Project, named: string, operationId: string, checkoutId: string) {
        const folder = gateOf(project.paths, named);
        await strollTo(project, folder, checkoutId);
        const road = (await roads()).find(candidate => candidate.path === folder);
        assert.ok(road, folder + ' has a gate on this street');
        await walkTo(road.value);
        assert.equal(await button('Enter folder', street$).count(), 0);
        await street$.getByRole('region', { name: 'Neighbourhood entrance' }).waitFor();
        const gate = await renderedGate({ address: road.value });
        await shot(project.id + '-folder-gate');
        await street$.getByRole('button', { name: 'Walk to next door' }).waitFor();
        await street$.focus();
        await page.keyboard.press('ArrowRight');
        const landed = await page.waitForFunction(from => {
          const at = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road;
          return at !== from && at;
        }, road.value, { timeout: strideMs }).then(handle => handle.jsonValue());
        const [, , path] = JSON.parse(landed as string);
        assert.ok(project.paths.includes(path) && path.slice(0, path.lastIndexOf('/')) === folder, path + ' stands inside ' + folder);
        await button('Return to square', street$).press('Enter');
        await zone('Market square').waitFor();
        assert.equal((await surveyed(project, folder, operationId, 0)).checkoutId, checkoutId);
        return gate;
      }

      async function startWalk(project: Project, operationId: string, since: number, fromOverview = false) {
        await town.waitFor();
        if (fromOverview) await button('Walk Bramblewick').click();
        await street$.waitFor();
        await zone('Market square').waitFor();
        assert.ok(await street$.evaluate(element => element === document.activeElement), 'the walk takes the keyboard');
        const value = await surveyed(project, '', operationId, since);
        // The host settles each place once. A new environment takes a moment to settle the last, and
        // every gate that lands changes the road the arrow keys choose next.
        const places = await page.evaluate(() => window.tourPlaces());
        await rs.waitFor(async () => assert.equal((await projectGates()).length, places.length), { timeout: 15_000 });
        const strangers = world.projects.filter(other => other !== project && other.resident).map(threadOf);
        // Agents of a neighboring project may be drawn, but only at their own project's doors.
        for (const label of await street$.locator('[data-character]').evaluateAll(people =>
          people.map(person => person.getAttribute('aria-label'))))
          assert.ok(!strangers.some(thread => label!.includes(thread!)) || label!.includes(' · file gate · '), label + ' walks in ' + project.id);
        const drawn = await page.waitForFunction(() => window.agentsAtDoors());
        for (const { threadId, door } of (await drawn.jsonValue())!)
          assert.ok(!strangers.includes(threadId) || JSON.parse(door)[1] !== value.checkoutId, threadId + ' stands in ' + project.id);
        return value;
      }

      async function arrived(project: Project, since: number, door?: WorkshopDoor) {
        if (door) {
          await page.waitForFunction(key => document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"] .td-walk-sign strong')?.title === key, door.value);
          assert.equal(await sign.textContent(), door.path);
          assert.ok(await street$.evaluate(element => element === document.activeElement));
          const directory = door.path.split('/').slice(0, -1).join('/');
          const located = mapReads(since, project, 'project-map', directory).find(call => call.input.locate === door.path);
          assert.equal(located?.result.value.checkoutId, door.checkoutId);
          assert.equal(located!.result.value.head, planted.get(project.id)!.head);
          // The gate zone starts just before the last step. Wait for the
          // renderer to settle at the saved orientation and lateral offset.
          await page.waitForFunction(expected => {
            const pose = window.renderedWalker();
            return !document.querySelector('.td-walk[data-follow="walking"]') &&
              pose?.matrix.every((v, i) => v === expected[i]);
          }, door.pose.matrix, { timeout: strideMs });
          const returned = await renderedGate();
          assert.equal(await street$.getAttribute('data-zone'), 'Gate');
          if (door.panel) {
            // The original thread panel and the project page are different host surfaces.
            assert.notEqual(returned.scene, door.pose.scene);
            assert.notEqual(returned.actor, door.pose.actor);
          } else {
            assert.equal(returned.scene, door.pose.scene);
            assert.equal(returned.actor, door.pose.actor);
            // The same surface at the same size frames the restored walker with the same lens.
            assert.deepEqual(await streetSizeInPixels(), door.size);
            assert.equal(returned.camera, door.pose.camera);
            for (const key of ['eye', 'world', 'projection', 'feet'] as const)
              assert.deepEqual(returned[key], door.pose[key], key + ' is restored at the file gate');
          }
          assert.deepEqual(returned.matrix, door.pose.matrix);
          console.log('gate-return ' + JSON.stringify({ project: project.id, checkout: door.checkoutId,
            before: door.pose, after: returned, lateral: door.lateral }));
          await button('Return to square', street$).click();
          await surveyed(project, directory, 'project-map', since, located);
        }
        await zone('Market square').waitFor();
        await town.waitFor();
        await street$.getByRole('option', { name: 'Guild hall · Projects' }).waitFor({ state: 'attached' });
        assert.equal(await agentDetails.count(), 0, 'no resident of the previous project is selected');
        assert.ok(!(await remembered()).some(([, projectId, threadId]) => projectId === project.id && threadId === null),
          'this project page had no remembered resident before the visit');
        assert.deepEqual(visits.at(-1)!.scope, { environmentId, projectId: project.id });
        // The click starts navigation. The source can still refresh until the host switches scope.
        const from = visits.at(-1)!.from;
        await rs.waitFor(() => assert.ok(calls.slice(since).some(call =>
          call.operationId === 'squad' && call.scope.projectId === project.id &&
          call.result?.ok && call.result.value.state === 'ready')), { timeout: 20_000 });
        const first = calls.findIndex((call, index) => index >= since && call.scope.projectId !== from);
        assert.ok(first >= since);
        onlyReads(first, project, from);
        // Nearby projects can answer first. Those reads carry the navigation route, and `onlyReads` has checked them.
        const roster = calls.slice(first).find(call => call.operationId === 'squad' && !call.route);
        assert.deepEqual(roster!.scope, { type: 'project', environmentId, projectId: project.id });
      }

      /** Project navigation lists member checkouts and surveys nearby streets and their agents. */
      function onlyReads(since: number, project: Project, from?: string) {
        const later = calls.slice(since);
        // The page left behind can still refresh its own project, until the new page makes a read of its own.
        const entered = later.findIndex(call => call.scope.projectId === project.id && !call.route);
        const foreign = later.filter((call, index) => call.scope.projectId !== project.id &&
          !(index < entered && call.scope.projectId === from && !call.route));
        const expectedRead = (call: OperationCall) => call.operationId === 'project-members'
          ? isDeepStrictEqual(call.input, {}) && planted.has(call.scope.projectId)
          : ['project-map', 'project-graph', 'project-land', 'squad'].includes(call.operationId);
        assert.deepEqual(foreign.filter(call => !expectedRead(call) || call.route !== 'project-navigation' ||
          !isDeepStrictEqual(call.scope, { type: 'project', environmentId, projectId: call.scope.projectId }))
          .map(call => [call.operationId, call.route, call.scope]), [], 'an unexpected read for another project after arriving in ' + project.id);
      }

      /** Keep each control clickable at its center and report any overlap along its edges. */
      async function reachable(place: string, control: Locator) {
        const by = await control.evaluate(element => {
          const box = element.getBoundingClientRect();
          const hidden = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap(across => {
            const top = document.elementFromPoint(box.x + box.width * across, box.y + box.height / 2);
            return top && (top === element || element.contains(top)) ? [] : [{ across, top }];
          });
          const top = hidden[0]?.top;
          return hidden.length ? { share: hidden.length / 5, center: hidden.some(hit => hit.across === 0.5),
            under: top ? (top.getAttribute('aria-label') ?? top.className) + ': ' + top.textContent!.trim().slice(0, 40)
              : 'outside viewport' } : null;
        });
        if (!by) return;
        const name = await control.getAttribute('aria-label') ?? await control.textContent();
        covered.push({ place, control: name, ...by });
        assert.equal(by.center, false, place + ', ' + name + ' is covered by ' + by.under);
      }

      /** A drawn character's body stays clear of the card that describes the people here. */
      async function inView(place: string, role: string) {
        const by = await page.evaluate(role => {
          const canvas = document.querySelector('.td-town canvas');
          const { x, y, width, height } = canvas!.getBoundingClientRect();
          return window.bodyPoints(role).map(([across, up]) => {
            const point = [x + width * (across + 1) / 2, y + height * (1 - up) / 2] as const;
            const card = document.querySelector('.td-coast-card')!.getBoundingClientRect();
            return { point, covered: point[0] >= card.left && point[0] <= card.right && point[1] >= card.top && point[1] <= card.bottom,
              outside: Math.abs(across) > 1 || Math.abs(up) > 1 };
          });
        }, role);
        assert.ok(by.length && by.every(point => !point.covered && !point.outside), `${place}, ${role} ${JSON.stringify(by)}`);
      }

      /** No control and no screen edge hides the gate's name, its notices or the walker. */
      async function gateInView(project: Project, size: string) {
        const measurement = await page.waitForFunction(key => {
          // A resize can update CSS before the renderer presents its new camera.
          // Measure the first matching frame, even when it reports an obstruction.
          const { ready, size } = window.squareFrame();
          if (!ready || size[0] !== innerWidth || Math.abs(size[2] / size[3] - size[0] / size[1]) >= .01) return;
          const box = document.querySelector('.td-town canvas')!.getBoundingClientRect();
          const controls = [...document.querySelectorAll<HTMLElement>('.td-walk :is(button, select, .td-coast-card), .td-squad-coverage')]
            .filter(node => node.checkVisibility({ visibilityProperty: true })).map(node => [node, node.getBoundingClientRect()] as const);
          return Object.entries({ ...window.gateBoards(key), walker: window.bodyPoints('traveller') }).flatMap(([part, points]) => {
            if (!points.length) return [part + ' was not drawn'];
            return [...new Set(points.flatMap(([across, up]) => {
              const x = box.x + box.width * (across + 1) / 2, y = box.y + box.height * (1 - up) / 2;
              return [...Math.max(Math.abs(across), Math.abs(up)) > .99 ? [part + ' meets the screen edge'] : [],
                // A name tag may touch its own bearer, but never a board.
                ...controls.filter(([node, rect]) => rect.width && !(part === 'walker' && node.dataset.character) && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
                  .map(([node]) => part + ' is under ' + (node.getAttribute('aria-label') ?? node.textContent))];
            }))];
          });
        }, projectRoad(project));
        const hidden = await measurement.jsonValue();
        await measurement.dispose();
        assert.deepEqual(hidden, [], 'the gate of ' + project.label + ' at ' + size);
      }

      const hallGate = street$.getByRole('region', { name: 'Project travel' });
      async function atRootHall(project: Project) {
        await button('Projects', street$).click();
        await zone('Gate').waitFor();
        assert.equal(await hallGate.locator('strong').textContent(), project.label);
        await button('Choose project', hallGate).click();
        const picker = page.getByRole('combobox', { name: 'Project', exact: true });
        assert.equal(await picker.evaluate(el => el === document.activeElement), true);
        assert.equal(await picker.inputValue(), project.id);
        assert.equal(await hallGate.locator('small').count(), 0, 'the hall names no folder at the root');
        assert.equal(await button('Parent folder', hallGate).count(), 0);
        await button('Return to square', street$).click();
        await zone('Market square').waitFor();
      }

      function renderedGate(options: GateExpectation & { address: string }): Promise<GatePose>;
      function renderedGate(options?: GateExpectation): Promise<WalkerPose>;
      async function renderedGate({ turnFrom, address, above, back }: GateExpectation = {}): Promise<WalkerPose> {
        const handle = await page.waitForFunction(({ before, address, above, back }) => {
          // The gate zone includes the last steps. The arrival controls can
          // also commit before the renderer submits the stopped actor.
          if (address) {
            const gate = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
            if (gate?.dataset.road !== address) return;
          }
          const pose = address ? window.renderedGate(address, true) : window.renderedWalker(true);
          if (!pose || pose.matrix[13] <= 0) return;
          if (before && pose.matrix[8] * before[8] + pose.matrix[10] * before[10] > -0.99) return;
          if (above && !(pose.eye[1] > above[1] && pose.feet.every(axis => Math.abs(axis) < 1))) return;
          if (back && !pose.eye.every((axis, i) => Math.abs(axis - back[i]!) < 0.001)) return;
          return pose;
        }, { before: turnFrom, address, above, back });
        const pose = (await handle.jsonValue())!;
        await handle.dispose();
        if (evidence) gates.push({ pose, ...await page.evaluate(() => {
          const walk = document.querySelector<HTMLElement>('.td-walk')!;
          const road = walk.dataset.road;
          return { road, zone: walk.dataset.zone, selected: walk.querySelector('.td-walk-sign strong')?.textContent,
            focused: walk === document.activeElement, mounted: window.mountedDoors(),
            controls: [...walk.querySelectorAll('button')].map(node => node.textContent),
            viewport: [innerWidth, innerHeight], heap: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize };
        }) });
        return pose;
      }

      async function exploreSquare(width: number, touch: boolean) {
        await page.setViewportSize({ width, height: 900 });
        await turnTo('hall');
        const record: FreeWalk = { width, touch };
        freeWalks.push(record);
        const toggle = button('Free walk', street$);
        await reachable('square', toggle);
        const before = await page.waitForFunction(() => {
          const { ready, presented, size } = window.squareFrame();
          // The canvas follows a new viewport a few frames later, and its drawing buffer after that.
          return ready && size[0] === innerWidth && Math.abs(size[2] / size[3] - size[0] / size[1]) < .01 && Math.abs(presented.matrix[14]) < .001 && { ...presented, size };
        });
        const start = await before.jsonValue();
        assert.ok(start);
        record.start = start;
        await before.dispose();
        if (touch) await toggle.tap();
        else await toggle.press('Enter');
        await zone('Free walk').waitFor();
        assert.ok(await street$.evaluate(node => node === document.activeElement));
        if (touch) {
          await button('Turn right', street$).tap();
          await button('Walk forward', street$).tap();
        } else {
          await page.keyboard.press('ArrowRight');
          await page.keyboard.press('ArrowUp');
        }
        const moved = await page.waitForFunction(() => {
          const { ready, presented: actor, size } = window.squareFrame();
          return ready && actor.eye[2] < -.01 && Math.abs(actor.eye[2] - actor.matrix[14]) < .001 && { ...actor, size };
        });
        const free = await moved.jsonValue();
        assert.ok(free);
        record.free = free;
        await moved.dispose();
        assert.equal(free.scene, start.scene);
        assert.equal(free.actor, start.actor);
        assert.equal(free.camera, start.camera);
        assert.ok(Math.abs(free.eye[1] - free.matrix[13] - 1.3) < .001);
        await shot(touch ? 'free-walk-touch' : 'free-walk-keyboard');
        // On narrow screens Harbor replaces Back to road under the finger.
        // Record only the viewpoint controls, including clicks stopped in capture.
        if (evidence) await street$.evaluate(walk => {
          const controller = new AbortController();
          const events: ViewEvent[] = [];
          const capture = (event: Event) => {
            const target = (event.target as Element).closest('.td-walk-views button');
            if (!target || !walk.contains(target) || events.length >= 24) return;
            const { x, y, width, height } = target.getBoundingClientRect();
            const pointer = event as PointerEvent & { sourceCapabilities?: { firesTouchEvents: boolean } };
            events.push({ event, type: event.type, at: event.timeStamp, time: performance.now(),
              trusted: event.isTrusted, detail: pointer.detail,
              pointer: pointer.pointerId, kind: pointer.pointerType, touch: pointer.sourceCapabilities?.firesTouchEvents,
              point: [pointer.clientX, pointer.clientY], target: target.textContent, bounds: [x, y, width, height],
              pressed: target.getAttribute('aria-pressed') });
          };
          for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'click'])
            document.addEventListener(type, capture, { capture: true, signal: controller.signal });
          window.finishViewTrace = () => {
            controller.abort();
            delete window.finishViewTrace;
            return { events: events.map(({ event, ...row }) => ({ ...row, prevented: event.defaultPrevented })),
              pressed: walk.querySelector('.td-walk-views [aria-pressed=true]')?.textContent };
          };
        });
        const activate = (control: Locator) => touch ? control.tap() : control.press('Enter');
        const harbor = button('Harbor', street$);
        async function roadPose(start: FramedPose) {
          await zone('Market square').waitFor();
          const backAtSquare = await page.waitForFunction(start => {
            const { ready, presented: actor, size } = window.squareFrame();
            return ready && actor.scene === start.scene && actor.camera === start.camera &&
              actor.matrix.every((n, i) => n === start.matrix[i]) && actor.eye.every((n, i) => n === start.eye[i]) &&
              { ...actor, size };
          }, start);
          const restored = await backAtSquare.jsonValue();
          assert.ok(restored);
          await backAtSquare.dispose();
          assert.equal(await harbor.getAttribute('aria-pressed'), 'false');
          assert.equal(await footpath.inputValue(), 'hall');
          assert.ok(await street$.evaluate(node => node === document.activeElement));
          return restored;
        }
        try {
          await activate(button('Back to road', street$));
          record.restored = await roadPose(start);
          assert.deepEqual(record.restored, start);

          // A separate activation must still open Harbor once and return to the exact road pose.
          await activate(harbor);
          const view = await page.waitForFunction(start => {
            const { ready, presented: actor, size } = window.squareFrame();
            return ready && actor.eye[1] > start.eye[1] && actor.eye[2] > start.eye[2] && { ...actor, size };
          }, start);
          const harborPose = await view.jsonValue();
          assert.ok(harborPose);
          record.harbor = harborPose;
          await view.dispose();
          assert.equal(await harbor.getAttribute('aria-pressed'), 'true');
          assert.ok(await street$.evaluate(node => node === document.activeElement));
          for (const key of ['scene', 'actor', 'camera', 'matrix', 'size'] as const)
            assert.deepEqual(harborPose[key], start[key]);
          await activate(harbor);
          record.returned = await roadPose(start);
          assert.deepEqual(record.returned, start);
        } finally {
          if (evidence) record.trace = await page.evaluate(() => window.finishViewTrace?.()).catch(() => null);
        }
        console.log('free-walk ' + JSON.stringify(record));
      }

      /** From inside a folder, the hall leads to the gate of the folder around it. */
      async function returnFromHall(project: Project, named: string, checkoutId: string, gate: WalkerPose, touch: boolean) {
        const folder = gateOf(project.paths, named), around = folder.slice(0, Math.max(0, folder.lastIndexOf('/')));
        const parent = around && gateOf(project.paths, around);
        const key = JSON.stringify(['path', checkoutId, parent]);
        const hall = touch ? street$.locator('[data-interior="civic"]') : hallGate;
        if (touch) await button('Enter building', street$).tap();
        const up = button('Parent folder', hall);
        if (touch) await up.tap();
        else await up.press('Enter');
        await street$.and(page.locator('[data-follow="walking"]')).waitFor();
        const returned = await renderedGate({ address: key });
        for (const name of ['scene', 'camera', 'actor'] as const)
          assert.deepEqual(returned[name], gate[name], name + ' changed on returning to ' + (parent || 'the project root'));
        assert.equal(await sign.textContent(), parent || 'Project root');
        assert.ok(await street$.evaluate(element => element === document.activeElement));
        await shot(project.id + '-parent-gate');
        console.log('folder-return ' + JSON.stringify({ project: project.id, key, touch, gate, returned }));
        await button('Return to square', street$).click();
      }

      async function leftWorkshop(door: WorkshopDoor | undefined) {
        if (!door) return;
        await page.waitForFunction(({ walk, scene }) => !walk.isConnected && window.sceneDisposed(scene),
          { walk: door.walk, scene: door.pose.scene });
        await door.walk.dispose();
        console.log('gate-unloaded ' + door.pose.scene);
      }

      /** Enters a file's building, then checks what the walker read against the bytes in the checkout. */
      async function inspect(project: Project, door: Pick<WorkshopDoor, 'checkoutId'>, panel: boolean) {
        const { path, definition } = project.destination!;
        const since = calls.length;
        await button('Enter building', street$).click();
        const symbols = street$.getByRole('region', { name: 'Indexed symbols' });
        await symbols.getByRole('button', { name: new RegExp('^' + (RegExp as RegExpConstructor & { escape: (text: string) => string }).escape(definition) + ' ') }).waitFor();
        await button('Street', street$).click();
        await symbols.waitFor({ state: 'detached' });
        await town.locator('canvas[data-scene="street"]').waitFor();
        const reads = calls.slice(since).filter((call): call is PlacesCall => call.operationId === (panel ? 'checkout-places' : 'project-places') &&
          call.input.path === path && call.result?.ok === true && call.result.value.state === 'page');
        const start = reads.findLast(call => call.input.generation === undefined);
        assert.ok(start, 'the walker read ' + path + ' through the runtime');
        assert.ok(reads.every(call => call.operationVersion === '2'), 'the walker used the current places operation');
        const pages = new Map(reads.filter(call => call.result.value.generation === start.result.value.generation)
          .map(({ result: { value } }) => [value.offset, value]));
        const program: Program = placeProgram([...pages.values()].sort((a, b) => a.offset - b.offset));
        const file = program.files.find(row => row.path === path);
        const bytes = await readFile(join(planted.get(project.id)!.root, path));
        const inspection = { project: project.id, path, checkoutId: start.input.checkoutId,
          sourceRevision: program.revision, surveyedHead: start.result.value.head, digest: file?.digest ?? null,
          definitions: file?.definitions.map(row => row.name) ?? [] };
        inspections.push(inspection);
        assert.ok(bytes.length > 0, path + ' has source');
        assert.equal(bytes.toString('utf8'), project.sources![path]);
        assert.equal(start.input.head, planted.get(project.id)!.head);
        assert.equal(inspection.digest, sha256(bytes), 'the walker read the working bytes of ' + path);
        assert.ok(inspection.definitions.includes(definition), path + ' defines ' + definition);
        assert.equal(inspection.checkoutId, door.checkoutId);
        assert.equal(inspection.sourceRevision, planted.get(project.id)!.head, 'the bytes come from the planted commit');
        assert.equal(inspection.surveyedHead, planted.get(project.id)!.head, 'the walker asked for the surveyed commit');
        assert.equal(start.scope.projectId, project.id);
        if (panel) assert.equal(start.scope.threadId, threadOf(project));
        else assert.deepEqual(start.scope, { type: 'project', environmentId, projectId: project.id });
      }

      async function visitWorkshop(project: Project, checkoutId: string, panel = false) {
        const { path } = project.destination!;
        await strollTo(project, path, checkoutId);
        const value = JSON.stringify(['path', checkoutId, path]);
        const file = { path, checkoutId, value };
        await walkTo(value);
        assert.equal(await street$.getAttribute('data-road'), value);
        await inspect(project, file, panel);
        const straight = await renderedGate();
        await street$.evaluate(element => {
          function step(key: string, count: number) {
            for (let i = 0; i < count; i++) {
              for (const type of ['keydown', 'keyup'])
                element.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
            }
          }
          step('ArrowUp', 4);
          step('ArrowRight', 4);
          step('ArrowDown', 2);
        });
        const pose = await renderedGate({ turnFrom: straight.matrix });
        const size = await streetSizeInPixels();
        const x = straight.matrix[12], z = straight.matrix[14];
        const lateral = (pose.matrix[12] - x) * straight.matrix[10] - (pose.matrix[14] - z) * straight.matrix[8];
        assert.ok(Math.abs(lateral) > 0.15);
        assert.equal(await street$.getAttribute('data-zone'), 'Gate');
        const walk = await street$.elementHandle();
        const canvas = town.locator('canvas');
        const before = await page.evaluate(key => window.renderedGate(key), file.value);
        assert.ok(before, 'the occupied building and its sign are mounted');
        assert.ok(Math.abs(before.matrix[13] - before.foundation[13]) < .1, 'the walker is on this terrace');
        await street$.focus();
        await page.keyboard.press('m');
        await town.locator('canvas[data-view="map"]').waitFor();
        const above = await page.evaluate(key => window.renderedGate(key), file.value);
        assert.ok(above);
        assert.ok(above.eye[1] > before.eye[1] + 3);
        for (const key of ['scene', 'camera', 'actor', 'matrix', 'door', 'sign', 'foundation'] as const)
          assert.deepEqual(above[key], before[key], key + ' is unchanged from the street');
        assert.ok(above.feet.every(n => Math.abs(n) < 1), 'the map frames the walker');
        await button('Zoom in').click();
        await button('Walk Bramblewick').click();
        await town.locator('canvas[data-view="walk"]').waitFor();
        assert.equal(await canvas.count(), 1);
        assert.equal(await street$.getAttribute('data-road'), file.value);
        assert.deepEqual(await page.evaluate(key => window.renderedGate(key), file.value), before);
        assert.ok(await walk.evaluate(node => node.isConnected && node === document.activeElement));
        await page.evaluate(() => window.observeDeparture());
        await button('Return to square', street$).click();
        await zone('Market square').waitFor();
        return { ...file, pose, walk, lateral, panel, size };
      }

      const originScope = { environmentId, projectId: origin.id, threadId: threadOf(origin) };

      /** Starts in the first project's thread panel with its resident selected. */
      async function startInPanel() {
        await page.evaluate(scope => window.showPanel(scope), originScope);
        await town.waitFor();
        await zone('Market square').waitFor();
        await button('Map overview', street$).click();
        await choose(origin.resident);
        assert.deepEqual(await remembered(), [[environmentId, origin.id, originScope.threadId]]);
        return startWalk(origin, 'checkout-map', 0, true);
      }

      /** Opens a project page directly, as T3's own navigation does. */
      async function openPage(project: Project) {
        const since = calls.length;
        await page.evaluate(scope => window.showPage(scope), { environmentId, projectId: project.id });
        await town.waitFor();
        await zone('Market square').waitFor();
        assert.equal(await agentDetails.count(), 0);
        return startWalk(project, 'project-map', since);
      }

      async function chooseSecondResident(since: number) {
        await button('Map overview', street$).click();
        await street$.waitFor({ state: 'detached' });
        await choose(second.resident);
        await startWalk(second, 'project-map', since, true);
      }

      /** Visits a project with the picker above the street. */
      async function pick(project: Project) {
        await page.getByRole('combobox', { name: 'Project', exact: true }).selectOption(project.id);
        const before = visits.length;
        await button('Visit project').tap();
        // Touch activation can finish after tap returns. Keep the picker in
        // place until the host accepts this visit before resizing the page.
        await rs.waitFor(() => assert.ok(visits.length > before), { timeout: 20_000 });
        assert.equal(visits.length, before + 1);
        assert.deepEqual(visits[before]!.scope, { environmentId, projectId: project.id });
      }

      const gate = street$.getByRole('region', { name: 'Project gate' });

      /** Each tour returns the projects it surveyed throughout, whose whole graph is then checked, and the files it entered. */
      const tours: Record<CaseId, () => Promise<TourResult>> = {
        async worktree() {
          const current = await openPage(origin);
          const primary = planted.get(origin.id)!;
          const other = planted.get(second.id)!;
          const checkout = sha256(JSON.stringify([environmentId, other.root]));
          assert.notEqual(checkout, current.checkoutId);
          const landing = JSON.stringify(['checkout', checkout]);
          const address = JSON.stringify(['path', checkout, '']);
          const source = JSON.stringify(['path', current.checkoutId, 'main.ts']);
          const card = street$.getByRole('region', { name: 'Checkout landing' });
          const back = button('Walk back to worktree landing', street$);
          const into = button('Walk into worktree · Grove', card);
          const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

          /** Leaves a gate and comes back with the arrow keys, without giving the walk focus first. */
          const strideFrom = async (address: string) => {
            await renderedGate({ address });
            assert.ok(await street$.evaluate(node => node === document.activeElement), 'the walk keeps the keyboard');
            for (const [key, reached] of [['ArrowDown', page.locator('.td-walk:not([data-zone="Gate"])')], ['ArrowUp', zone('Gate')]] as const) {
              await page.keyboard.down(key);
              try {
                await reached.waitFor({ timeout: strideMs });
              } finally {
                await page.keyboard.up(key);
              }
            }
            return renderedGate({ address });
          };

          // Both checkouts still share a commit. Until the other project's own survey arrives, that opens nothing.
          assert.equal(primary.head, other.head);
          const { promise: released, resolve: admit } = Promise.withResolvers<void>();
          withheld = { projectId: second.id, released };
          try {
            await walkTo(landing);
            await card.getByText('Linked worktree · sprout', { exact: true }).waitFor();
            // T3 may still offer the worktree itself, inside this project.
            assert.equal(await into.count(), 0);
            assert.ok(calls.every(call => call.operationId !== 'project-map' || call.scope.projectId !== second.id || !call.result));
            await button('Return to square', street$).click();
          } finally {
            withheld = undefined;
            admit();
          }

          // Withdraw the import before asking the other project for its own copy of the same street.
          await walkTo(source);
          const link = street$.locator('summary').filter({ hasText: 'routes.ts · Code link' });
          await link.getByText('Imports from', { exact: true }).waitFor();
          const before = await renderedGate({ address: source });
          await writeFile(join(primary.root, 'main.ts'), "export const path = '/orchard';\n");
          git(primary.root, ['add', 'main.ts']);
          commit(primary.root, 'Inline the route');
          const head = git(primary.root, ['rev-parse', 'HEAD']);
          assert.notEqual(head, other.head);
          await refresh();
          await street$.getByText('No verified link in this view', { exact: true }).waitFor();
          assert.equal(await link.count(), 0);
          assert.deepEqual((await renderedGate({ address: source })).foundation, before.foundation);
          await button('Return to square', street$).click();

          // Admit the other street through its own project.
          await walkTo(projectRoad(second));
          const since = calls.length;
          await button('Walk into Grove', gate).click();
          await back.waitFor({ timeout: strideMs });
          const read = mapReads(since, second, 'project-map', '')[0]!;
          assert.equal(read.route, 'project-navigation');
          const survey = read.result.value;
          assert.deepEqual([survey.checkoutId, survey.head, survey.branch], [checkout, other.head, 'sprout']);
          const entrance = await renderedGate({ address });
          await back.tap();
          await into.waitFor({ timeout: strideMs });
          await card.getByText('Linked worktree · sprout', { exact: true }).waitFor();
          const shore = await strideFrom(landing);
          assert.notDeepEqual(shore.foundation, entrance.foundation);
          await into.click();
          await back.waitFor({ timeout: strideMs });
          const entered = await strideFrom(address);
          await back.click();
          await into.waitFor({ timeout: strideMs });
          const returned = await strideFrom(landing);
          for (const pose of [shore, entered, returned]) {
            assert.equal(pose.scene, entrance.scene);
            assert.equal(pose.actor, entrance.actor);
          }
          assert.deepEqual(entered.foundation, entrance.foundation);
          assert.deepEqual(returned.foundation, shore.foundation);
          assert.equal(visits.length, 0);
          assert.ok(calls.slice(since).some(call => call.operationId === 'project-graph' &&
            call.scope.projectId === second.id && call.input.checkoutId === checkout && call.input.head === other.head));

          // A branch rename changes only the linked landing's title. Neither checkout changes revision.
          git(other.root, ['branch', '-m', 'bloom']);
          await refresh();
          await button('Return to square', street$).click();
          const renamed = footpath.getByRole('option', { name: 'Linked worktree · bloom · grove', exact: true });
          assert.equal(await renamed.getAttribute('value'), landing);
          await walkTo(landing);
          await card.getByText('Linked worktree · bloom', { exact: true }).waitFor();
          assert.deepEqual((await renderedGate({ address: landing })).foundation, shore.foundation);
          await button('Return to square', street$).click();
          await walkTo(source);
          await street$.getByText('No verified link in this view', { exact: true }).waitFor();
          assert.deepEqual((await renderedGate({ address: source })).foundation, before.foundation);
          assert.equal(git(other.root, ['rev-parse', 'HEAD']), other.head);
          assert.equal(git(primary.root, ['rev-parse', 'HEAD']), head);
          return { surveyed: [origin, second], entered: [], withdrawn: { head, checkoutId: current.checkoutId } };
        },

        async crossing() {
          const originRoot = await startInPanel();
          const places = await page.evaluate(() => window.tourPlaces());
          const listed = await projectGates();
          assert.equal(new Set(listed.map(road => road.value)).size, places.length);
          assert.deepEqual(listed.map(road => [road.value, road.label]).sort(),
            places.map(project => [projectRoad(project), projectLabel(project)]).sort(),
            'every project the host lists has its own correctly labelled gate');
          assert.equal((await roads()).find(road => road.value === 'hall')!.label, 'Guild hall · Projects');
          await squareShot('origin-square');
          for (const folder of folders) await enterFolder(origin, folder, 'checkout-map', originRoot.checkoutId);
          await shot('origin-inner-folder');
          // The gate of the project we stand in offers no visit.
          await walkTo(projectRoad(origin));
          await gate.getByText('Current project', { exact: true }).waitFor();
          assert.equal(await gate.getByRole('button').count(), 0);
          await page.keyboard.down('ArrowDown');
          try {
            await zone('Market square').waitFor({ timeout: strideMs });
          } finally {
            await page.keyboard.up('ArrowDown');
          }
          await button('Projects', street$).click();
          await hallGate.getByText(gateOf(origin.paths, folders.at(-1)), { exact: true }).waitFor();
          await button('Parent folder', hallGate).waitFor();
          await button('Return to square', street$).click();

          // ---- Leave from inside the folder through the second project’s gate.
          await walkTo(projectRoad(second));
          assert.equal(await gate.locator('strong').textContent(), second.label);
          assert.equal(await gate.locator('small').first().textContent(), environmentId + ' · ' + second.id);
          await shot('origin-gate-to-second');
          const { width, height } = page.viewportSize()!;
          for (const size of [[390, 620], [390, 664], [390, 844], [844, 390], [932, 430], [width, height]] as const) {
            await page.setViewportSize({ width: size[0], height: size[1] });
            // The stopped walker is drawn again once the canvas has its new shape.
            await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, size);
            await renderedGate({ address: projectRoad(second) });
            await squareShot('gate-' + size.join('x'));
            await gateInView(second, size.join(' x '));
          }
          await reachable('thread panel, project gate', button('Symbols', street$));
          const look = button('Read the gate board', street$);
          await reachable('thread panel, project gate', look);
          const projectGate = () => page.evaluate(key => window.renderedGate(key), projectRoad(second));
          const door = await projectGate();
          assert.ok(door?.door, 'the project gate is rendered on its lot');
          await look.click();
          await street$.locator('[data-interior="civic"][data-model="ready"][data-theme="gatehouse"]').waitFor();
          await town.locator('canvas[data-scene="civic"]').waitFor();
          const inside = await projectGate();
          assert.ok(inside);
          assert.equal(inside.scene, door.scene);
          assert.equal(inside.door, door.door);
          assert.equal(inside.actor, door.actor);
          await shot('origin-project-interior');
          await button('Street', street$).click();
          await town.locator('canvas[data-scene="street"]').waitFor();
          assert.equal((await projectGate())!.door, door.door);
          const beforeWalk = calls.length;
          const opened = visits.length;
          const walker = await street$.elementHandle();
          const departure = await renderedGate({ address: projectRoad(second) });
          await street$.focus();
          await page.keyboard.down('ArrowUp');
          try {
            const forward = Date.now();
            await street$.locator('[aria-label="Project street"]').waitFor({ timeout: strideMs });
            console.log('project-street ' + (Date.now() - forward) + ' ms');
          } finally {
            await page.keyboard.up('ArrowUp');
          }
          assert.equal(visits.length, opened, 'holding forward enters the street without switching workspaces');
          const arrival = mapReads(beforeWalk, second, 'project-map', '')[0]!.result.value;
          assert.equal(arrival.head, planted.get(second.id)!.head);
          assert.notEqual(arrival.checkoutId, originRoot.checkoutId);
          // The road into a project ends at the signpost on its own street.
          const address = JSON.stringify(['path', arrival.checkoutId, '']);
          const across = await renderedGate({ address });
          assert.equal(across.scene, departure.scene);
          assert.equal(across.actor, departure.actor);
          assert.notDeepEqual(across.matrix, departure.matrix);
          assert.equal(await street$.getAttribute('data-road'), address);
          assert.equal(await street$.locator('.td-walk-enter').count(), 0, 'no source action from the previous checkout');
          const overlook = button('Overlook', street$);
          await overlook.click();
          const above = await renderedGate({ address, above: across.eye });
          assert.equal(above.scene, across.scene);
          assert.equal(above.actor, across.actor);
          assert.equal(above.camera, across.camera);
          assert.deepEqual(above.matrix, across.matrix);
          await overlook.click();
          const back = await renderedGate({ address, back: across.eye });
          assert.equal(back.scene, across.scene);
          assert.equal(back.actor, across.actor);
          assert.equal(back.camera, across.camera);
          assert.deepEqual(back.matrix, across.matrix);
          // Leaving Overlook frames the same stopped walker exactly as before, not merely nearby.
          for (const key of ['eye', 'world', 'projection', 'feet'] as const)
            assert.deepEqual(back[key], across[key], key + ' returns exactly from Overlook');
          console.log('overlook-return ' + JSON.stringify({ address, across, above, back }));
          await button('Walk back to gate', street$).tap();
          const backward = Date.now();
          await gate.waitFor({ timeout: strideMs });
          console.log('project-gate ' + (Date.now() - backward) + ' ms');
          assert.equal(await street$.getAttribute('data-road'), projectRoad(second));
          if (second.resident) {
            await gate.getByRole('group', { name: 'Agents in ' + second.label, exact: true })
              .getByRole('group', { name: second.resident, exact: true }).waitFor();
            assert.ok(calls.slice(beforeWalk).some(call => call.operationId === 'squad' && call.scope.projectId === second.id &&
              call.route === 'project-navigation' && call.result?.ok));
            await shot('second-agents-in-place');
            await inView('project gate', 'traveller');
            if (second.editing) {
              await button('Walk to ' + second.editing, gate).tap();
              const door = JSON.stringify(['path', arrival.checkoutId, second.editing]);
              // Wait for the guided walk to finish before checking the renderer's stopped pose.
              await checkLanding(door);
              await renderedGate({ address: door });
              await street$.getByRole('region', { name: 'Project street' })
                .getByRole('group', { name: second.resident, exact: true }).getByText('Editing now', { exact: false }).waitFor();
              const agent = await street$.locator('[data-character]').evaluateAll((people, name) =>
                (people.find(person => person.getAttribute('aria-label')!.includes(name!)) as HTMLElement | undefined)?.dataset.character, second.resident);
              assert.ok(agent, second.resident + ' stands at ' + second.editing);
              await shot('second-agent-at-its-file');
              await inView('file door', agent);
              await inView('file door', 'traveller');
              await button('Walk back to gate', street$).tap();
              await checkLanding(projectRoad(second));
              await renderedGate({ address: projectRoad(second) });
            }
          }
          assert.equal(visits.length, opened, 'crossing a region never opens a page');
          assert.ok(await walker.evaluate(node => node.isConnected));
          const returned = await renderedGate({ address: projectRoad(second) });
          assert.equal(returned.scene, departure.scene);
          assert.equal(returned.actor, departure.actor);
          assert.deepEqual(returned.foundation, departure.foundation);
          assert.deepEqual(await remembered(), [[environmentId, origin.id, originScope.threadId]]);
          // The crossing read the second project only through T3's project navigation, never with the thread's scope.
          const crossing = calls.slice(beforeWalk).filter(call => call.scope.projectId !== origin.id);
          assert.ok(crossing.some(call => call.operationId === 'project-map' && call.result?.ok));
          assert.deepEqual(crossing.filter(call => call.route !== 'project-navigation' || call.scope.threadId !== undefined ||
            !isDeepStrictEqual(call.scope, { type: 'project', environmentId, projectId: call.scope.projectId }))
            .map(call => [call.operationId, call.route, call.scope]), []);
          const since = calls.length;
          const visit = button('Open workspace · ' + second.label, gate);
          await visit.focus();
          await page.keyboard.press('Enter');
          await page.setViewportSize({ width: 1300, height: 900 });
          await arrived(second, since);
          assert.deepEqual(visits.at(-1), { from: origin.id, destination: second.id,
            qualifiedPageId: pluginId + '/squad', scope: { environmentId, projectId: second.id } });
          await squareShot('second-arrival');
          const secondRoot = await startWalk(second, 'project-map', since);
          assert.notEqual(secondRoot.checkoutId, originRoot.checkoutId);
          assert.equal(secondRoot.checkoutId, arrival.checkoutId);
          await atRootHall(second);
          await squareShot('second-square');
          return { surveyed: [origin], entered: [] };
        },

        async hall() {
          await page.setViewportSize({ width: 1300, height: 900 });
          const settled = calls.length;
          const secondRoot = await openPage(second);
          // A resident chosen here must not follow the walker to the next project.
          if (second.resident) await chooseSecondResident(settled);

          // ---- Change scope with the hall’s picker, after a walk into a folder and back out. The page stays mounted and gets new props.
          const secondFolder = firstFolder(second.paths);
          const secondGate = await enterFolder(second, secondFolder, 'project-map', secondRoot.checkoutId);
          await walkTo('hall');
          await returnFromHall(second, secondFolder, secondRoot.checkoutId, secondGate, false);
          await button('Projects', street$).click();
          await shot('second-hall');
          onlyReads(settled, second);
          const since = calls.length;
          await button('Choose project', hallGate).click();
          await pick(third);
          await page.setViewportSize({ width: 390, height: 900 });
          await arrived(third, since);
          const thirdRoot = await startWalk(third, 'project-map', since);
          assert.notEqual(thirdRoot.checkoutId, secondRoot.checkoutId);
          await atRootHall(third);
          await squareShot('third-square');
          return { surveyed: [second], entered: [] };
        },

        async refusal() {
          await startInPanel();
          if (second.resident) {
            const since = calls.length;
            await openPage(second);
            await chooseSecondResident(since);
          }
          await page.setViewportSize({ width: 390, height: 900 });
          const thirdRoot = await openPage(third);
          const settled = calls.length;

          // ---- A refused visit leaves the walker at the gate, inside the folder, in the same project.
          const [thirdFolder] = routes.get(third)!;
          const thirdGate = await enterFolder(third, thirdFolder!, 'project-map', thirdRoot.checkoutId);
          await button('Projects', street$).tap();
          await returnFromHall(third, thirdFolder!, thirdRoot.checkoutId, thirdGate, true);
          if (refusedPlace) {
            const retired = projectRoad(refusedPlace);
            await walkTo(retired);
            const doorstep = await renderedGate({ address: retired });
            const before = visits.length;
            await button('Open workspace · ' + refusedPlace.label, gate).click();
            const refusal = page.getByText('This project is no longer available.', { exact: true });
            await refusal.waitFor();
            assert.equal(visits.length, before + 1);
            assert.equal(visits.at(-1)!.scope, null);
            const stillThere = await renderedGate({ address: retired });
            for (const key of ['scene', 'actor', 'door', 'matrix'] as const) assert.deepEqual(stillThere[key], doorstep[key]);

            const first = street(third.paths, thirdFolder).first[0]!;
            const address = JSON.stringify(['path', thirdRoot.checkoutId, first.path]);
            const walkToAnother = street$.getByRole('combobox', { name: 'Walk to another door' });
            await reachable('project page, after a refused visit', walkToAnother);
            assert.equal(await walkToAnother.getByRole('option', { name: first.path, exact: true }).getAttribute('value'), address);
            await walkToAnother.selectOption(address);
            await zone('Approach').and(page.locator('[data-follow="walking"]')).waitFor();
            await checkLanding(address);
            const recovered = await renderedGate({ address });
            assert.equal(recovered.scene, doorstep.scene);
            assert.equal(recovered.actor, doorstep.actor);
            assert.equal(visits.length, before + 1, 'walking back to the surveyed door does not visit a workspace');

            await walkToAnother.selectOption('hall');
            await hallGate.getByText(gateOf(third.paths, thirdFolder), { exact: true }).waitFor();
            assert.equal(await hallGate.locator('strong').textContent(), third.label);
            await shot('third-refused');
            // Clear the extra status row through the picker before comparing the camera
            // across visits. The same browser viewport can otherwise contain a shorter street.
            await button('Choose project', hallGate).click();
            const picker = page.getByRole('combobox', { name: 'Project', exact: true });
            await picker.selectOption(origin.id);
            await refusal.waitFor({ state: 'detached' });
            await picker.selectOption(third.id);
            assert.equal(visits.length, before + 1);
            assert.equal(await street$.getAttribute('data-zone'), 'Gate');
            await button('Return to square', street$).click();
          }

          onlyReads(settled, third);

          // ---- A reload keeps nothing of the walk. Each scope gets back only its own selected resident.
          await page.reload();
          await page.waitForFunction(() => typeof window.mount === 'function');
          await install();
          let since = calls.length;
          await openPage(third);
          await atRootHall(third);
          onlyReads(since, third);
          if (second.resident) {
            await page.evaluate(scope => window.showPage(scope), { environmentId, projectId: second.id });
            await street$.waitFor({ state: 'detached' });
            await chosen(second.resident);
            await shot('second-page-own-resident');
          }
          await page.setViewportSize({ width: 460, height: 840 });
          since = calls.length;
          await page.evaluate(scope => window.showPanel(scope), originScope);
          await chosen(origin.resident);
          await startWalk(origin, 'checkout-map', since, true);
          await atRootHall(origin);
          await squareShot('origin-panel-after-reload');
          await exploreSquare(1300, false);
          await exploreSquare(390, true);
          assert.deepEqual(await remembered(), [
            [environmentId, origin.id, originScope.threadId],
            ...(second.resident ? [[environmentId, second.id, null]] : []),
          ], 'each remembered resident is filed under its own scope');

          await rs.waitFor(() => assert.ok(calls.slice(since).some(call => call.operationId === 'checkout-graph')), { timeout: 20_000 });
          return { surveyed: [third], entered: [] };
        },

        async thread() {
          const originRoot = await startInPanel();
          for (const folder of folders) await enterFolder(origin, folder, 'checkout-map', originRoot.checkoutId);
          const originDoor = await visitWorkshop(origin, originRoot.checkoutId, true);
          let since = calls.length;
          await pick(third);
          await page.setViewportSize({ width: 390, height: 900 });
          await arrived(third, since);
          await leftWorkshop(originDoor);
          const settled = calls.length;
          const thirdRoot = await startWalk(third, 'project-map', since);
          assert.notEqual(thirdRoot.checkoutId, originRoot.checkoutId);
          if (!worldsFile) {
            // Projects take land in the order they are first surveyed, so the
            // third project's estate lies further inland than the first.
            const door = JSON.stringify(['path', thirdRoot.checkoutId, thirdRoot.entries[0]!.path]);
            await walkTo(door);
            assert.ok((await renderedGate({ address: door })).matrix[14] > originDoor.pose.matrix[14]);
            await button('Return to square', street$).click();
          }
          await walkTo(projectRoad(origin));
          onlyReads(settled, third);
          since = calls.length;
          // A roster refresh can start while the old page is still on screen.
          await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
          await rs.waitFor(() => assert.ok(calls.slice(since).some(call =>
            call.operationId === 'squad' && call.scope.projectId === third.id && call.result?.ok)), { timeout: 20_000 });
          const leaving = await renderedGate();
          await page.evaluate(() => { window.crossingFrames = []; });
          await button('Open workspace · ' + origin.label, gate).tap();
          await arrived(origin, since, originDoor);
          const frames = await page.evaluate(() => {
            const frames = window.crossingFrames;
            delete window.crossingFrames;
            return frames;
          });
          assert.ok(frames);
          const positions = new Set(frames.map(frame => frame.matrix.slice(12, 15).join()));
          assert.ok(positions.size > 3, 'the player walks between checkouts');
          assert.ok(frames.every(frame => frame.scene === leaving.scene && frame.actor === leaving.actor));
          console.log('checkout-walk ' + JSON.stringify({ positions: positions.size, scene: leaving.scene, actor: leaving.actor }));
          assert.equal(originDoor.checkoutId, originRoot.checkoutId);
          await shot('origin-returned-street');
          return { surveyed: [origin], entered: [origin] };
        },

        async file() {
          await page.setViewportSize({ width: 390, height: 900 });
          const thirdRoot = await openPage(third);
          const settled = calls.length;
          for (const folder of routes.get(third)!) await enterFolder(third, folder, 'project-map', thirdRoot.checkoutId);
          const quietDoor = await visitWorkshop(third, thirdRoot.checkoutId);
          assert.equal(quietDoor.checkoutId, thirdRoot.checkoutId);
          await walkTo(projectRoad(origin));
          onlyReads(settled, third);
          let since = calls.length;
          await button('Open workspace · ' + origin.label, gate).tap();
          // The walker keeps standing at the gate of the project it opened there.
          await gate.getByText('Current project', { exact: true }).waitFor();
          assert.equal(await street$.getAttribute('data-road'), projectRoad(origin));
          await button('Return to square', street$).click();
          await arrived(origin, since);
          const restored = await page.evaluate(() => window.renderedWalker());
          assert.ok(restored);
          assert.equal(restored.scene, quietDoor.pose.scene);
          assert.equal(restored.actor, quietDoor.pose.actor);
          assert.equal(await quietDoor.walk.evaluate(node => node.isConnected), false);
          await quietDoor.walk.dispose();
          assert.equal(await page.evaluate(key => window.hasDoor(key), quietDoor.value), false);
          assert.equal(await page.evaluate(id => window.sceneDisposed(id), quietDoor.pose.scene), false);
          console.log('retained-coast ' + JSON.stringify({ scene: restored.scene, actor: restored.actor }));
          since = calls.length;
          await pick(third);
          await arrived(third, since, quietDoor);
          return { surveyed: [third], entered: [third] };
        },
      };

      const tour = async () => {
        const { surveyed: whole, entered, withdrawn } = await tours[id]();
        await rs.waitFor(() => assert.ok(calls.every(call => call.result)), { timeout: 20_000 });
        const graphs = calls.filter((call): call is GraphCall => call.operationId === 'checkout-graph' || call.operationId === 'project-graph');
        assert.deepEqual(graphs.filter(call => !world.projects.some(project => project.id === call.scope.projectId))
          .map(call => call.scope.projectId), [], 'every graph read belongs to a planted project');
        for (const project of world.projects) {
          let own = graphs.filter(call => call.scope.projectId === project.id);
          if (withdrawn && project === origin) {
            const revised = own.filter(call => call.input.head === withdrawn.head);
            checkGraphReads({ id: project.id, paths: project.paths, head: withdrawn.head, links: [] }, revised);
            for (const call of revised) assert.equal(call.input.checkoutId, withdrawn.checkoutId);
            assert.ok(revised.some(({ result: { value } }) => !value.coverage.truncated &&
              value.coverage.filesIndexed === project.paths.length), 'the revised sample covers both files');
            own = own.filter(call => call.input.head !== withdrawn.head);
          }
          // A tour declares every relation of the projects it surveyed throughout. Another project's streets
          // load while the walker passes, so only the reads that happened are checked.
          const complete = whole.includes(project);
          if (!own.length && !complete) continue;
          // Exact states by source, nodes on planted files at the requested addresses, and every declared
          // import and call in its direction with nothing undeclared, reversed or invented.
          checkGraphReads({ id: project.id, paths: project.paths, head: planted.get(project.id)!.head,
            ...(complete && { links: project.links, calls: project.calls }) }, own);
          for (const [directory, state] of Object.entries(complete ? project.graphs ?? {} : {})) {
            const paths = street(project.paths, directory).first.map(entry => entry.path);
            const read = own.filter(call => isDeepStrictEqual(call.input.paths, paths));
            assert.ok(read.length, project.id + ' read the graph of ' + (directory || 'the root'));
            for (const { result } of read) assert.equal(result.value.state, state, project.id + ' ' + (directory || 'root'));
          }
        }

        const defects = calls.filter(call => call.defect);
        assert.deepEqual(defects.map(call => [call.operationId, call.defect]), []);
        assert.deepEqual(errors, []);
        assert.deepEqual(inspections.map(row => row.project), entered.map(project => project.id));
        console.log('project-travel ' + JSON.stringify({ releaseId, walks, covered, inspections, reads: calls.length, visits: visits.length, graphs: graphs.length }));
      };
      try {
        await tour();
      } catch (error) {
        const record = freeWalks.at(-1);
        if (record && !record.returned) {
          record.last = await page.evaluate(() => window.squareFrame()).catch(() => null);
          console.log('free-walk-failure ' + JSON.stringify(record));
        }
        await shot('failure').catch(() => {});
        throw error;
      } finally {
        if (evidence) await writeFile(join(evidence, 'reads.json'), JSON.stringify({
          releaseId, walks, visits, covered, errors, inspections, gates, freeWalks,
          reads: calls.map(({ operationId, operationVersion, scope, input, result, defect }) => ({
            operationId, operationVersion, projectId: scope.projectId, threadId: scope.threadId,
            directory: input?.directory, offset: input?.offset, pending: !result, ok: result?.ok, code: result?.code, reason: result?.reason,
            head: result?.value?.head, total: result?.value?.total, state: result?.value?.state, defect,
            checkoutId: result?.value?.checkoutId, partial: result?.value?.partial,
            entries: result?.value?.entries?.map?.(({ path, folder, parcel }) => ({ path, folder, parcel })),
          })),
        }, null, 1));
      }
    });
  }));
}

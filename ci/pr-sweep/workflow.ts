import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import type { Pull } from "./repository.ts";

export const checks = ["benchmark-harness", "gates", "dashboard", "linux-test", "clippy", "grammar-profiles", "shipped-cli"] as const;
export type Check = typeof checks[number];
/** The process.arch a check must run on. Any Linux session can run the others. shipped() accepts only x86_64-linux. */
export const needs: Partial<Record<Check, "x64">> = { "shipped-cli": "x64" };
export interface Step {
  name: string;
  executable: string;
  args: string[];
  directory: string;
  prepare?: "package" | "exercise" | "dashboard" | "cargo";
}
export interface Recipe { name: Check; steps: Step[]; minutes: number; arch?: "x64";
  /** Steps left out because their failure does not fail the job on GitHub. */
  advisory?: string[] }
interface Action {
  name?: string;
  uses?: string;
  run?: string;
  id?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  shell?: string;
  "working-directory"?: string;
  "continue-on-error"?: unknown;
}
type Read = (path: string) => Promise<string>;
type Env = Record<string, string>;

// Use the image's safe YAML reader. Only the trusted adapter runs during planning.
function yaml(input: string) {
  return JSON.parse(execFileSync("python3", ["-I", "-c",
    "import json,sys,yaml; json.dump(yaml.safe_load(sys.stdin),sys.stdout)"], { input, encoding: "utf8" }));
}

// Each step may read only variables that run-check.ts sets to the value GitHub would.
const workflowEnv: Env = { CARGO_TERM_COLOR: "always" };
const jobEnv: Env = { CARGO_BAZEL_TIMEOUT: "3600" };
const eventEnv: Env = {
  EVENT_NAME: "${{ github.event_name }}",
  // lint-ci-commits.sh reads BEFORE_SHA only for push events.
  BEFORE_SHA: "${{ github.event.before }}",
  HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
  BASE_SHA: "${{ github.event.pull_request.base.sha }}",
  DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
};
const shardEnv: Env = { SHARD: "${{ matrix.shard }}" };
const packEnv: Env = { PROFILE: "${{ inputs.profile }}" };
const exerciseEnv: Env = { TD_STANDALONE_TARBALL: "${{ steps.pack.outputs.path }}", TD_NPM_PACKAGES: "${{ steps.pack.outputs.npm }}", TD_STANDALONE_PLATFORM: "${{ inputs.platform }}" };
const dashboardEnv: Env = { TAG: "${{ inputs.tag }}", VERIFY_INSTALL: "${{ inputs.verify-install }}" };
const releaseEnv: Env = {
  PACKAGE: "${{ inputs.package }}", TAG: "${{ inputs.tag }}", ASSET_PREFIX: "${{ inputs.asset-prefix }}",
  PLATFORM: "${{ inputs.platform }}", ARCHIVE_FORMAT: "${{ inputs.archive }}", SOURCE_EPOCH: "${{ inputs.epoch }}",
};
const stepKeys = new Set(["name", "id", "if", "uses", "with", "run", "env", "shell", "working-directory", "continue-on-error", "timeout-minutes"]);
const jobKeys = new Set(["name", "needs", "if", "permissions", "runs-on", "timeout-minutes", "env", "strategy", "outputs", "steps"]);

function covered(env: unknown, allowed: Env, where: string) {
  for (const [key, value] of Object.entries(env ?? {}))
    if (allowed[key] !== String(value)) throw Error("Unsupported environment " + key + " in " + where);
}

// Accept conditions this runner can decide for a Linux pull_request; anything else blocks planning.
function applies(step: Action) {
  const condition = step.if?.trim().replace(/^\$\{\{\s*([^]*?)\s*\}\}$/, "$1");
  if (condition === undefined) return true;
  const os = /^runner\.os == '(\w+)'$/.exec(condition);
  if (os) return os[1] === "Linux";
  const events = condition.split(/\s*\|\|\s*/).map(term => /^github\.event_name == '(\w+)'$/.exec(term)?.[1]);
  if (events.every(Boolean)) return events.includes("pull_request");
  throw Error("Unsupported condition in " + (step.name ?? step.id ?? "step") + ": " + condition);
}

function command(step: Action, allowed: Env): Step {
  const name = step.name ?? "Run " + step.run?.trim().split("\n")[0];
  if (Object.keys(step).some(key => !stepKeys.has(key))) throw Error("Unsupported step keys in " + name);
  const run = step.run?.trim();
  if (step.uses || !run || run.includes("${{")) throw Error("Unsupported command in " + name);
  if (step.shell !== undefined && step.shell !== "bash") throw Error("Unsupported shell in " + name);
  covered(step.env, allowed, name);
  const directory = step["working-directory"] ?? ".";
  if (!directory || directory.startsWith("/") || directory.includes("${{") || directory.split("/").includes(".."))
    throw Error("Invalid step directory in " + name);
  // Bash must interpret every command: even plain words can be assignments or builtins.
  // GitHub runs an unnamed shell as `bash -e` and an explicit bash shell with pipefail.
  const flags = step.shell === "bash" ? ["--noprofile", "--norc", "-eo", "pipefail", "-c"] : ["-e", "-c"];
  return { name, directory, executable: "bash", args: [...flags, run],
    ...(run === "python3 scripts/check-rusqlite-storage-boundary.py" && { prepare: "cargo" as const }) };
}

const title = (step: Action) => step.name ?? step.id ?? step.uses ?? "step";
/** Keeps the steps this runner must perform. The names of steps that may fail on GitHub go to `advisory`. */
function required(steps: Action[], advisory: string[]) {
  if (!Array.isArray(steps)) throw Error("Missing steps");
  for (const s of steps)
    if (!["undefined", "boolean"].includes(typeof s["continue-on-error"])) throw Error("Unsupported continue-on-error in " + title(s));
  advisory.push(...steps.filter(s => s["continue-on-error"]).map(title));
  return steps.filter(s => !s["continue-on-error"] && !/^(actions\/(checkout|setup-node|setup-python|upload-artifact|cache\/save)@|\.\/\.github\/actions\/setup-bazel($|\/save$))/.test(s.uses ?? ""))
    .filter(applies);
}

function composites(read: Read) {
  const cache = new Map<string, Promise<{ steps: Action[]; inputs: Record<string, { default?: unknown }>; outputs: Record<string, { value?: unknown }> }>>();
  return (name: string) => {
    if (!cache.has(name)) cache.set(name, read(".github/actions/" + name + "/action.yml").then(text => {
      const action = yaml(text);
      if (action?.runs?.using !== "composite") throw Error("Unsupported action " + name);
      // The guest image already provides PyYAML.
      const advisory: string[] = [];
      const steps = required(action.runs.steps, advisory).filter(s => s.run?.trim() !== "python3 -m pip install pyyaml==6.0.3");
      if (advisory.length) throw Error("Unsupported continue-on-error in " + name);
      return { steps, inputs: action.inputs ?? {}, outputs: action.outputs ?? {} };
    }));
    return cache.get(name)!;
  };
}
type Composite = ReturnType<typeof composites>;
const keys = (value: object) => Object.keys(value).sort();

async function install(composite: Composite) {
  const { steps } = await composite("setup-pnpm");
  const [setup, run] = steps;
  if (steps.length !== 2 || !setup.uses?.startsWith("pnpm/action-setup@") || run.run?.trim() !== "pnpm install --frozen-lockfile")
    throw Error("Unsupported pnpm setup");
  return command({ ...run, name: "Install workspace", run: 'pnpm install --frozen-lockfile --store-dir="$PNPM_STORE"' }, {});
}

async function dashboard(action: Action, earlier: Action[], composite: Composite): Promise<Step[]> {
  // run-check.ts reads the tag output, checks it against version.txt and always verifies the install.
  if (!isDeepStrictEqual(action.with, { tag: "${{ steps.dashboard-version.outputs.tag }}", "verify-install": "true" }) ||
      !earlier.some(s => s.id === "dashboard-version")) throw Error("Unsupported dashboard packaging inputs");
  const { steps, inputs } = await composite("package-dashboard");
  if (!isDeepStrictEqual(keys(inputs), ["tag", "verify-install"]) || steps.length !== 1 || !isDeepStrictEqual(steps[0].env, dashboardEnv))
    throw Error("Unsupported dashboard packaging");
  return [{ ...command(steps[0], dashboardEnv), prepare: "dashboard" }];
}

async function shipped(steps: Action[], composite: Composite): Promise<Step[]> {
  const [build, metadata, release] = steps;
  if (steps.length !== 3 || build.uses !== "./.github/actions/build-standalone" || build.id !== "standalone" ||
      !isDeepStrictEqual(build.with, { platform: "x86_64-linux" }) || build.env || metadata.id !== "packaging" ||
      release.uses !== "./.github/actions/package-release" || release.env || !isDeepStrictEqual(release.with, {
        package: "${{ steps.standalone.outputs.path }}", tag: "${{ steps.packaging.outputs.tag }}",
        "asset-prefix": "tracedecay-${{ steps.packaging.outputs.tag }}", platform: "x86_64-linux",
        archive: "tar.gz", epoch: "${{ steps.packaging.outputs.epoch }}",
      })) throw Error("Unsupported shipped CLI inputs");
  const standalone = await composite("build-standalone");
  const [setup, pack, exercise] = standalone.steps;
  if (standalone.steps.length !== 3 || !isDeepStrictEqual(keys(standalone.inputs), ["platform", "profile"]) ||
      standalone.inputs.profile.default !== "dist" || standalone.outputs.path?.value !== "${{ steps.pack.outputs.path }}" ||
      setup.uses !== "./.github/actions/setup-pnpm" || pack.id !== "pack" || !isDeepStrictEqual(pack.env, packEnv) ||
      !isDeepStrictEqual(exercise.env, exerciseEnv)) throw Error("Unsupported standalone build");
  const packaging = await composite("package-release");
  if (packaging.steps.length !== 1 || !isDeepStrictEqual(keys(packaging.inputs), keys({ ...release.with })) ||
      !isDeepStrictEqual(packaging.steps[0].env, releaseEnv)) throw Error("Unsupported release packaging");
  // The exercise step tests the packed tarball offline; packaging must repack that exact file.
  return [await install(composite), command(pack, packEnv), { ...command(exercise, exerciseEnv), prepare: "exercise" },
    command(metadata, {}), { ...command(packaging.steps[0], releaseEnv), prepare: "package" }];
}

export function select(p: Pull, scope: { bazel: boolean; grammar: boolean }, jobs: Record<string, unknown>, selected: readonly string[]) {
  const names: Check[] = ["benchmark-harness", "gates"];
  // Drafts run the full Bazel set so they are ready when marked for review.
  if (scope.bazel || p.draft) names.push("dashboard", "linux-test", "clippy");
  if (scope.grammar && jobs["grammar-profiles"]) names.push("grammar-profiles");
  if (!p.draft && /^release-please--/i.test(p.branch)) names.push("shipped-cli");
  return names.filter(n => selected.includes(n));
}

function job(name: Check, value: any) {
  if (!value) throw Error("Missing job " + name);
  if (Object.keys(value).some(key => !jobKeys.has(key)) || value["runs-on"] !== "ubuntu-latest") throw Error("Unsupported job " + name);
  covered(value.env, jobEnv, name);
  const minutes = value["timeout-minutes"];
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 360) throw Error("Invalid timeout for " + name);
  if (value.strategy === undefined) return { minutes, env: eventEnv };
  // run-check.ts sets SHARD=fleet, the single shard that covers every target.
  if (name !== "linux-test" || !isDeepStrictEqual(keys(value.strategy?.matrix ?? {}), ["shard"]))
    throw Error("Unsupported matrix for " + name);
  return { minutes, env: { ...eventEnv, ...shardEnv } };
}

/** Plans the selected checks, and names those that apply to the pull request but were not selected. */
export async function plan(p: Pull, scope: { bazel: boolean; grammar: boolean }, read: Read, selected: readonly string[]) {
  const workflow = yaml(await read(".github/workflows/ci.yml"));
  if (workflow.defaults) throw Error("Unsupported workflow defaults");
  covered(workflow.env, workflowEnv, "workflow");
  const jobs = workflow.jobs ?? {};
  const composite = composites(read);
  const recipes: Recipe[] = [];
  const applicable = select(p, scope, jobs, checks);
  for (const name of applicable.filter(n => selected.includes(n))) {
    const advisory: string[] = [];
    const { minutes, env } = job(name, jobs[name]);
    const actions = required(jobs[name].steps, advisory);
    const steps: Step[] = [];
    if (name === "shipped-cli") steps.push(...await shipped(actions, composite));
    else for (const [i, action] of actions.entries()) {
      if (action.uses === "./.github/actions/setup-pnpm" && !action.with && !action.env) steps.push(await install(composite));
      else if (action.uses === "./.github/actions/package-dashboard") steps.push(...await dashboard(action, actions.slice(0, i), composite));
      else steps.push(command(action, env));
    }
    if (!steps.some(s => s.name !== "Install workspace")) throw Error("No required commands for " + name);
    recipes.push({ name, minutes, steps, ...(needs[name] && { arch: needs[name] }), ...(advisory.length && { advisory }) });
  }
  return { recipes, unselected: applicable.filter(n => !selected.includes(n)) };
}

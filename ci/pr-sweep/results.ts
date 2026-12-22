import { ledger, prior } from "./evidence.ts";
import type { Cursor, Piece } from "./evidence.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { save, sweep } from "./sweep.ts";
import type { Environment, Input, Verdict } from "./sweep.ts";

const valid = /^[a-zA-Z0-9_-]{1,80}$/;
type State = "running" | "passed" | "planned" | "failed" | "cancelled" | "incomplete";
type Start = Omit<Input, "previous"> & { previous?: Input["previous"] | null };
interface Run {
  abort: AbortController;
  messages: string[];
  state: State;
  summary: Verdict[];
  evidence?: ReturnType<typeof ledger>;
  done: Promise<void>;
}

export function controller(env: Environment, parent = new AbortController().signal, execute = sweep) {
  const runs = new Map<string, Run>();
  let closed = false;
  function lookup(id: string) {
    const run = runs.get(id);
    if (!run) throw Error("Unknown sweep");
    return run;
  }
  return {
    startSweep(input: Start) {
      parent.throwIfAborted();
      if (closed || !valid.test(input.id) || (input.resume !== null && !valid.test(input.resume))) throw Error("Invalid sweep");
      if (runs.has(input.id) || [...runs.values()].some(r => r.state === "running")) throw Error("Duplicate or active sweep");
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, parent]);
      const run: Run = { abort, state: "running", messages: [], summary: [], done: Promise.resolve() };
      runs.set(input.id, run);
      const emit = (message: string) => { run.messages.push(message.slice(0, 2048)); };
      run.done = (async () => {
        let state: State;
        try {
          const results = join(env.root, "results");
          await mkdir(results, { recursive: true });
          const directory = join(results, input.id);
          await mkdir(directory);
          run.evidence = ledger(directory);
          const previous = input.previous ?? await prior(results, input.resume);
          run.summary = await execute({ ...input, previous }, env, signal, emit);
          signal.throwIfAborted();
          const success = input.dryRun ? "planned" : "passed";
          const states = run.summary.map(r => r.state);
          state = states.includes("failed") ? "failed" :
            states.includes(success) && states.every(s => s === success || s === "skipped") ? success : "incomplete";
        } catch (error) {
          state = signal.aborted ? "cancelled" : "incomplete";
          emit(String(error));
        }
        // Evidence without a summary is incomplete, so every ending saves one before the evidence stream can end.
        if (run.evidence) await save(join(env.root, "results", input.id, "summary.json"), run.summary).catch(error => {
          state = "incomplete";
          emit("Summary not saved " + error);
        });
        run.state = state;
        emit(state);
      })();
      return { id: input.id };
    },
    async *events({ id, after }: { id: string; after: number }, options?: { signal?: AbortSignal }) {
      const run = lookup(id);
      if (!Number.isSafeInteger(after) || after < 0 || after > run.messages.length) throw Error("Invalid event cursor");
      while (true) {
        options?.signal?.throwIfAborted();
        if (after < run.messages.length) yield { sequence: ++after, message: run.messages[after - 1], heartbeat: false };
        else if (run.state !== "running") return;
        else {
          await sleep(1000, undefined, { signal: options?.signal });
          if (after === run.messages.length) yield { sequence: after, message: "", heartbeat: true };
        }
      }
    },
    result({ id }: { id: string }) {
      const { state, summary } = lookup(id);
      return { state, summary };
    },
    async *evidence({ id, file, offset }: { id: string } & Cursor, options?: { signal?: AbortSignal }): AsyncGenerator<Piece> {
      const run = lookup(id);
      if (![file, offset].every(n => Number.isSafeInteger(n) && n >= 0) || file > (run.evidence?.files.length ?? 0)) throw Error("Invalid evidence cursor");
      while (true) {
        options?.signal?.throwIfAborted();
        // Read the state before scanning: files saved after a scan of a running sweep need another one.
        const final = run.state !== "running";
        await run.evidence?.refresh(final);
        for (; file < (run.evidence?.files.length ?? 0); file++, offset = 0) yield* run.evidence!.read({ file, offset });
        if (final) return;
        await sleep(1000, undefined, { signal: options?.signal });
        yield { file, offset, path: "", data: "", last: false };
      }
    },
    cancel({ id }: { id: string }) {
      lookup(id).abort.abort();
      return null;
    },
    async close() {
      closed = true;
      for (const run of runs.values()) run.abort.abort();
      await Promise.all([...runs.values()].map(r => r.done));
    },
  };
}

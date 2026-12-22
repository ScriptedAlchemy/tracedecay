import { mkdir, open, readdir, readFile, rename, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { outcome } from "./verdict.ts";
import type { Verdict } from "./verdict.ts";

const key = /^[1-9]\d*-[a-z-]+$/;
const file = /^(?:plan\.json|summary\.json|[1-9]\d*-[a-z-]+\/(?:result\.json|[12]\/log))$/;
const chunk = 16384;

export interface Cursor { file: number; offset: number }
/** Part of one settled file. An empty path is a heartbeat. */
export interface Piece extends Cursor { path: string; data: string; last: boolean }

async function present<T>(read: Promise<T>) {
  try { return await read; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Lists a running sweep's files in the order they settle, so a reader can continue from any position. */
export function ledger(directory: string) {
  // A record is replaced after each attempt, so its entry keeps the bytes that a reader may return to.
  const files: { path: string; bytes?: Buffer }[] = [];
  const whole = new Set<string>();
  const records = new Map<string, number>();
  const settled = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  async function add(path: string) {
    if (whole.has(path) || !await present(stat(join(directory, path)))) return;
    whole.add(path);
    files.push({ path });
  }
  async function scan(final: boolean) {
    await add("plan.json");
    for (const name of await readdir(directory)) {
      if (!key.test(name) || settled.has(name)) continue;
      const path = name + "/result.json";
      const bytes = await present(readFile(join(directory, path)));
      const attempts: { state: string }[] = bytes ? JSON.parse(bytes.toString()).attempts : [];
      // An attempt closes its log before it is recorded. Send the log first so a record never refers to a missing one.
      for (let n = 1; n <= (final ? 2 : attempts.length); n++) await add(`${name}/${n}/log`);
      if (bytes && records.get(name) !== attempts.length) {
        records.set(name, attempts.length);
        files.push({ path, bytes });
      }
      if (attempts.length === 2 || (attempts.length && attempts[0].state !== "failed")) settled.add(name);
    }
    if (final) await add("summary.json");
  }
  return {
    files,
    /** Scans never overlap, so concurrent readers cannot list a file twice. */
    refresh(final: boolean) {
      const next = queue.then(() => scan(final));
      queue = next.catch(() => {});
      return next;
    },
    async *read({ file, offset }: Cursor): AsyncGenerator<Piece> {
      const { path, bytes } = files[file];
      const log = bytes ? undefined : await open(join(directory, path));
      try {
        const size = bytes?.length ?? (await log!.stat()).size;
        if (offset > size) throw Error("Invalid evidence cursor");
        for (let last = false; !last;) {
          const data = bytes ? bytes.subarray(offset, offset + chunk) : Buffer.alloc(Math.min(chunk, size - offset));
          if (log && data.length && (await log.read(data, 0, data.length, offset)).bytesRead !== data.length) throw Error("Short read of " + path);
          last = offset + data.length === size;
          yield { file, offset, path, data: data.toString("base64"), last };
          offset += data.length;
        }
      } finally { await log?.close(); }
    },
  };
}

/**
 * Reads a stream to its end, reopening it where it stopped when a pull fails. Fabric expires idle streams and slow
 * pulls while the service lives on, but every call to a dead session fails, so consecutive failures are limited.
 * An error from `receive` is final.
 */
export async function follow<T>(start: () => AsyncIterable<T>, receive: (item: T) => void | Promise<void>, wait = 1000) {
  let failures = 0;
  while (true) {
    const items = start()[Symbol.asyncIterator]();
    while (true) {
      let next;
      try { next = await items.next(); }
      catch (error) {
        if (++failures === 5) throw error;
        await sleep(wait);
        break;
      }
      if (next.done) return;
      failures = 0;
      try { await receive(next.value); }
      catch (error) {
        await items.return?.().catch(() => {});
        throw error;
      }
    }
  }
}

/**
 * Saves each file as it arrives. Only complete files get their final name; an interrupted one stays `.part`.
 * Every sweep ends its evidence with the summary, so a stream that stops cleanly before it is incomplete.
 */
export async function collect(directory: string, start: (cursor: Cursor) => AsyncIterable<Piece>, wait?: number) {
  const cursor: Cursor = { file: 0, offset: 0 };
  const current: { path?: string; output?: FileHandle } = {};
  let saved = "";
  try {
    await follow(() => start({ ...cursor }), async ({ path, data, last, ...at }) => {
      if (!path) return;
      if (!file.test(path) || at.file !== cursor.file || at.offset !== cursor.offset ||
        (current.output && current.path !== path)) throw Error("Invalid evidence stream");
      const target = join(directory, path);
      if (!current.output) {
        await mkdir(dirname(target), { recursive: true });
        current.output = await open(target + ".part", "w");
        current.path = path;
      }
      const bytes = Buffer.from(data, "base64");
      await current.output.writeFile(bytes);
      cursor.offset += bytes.length;
      if (!last) return;
      await current.output.sync();
      await current.output.close();
      current.output = undefined;
      await rename(target + ".part", target);
      saved = path;
      cursor.file++;
      cursor.offset = 0;
    }, wait);
    if (current.output) throw Error("Evidence ended inside " + current.path);
    if (saved !== "summary.json") throw Error("Evidence ended before the summary");
  } finally { await current.output?.close(); }
}

/**
 * Reads a saved sweep's records, including those of its AMD64 session. A check can rewrite another record in the session's
 * workspace before it is sent. The summary comes from the application's memory, so a record that contradicts it is dropped.
 * They all travel in one message, which Fabric limits to 1 MiB, so long reasons are cut.
 */
export async function prior(directory: string, id: string | null) {
  if (!id) return [];
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw Error("Invalid resume ID");
  const root = join(directory, id);
  await readFile(join(root, "plan.json"));
  const summary: Verdict[] = JSON.parse(await present(readFile(join(root, "summary.json"), "utf8")) ?? "[]");
  const reported = new Map(summary.flatMap(v => v.checks.map(c => [v.number + "-" + c.name, c.state])));
  const names = [...await readdir(root), ...(await present(readdir(join(root, "amd64"))) ?? []).map(name => "amd64/" + name)];
  const records = await Promise.all(names.filter(path => key.test(basename(path))).map(async path => {
    const name = basename(path);
    // An interrupted sweep can leave a log whose record never arrived. That check has no outcome to resume.
    const record = await present(readFile(join(root, path, "result.json"), "utf8"));
    if (record === undefined) return [];
    const saved = JSON.parse(record);
    if (reported.has(name) && reported.get(name) !== outcome(saved)) return [];
    return [{ name, ...saved, attempts: saved.attempts.map((attempt: { reason: string }) => ({ ...attempt, reason: attempt.reason.slice(0, 256) })) }];
  }));
  return records.flat();
}

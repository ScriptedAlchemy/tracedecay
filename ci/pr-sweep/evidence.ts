import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const key = /^[1-9]\d*-[a-z-]+$/;
const file = /^(?:plan\.json|summary\.json|[1-9]\d*-[a-z-]+\/(?:result\.json|[12]\/log))$/;
export async function* evidence(directory: string) {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name).slice(directory.length + 1);
    if (!file.test(path)) continue;
    yield { path, data: "" };
    for await (const bytes of createReadStream(join(directory, path), { highWaterMark: 16384 })) {
      yield { path, data: bytes.toString("base64") };
    }
  }
}

export async function collect(directory: string, chunks: AsyncIterable<{ path: string; data: string }>) {
  let output;
  let current;
  try {
    for await (const { path, data } of chunks) {
      if (!file.test(path)) throw Error("Unexpected evidence file");
      if (!data) {
        await output?.close();
        current = path;
        const target = join(directory, path);
        await mkdir(dirname(target), { recursive: true });
        output = await open(target, "wx");
      } else {
        if (!output || current !== path) throw Error("Invalid evidence stream");
        await output.writeFile(Buffer.from(data, "base64"));
      }
    }
  } finally { await output?.close(); }
}

export async function prior(directory: string, id: string | null) {
  if (!id) return [];
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw Error("Invalid resume ID");
  const root = join(directory, id);
  await readFile(join(root, "plan.json"));
  return Promise.all((await readdir(root)).filter(name => key.test(name)).map(async name => {
    const record = JSON.parse(await readFile(join(root, name, "result.json"), "utf8"));
    return { name, ...record };
  }));
}

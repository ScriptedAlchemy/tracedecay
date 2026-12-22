// Release identity, archive and GitHub publication for the T3 companion.
// This module uses Node built-ins only: the job that holds the write token runs
// it without installing or importing any third-party package.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

export const repository = 'ScriptedAlchemy/tracedecay';
const pinsFile = join(import.meta.dirname, 'companion-pins.json');
const maxArchiveBytes = 1024 * 1024 * 1024;
const downloadTimeoutMs = 10 * 60_000;

// GitHub release assets have flat names and redirect to storage, so a release
// carries the whole candidate as one archive.
export const releaseTag = releaseId => `t3-companion-${releaseId}`;
export const archiveName = releaseId => `${releaseId}-companion.tar`;
export const archiveUrl = releaseId =>
  `https://github.com/${repository}/releases/download/${releaseTag(releaseId)}/${archiveName(releaseId)}`;

const pinShape = {
  releaseId: /^tracedecay-v[1-9][0-9]*$/,
  traceDecayRevision: /^[a-f0-9]{40}$/,
  companionSha256: /^[a-f0-9]{64}$/,
  archiveSha256: /^[a-f0-9]{64}$/,
};
const fieldsOf = value => Object.keys(value ?? {}).sort().join();

export function checkedPin(pin) {
  if (fieldsOf(pin) !== [...Object.keys(pinShape), 'url'].sort().join()
    || Object.entries(pinShape).some(([field, pattern]) => typeof pin[field] !== 'string' || !pattern.test(pin[field]))
    || pin.url !== archiveUrl(pin.releaseId))
    throw new Error('A companion pin needs exactly a release ID, commit, companion and archive SHA-256, and the release URL.');
  return pin;
}

export const pinFor = ({ releaseId, traceDecayRevision, companionSha256, archiveSha256 }) =>
  checkedPin({ releaseId, traceDecayRevision, companionSha256, archiveSha256, url: archiveUrl(releaseId) });

// Releases are listed oldest first. The entry before a release is the one its
// upgrade starts from.
export function checkedPins(pins) {
  if (fieldsOf(pins) !== 'format,releases' || pins.format !== 1 || !Array.isArray(pins.releases))
    throw new Error('Invalid companion pin file.');
  const number = pin => Number(pin.releaseId.slice('tracedecay-v'.length));
  pins.releases.forEach((pin, index) => {
    checkedPin(pin);
    if (index && number(pin) <= number(pins.releases[index - 1]))
      throw new Error(`Companion release IDs must increase and never repeat: ${pin.releaseId}.`);
  });
  return pins;
}

export const readPins = async () => checkedPins(JSON.parse(await readFile(pinsFile, 'utf8')));

export function selectPin({ releases }, releaseId) {
  const index = releases.findIndex(pin => pin.releaseId === releaseId);
  return { pin: releases[index], previous: index < 0 ? releases.at(-1) : releases[index - 1] };
}

function reviewedPin(pins, releaseId) {
  const { pin } = selectPin(pins, releaseId);
  if (!pin) throw new Error(`No reviewed pin names ${releaseId}. Commit its pin before publishing.`);
  return pin;
}

export function requirePinned(pins, built) {
  const pin = reviewedPin(pins, built.releaseId);
  for (const field of Object.keys(pinShape))
    if (pin[field] !== built[field]) throw new Error(`The reviewed pin for ${built.releaseId} names a different ${field}.`);
  return pin;
}

export async function fileSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Tar with fixed metadata: the same candidate gives the same archive bytes on
// every machine, so the reviewed commit can pin the archive before it exists.
function tarEntry(name, bytes, type = '0') {
  const header = Buffer.alloc(512);
  const octal = (value, at, digits) => header.write(value.toString(8).padStart(digits, '0'), at);
  header.write(name, 0, 100);
  octal(0o644, 100, 7);
  octal(0, 108, 7);
  octal(0, 116, 7);
  octal(bytes.length, 124, 11);
  octal(0, 136, 11);
  header.write(`        ${type}`, 148);
  header.write('ustar\x0000', 257);
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 6);
  header[154] = 0;
  return Buffer.concat([header, bytes, Buffer.alloc(-bytes.length & 511)]);
}

// Installed resource paths exceed the 100-byte name field. A PAX record holds
// the full path, and its length prefix counts its own digits.
function tarFile(path, bytes) {
  if (Buffer.byteLength(path) <= 100) return tarEntry(path, bytes);
  const record = ` path=${path}\n`;
  const size = Buffer.byteLength(record);
  let length = size;
  while (length !== size + String(length).length) length = size + String(length).length;
  return Buffer.concat([tarEntry('path', Buffer.from(length + record), 'x'), tarEntry(path.slice(0, 100), bytes)]);
}

async function regularFiles(root, path) {
  const stat = await lstat(join(root, path));
  if (stat.isFile()) return [path];
  if (!stat.isDirectory()) throw new Error(`Release path is not a regular file: ${path}.`);
  const files = [];
  for (const name of (await readdir(join(root, path))).sort()) files.push(...await regularFiles(root, `${path}/${name}`));
  return files;
}

// `directory` is a reviewed candidate: provenance.json beside assets/.
export async function packArchive(directory, output) {
  if ((await readdir(directory)).sort().join() !== 'assets,provenance.json')
    throw new Error('A candidate holds only assets/ and provenance.json.');
  const archive = await open(output, 'wx', 0o644);
  try {
    for (const path of [...await regularFiles(directory, 'assets'), 'provenance.json'])
      await archive.appendFile(tarFile(path, await readFile(join(directory, path))));
    await archive.appendFile(Buffer.alloc(1024));
  } finally {
    await archive.close();
  }
  return { archiveSha256: await fileSha256(output), size: (await lstat(output)).size };
}

async function download(url, output) {
  const response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeoutMs) });
  if (new URL(response.url).protocol !== 'https:') throw new Error('The companion archive left HTTPS.');
  if (!response.ok || !response.body) throw new Error(`Cannot read the companion archive (HTTP ${response.status}).`);
  const file = await open(output, 'wx');
  try {
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxArchiveBytes) throw new Error('The companion archive exceeds its size limit.');
      await file.appendFile(chunk);
    }
  } finally {
    await file.close();
  }
}

// `source` is a credential-free HTTPS URL or a local archive. Nothing is
// unpacked until the archive matches its pin, and `output` appears only when
// it is complete.
export async function openArchive(source, archiveSha256, output) {
  const url = URL.parse(source);
  const remote = url?.protocol === 'https:';
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(source) && (!remote || url.username || url.password || url.search || url.hash))
    throw new Error('Use a credential-free HTTPS archive URL or a local file.');
  if (await lstat(output).catch(() => undefined)) throw new Error(`Choose a new directory: ${output}`);
  const stage = await mkdtemp(join(dirname(resolve(output)), '.companion-'));
  try {
    const archive = join(stage, 'archive.tar');
    if (remote) await download(url, archive);
    else await copyFile(source, archive);
    if (await fileSha256(archive) !== archiveSha256) throw new Error('The companion archive differs from its trusted SHA-256 pin.');
    const content = join(stage, 'content');
    await mkdir(content);
    // Relative paths keep a Windows drive letter from reading as a remote host.
    await promisify(execFile)('tar', ['-xf', '../archive.tar'], { cwd: content });
    await rename(content, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

const github = ({ api = 'https://api.github.com', token }) => async (path, { missing, ...options } = {}) => {
  const response = await fetch(new URL(path, api), { ...options, redirect: 'error', signal: AbortSignal.timeout(downloadTimeoutMs),
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
      ...(token && { authorization: `Bearer ${token}` }), ...options.headers } });
  if (response.status === 404 && missing) return undefined;
  if (!response.ok) throw new Error(`GitHub ${options.method ?? 'GET'} ${new URL(path, api).pathname} failed (HTTP ${response.status}).`);
  return response.status === 204 ? undefined : response.json();
};

const root = `/repos/${repository}`;

async function releasesFor(call, tag) {
  const found = [];
  for (let page = 1; ; page++) {
    const releases = await call(`${root}/releases?per_page=100&page=${page}`);
    found.push(...releases.filter(release => release.tag_name === tag));
    if (releases.length < 100) return found;
  }
}

const holds = (asset, pin, size) => asset.name === archiveName(pin.releaseId) && asset.state === 'uploaded'
  && asset.size === size && asset.digest === `sha256:${pin.archiveSha256}`;

// Read-only. Decides whether this release ID is unused, already holds exactly
// these bytes, or belongs to something else.
export async function releaseState(pin, size, options) {
  const call = github(options);
  const tag = releaseTag(pin.releaseId);
  const releases = await releasesFor(call, tag);
  const ref = await call(`${root}/git/ref/tags/${tag}`, { missing: true });
  if (ref && ref.object.sha !== pin.traceDecayRevision)
    throw new Error(`Tag ${tag} already names another commit. Use a new release ID.`);
  const published = releases.find(release => !release.draft);
  if (published) {
    if (!ref || published.assets.length !== 1 || !holds(published.assets[0], pin, size))
      throw new Error(`Release ID ${pin.releaseId} is already published with different bytes. Use a new release ID.`);
    return { state: 'published', release: published };
  }
  if (ref) throw new Error(`Tag ${tag} exists without its release, so ${pin.releaseId} was used before. Use a new release ID.`);
  if (releases.length > 1) throw new Error(`Several drafts use ${tag}. Inspect and delete them first.`);
  const [draft] = releases;
  if (!draft) return { state: 'unused' };
  const complete = draft.assets.filter(asset => asset.state === 'uploaded');
  if (draft.target_commitish !== pin.traceDecayRevision || complete.length > 1 || complete.some(asset => !holds(asset, pin, size)))
    throw new Error(`Draft ${tag} holds a different commit or bytes. Inspect and delete it first.`);
  return { state: 'draft', release: draft };
}

const requireImmutable = (release, pin) => {
  if (release.immutable !== true)
    throw new Error(`${releaseTag(pin.releaseId)} is public but GitHub does not report it as immutable. Its assets can still be replaced.`);
  return { state: 'published', url: pin.url };
};

// Upload to a draft, check what GitHub stored, then publish. A rerun resumes the
// draft, and a finished release is only checked.
export async function publishRelease(pins, releaseId, archive, options) {
  const pin = reviewedPin(pins, releaseId);
  if (await fileSha256(archive) !== pin.archiveSha256) throw new Error('The companion archive differs from its reviewed pin.');
  const { size } = await lstat(archive);
  const call = github(options);
  const json = (path, method, body) => call(path, { method, body: JSON.stringify(body) });
  const tag = releaseTag(releaseId);
  let { state, release } = await releaseState(pin, size, options);
  if (state === 'published') return requireImmutable(release, pin);
  // `make_latest: false` and `prerelease` keep the CLI's latest release in place.
  release ??= await json(`${root}/releases`, 'POST', { tag_name: tag, target_commitish: pin.traceDecayRevision,
    name: `T3 companion ${releaseId}`, draft: true, prerelease: true, make_latest: 'false',
    body: `TraceDecay companion for T3 Code, built from ${pin.traceDecayRevision}.\n\n`
      + `Take the trusted SHA-256 values from \`plugin/t3/companion-pins.json\` on \`master\`, not from this page. `
      + 'See `plugin/t3/DISTRIBUTION.md` to verify and install it.' });
  for (const asset of release.assets.filter(asset => asset.state !== 'uploaded'))
    await call(`${root}/releases/assets/${asset.id}`, { method: 'DELETE' });
  if (!release.assets.some(asset => holds(asset, pin, size))) {
    const upload = new URL(release.upload_url.replace(/\{.*$/, ''));
    upload.searchParams.set('name', archiveName(releaseId));
    await call(upload, { method: 'POST', body: await openAsBlob(archive), headers: { 'content-type': 'application/x-tar' } });
  }
  ({ state, release } = await releaseState(pin, size, options));
  if (state !== 'draft' || release.assets.length !== 1 || !holds(release.assets[0], pin, size))
    throw new Error('GitHub did not store the pinned archive. Nothing was published.');
  await json(`${root}/releases/${release.id}`, 'PATCH', { draft: false, prerelease: true, make_latest: 'false' });
  ({ state, release } = await releaseState(pin, size, options));
  if (state !== 'published') throw new Error(`GitHub did not publish ${tag}.`);
  return requireImmutable(release, pin);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const token = process.env.GH_TOKEN;
  const report = async values => {
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value ?? ''}\n`).join('');
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, lines);
    process.stdout.write(lines);
  };
  if (command === 'state' && args.length === 2) {
    const [entry, archive] = args;
    const built = checkedPin(JSON.parse(await readFile(entry, 'utf8')));
    if (await fileSha256(archive) !== built.archiveSha256) throw new Error('The archive differs from its pin.');
    const pins = await readPins();
    const { pin, previous } = selectPin(pins, built.releaseId);
    if (pin) requirePinned(pins, built);
    const { state } = await releaseState(built, (await lstat(archive)).size, { token });
    await report({ release_id: built.releaseId, pinned: pin !== undefined, state, url: built.url,
      archive_sha256: built.archiveSha256, companion_sha256: built.companionSha256, previous_url: previous?.url,
      previous_archive_sha256: previous?.archiveSha256, previous_companion_sha256: previous?.companionSha256 });
  } else if (command === 'publish' && args.length === 2) {
    if (process.env.IMMUTABLE_RELEASES !== 'true')
      throw new Error('Turn on immutable releases for the repository, then set T3_COMPANION_IMMUTABLE_RELEASES to true.');
    await report(await publishRelease(await readPins(), args[0], resolve(args[1]), { token }));
  } else {
    throw new Error('Usage: companion-release.mjs state <pin.json> <archive>\n'
      + '       companion-release.mjs publish <release-id> <archive>');
  }
}

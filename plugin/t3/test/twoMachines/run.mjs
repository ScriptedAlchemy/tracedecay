// Runs the two-machine check from a third machine that can reach both over ssh.
//   node run.mjs <host ssh name> <client ssh name> <evidence directory> [stage ...]
// README.md describes the stages and how to prepare the machines.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { moor } from './harbor.mjs';
import { machine, quote, redact, tunnel } from './machines.mjs';
import { visit } from './visit.mjs';

const [hostName, clientName, out, ...chosen] = process.argv.slice(2);
assert.ok(hostName && clientName && out, 'Usage: node run.mjs <host> <client> <evidence directory> [stage ...]');
const folder = process.env.TD_PAIR_FOLDER ?? 'td-work-td-pair';
const port = Number(process.env.TD_PAIR_PORT ?? 47311);
mkdirSync(out, { recursive: true });
const log = join(out, 'commands.log');
const companion = process.env.TD_PAIR_COMPANION ?? 'companion';
const scripts = 'td/plugin/t3/test/twoMachines';
const t3 = 'node t3/apps/server/src/bin.ts';
const host = machine(hostName, folder, log);
const client = machine(clientName, folder, log);

/**
 * Runs a server command in a network namespace that has loopback only. The
 * Unix socket is the one way in. `online` is where its network probe goes.
 */
const withoutNetwork = (command, socket, port, online) => {
  const inside = `ip link set lo up; node $W/${scripts}/online.mjs > ${online}; `
    + `node $W/${scripts}/relay.mjs ${socket} ${port} & exec ${command}`;
  return `unshare --map-current-user --net --keep-caps bash -c ${quote(inside)}`;
};
function assertOffline(online) {
  assert.deepEqual(online.interfaces, ['lo']);
  for (const url of ['https://registry.npmjs.org/', 'http://1.1.1.1/']) assert.match(online[url], /^failed/);
  return online;
}

/** The cases of peerActivityPaired.test.mjs, with each half on its own machine. */
async function paired(cleanups, offline = false) {
  const transcript = createWriteStream(join(out, offline ? 'paired-offline.log' : 'paired.log'));
  const command = `node plugin/t3/test/twoMachines/paired.mjs destination ${port}`;
  const socket = '$W/tmp/paired.sock';
  const destination = host.start(`cd td; exec ${offline ? withoutNetwork(command, socket, port, '$W/tmp/online.json') : command}`);
  const started = createInterface({ input: destination.stdout });
  destination.stderr.on('data', bytes => transcript.write(bytes));
  cleanups.push(async () => {
    destination.stdin.end();
    await Promise.race([once(destination, 'close'), new Promise(resolve => setTimeout(resolve, 10_000))]);
  });
  const [first] = await Promise.race([once(started, 'line'),
    once(destination, 'close').then(() => { throw new Error('The destination did not start. See paired.log.'); })]);
  assert.deepEqual(JSON.parse(first), { ready: true });
  if (offline) assertOffline(JSON.parse(await host.run('cat tmp/online.json; rm tmp/online.json')));
  cleanups.push(await tunnel(host, client, port, offline ? await host.run(`echo ${socket}`) : undefined));
  const origin = client.start('cd td; exec node plugin/t3/test/twoMachines/paired.mjs origin');
  const cases = [];
  createInterface({ input: origin.stderr }).on('line', line => {
    transcript.write(line + '\n');
    if (line.startsWith('passed: ')) cases.push(line.slice(8));
  });
  for (const [from, to, label] of [[createInterface({ input: origin.stdout }), destination, 'client asks'],
    [started, origin, 'host answers']]) {
    from.on('line', line => {
      transcript.write(`${label} ${line.replace(/"pairingCode":"[^"]+"/, '"pairingCode":"(hidden)"')}\n`);
      to.stdin.write(line + '\n');
    });
  }
  const [code] = await once(origin, 'close');
  assert.equal(code, 0, 'The origin failed. See paired.log.');
  assert.deepEqual(cases, ['named destination', 'no second hop', 'deny', 'cancel', 'revoke', 'pair again', 'disconnect']);
  return cases;
}

/** One disposable T3 server with the installed companion and the synthetic repositories. */
async function server(machine, name, ownPort) {
  const base = `run/${name}`;
  const flags = `--base-dir $W/${base}/profile`;
  const url = `http://127.0.0.1:${ownPort}`;
  await machine.run(`test ! -e ${base} || { echo '${base} is left from another run'; exit 1; }; mkdir -p ${base}/tmp
    node ${scripts}/profile.mjs $W/${base}/profile $W/${base}/repository $W/${base}/harbor ${quote('Two machines · ' + name)}`);
  const sha256 = await machine.run(`node -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("${companion}/federation-artifacts.json")).digest("hex")'`);
  await machine.run(`${t3} plugins feature enable ${companion} --manifest-sha256 ${sha256} ${flags}`);
  // The CLI calls its running server, so it has to be in the server's network.
  let enter = '';
  const attempt = async offline => {
    enter = offline ? `nsenter --target $(cat ${base}/pid) --user --preserve-credentials --net ` : '';
    // Its own temporary folder ties a staged engine to this server.
    const serve = `env TMPDIR=$W/${base}/tmp ${t3} serve ${flags} --host 127.0.0.1 --port ${ownPort} --no-browser $W/${base}/repository`;
    await machine.run(offline
      ? `nohup ${withoutNetwork(serve, `$W/${base}/host.sock`, ownPort, `${base}/online.json`)} >> ${base}/server.log 2>&1 < /dev/null & echo $! > ${base}/pid`
      : `node ${scripts}/online.mjs > ${base}/online.json; nohup ${serve} >> ${base}/server.log 2>&1 < /dev/null & echo $! > ${base}/pid`);
    const probe = offline ? `--unix-socket $W/${base}/host.sock ` : '';
    const descriptor = JSON.parse(await machine.run(
      `for i in $(seq 75); do curl -fsS ${probe}${url}/.well-known/t3/environment 2>/dev/null && exit; sleep 1; done; tail -40 ${base}/server.log; exit 1`));
    const missing = await machine.run(`grep -c 'Feature plugin is unavailable' ${base}/server.log || true`);
    return { environmentId: descriptor.environmentId, missing: Number(missing), online: JSON.parse(await machine.run(`cat ${base}/online.json`)) };
  };
  // Stops exactly the recorded process, after checking that it is this run's server.
  const stop = () => machine.run(`test -f ${base}/pid || exit 0; p=$(cat ${base}/pid)
    case "$(ps -o command= -p $p || true)" in *"$W/${base}/"*) kill $p;; *) rm ${base}/pid; exit 0;; esac
    for i in $(seq 40); do kill -0 $p 2>/dev/null || { rm ${base}/pid; exit 0; }; sleep 0.5; done; echo "$p is still running"; exit 1`);
  // T3 gives a plugin 10 seconds to start, then runs without it until the next
  // restart. A busy machine can exceed that, so count those starts, wait and try again.
  let late = 0;
  const start = async (offline = false) => {
    for (let tries = 1; ; tries++) {
      const started = await attempt(offline);
      if (started.missing === late) return { ...started, starts: tries };
      late = started.missing;
      assert.ok(tries < 6, `${name}: T3 started without the plugin ${tries} times. See ${name}-server.log.`);
      await stop();
      await new Promise(resolve => setTimeout(resolve, 20_000));
    }
  };
  const project = (folder = 'repository', title = 'Synthetic library') =>
    machine.run(`${enter}${t3} project add $W/${base}/${folder} --title ${quote(title)} ${flags}`)
    .then(text => /Added project ([0-9a-f-]+)/.exec(text)[1]);
  // T3 lists the agent's model only after its first probe.
  // `branch` puts the thread in a new worktree on that branch, linked to the folder's repository.
  const thread = async (message, { wait = false, folder = 'repository', branch } = {}) => JSON.parse(await machine.run(
    `for i in $(seq 20); do ${enter}${t3} thread start $W/${base}/${folder} ${quote(message)} --provider scripted --model scripted --json ${wait ? '--wait' : ''} ${branch ? `--worktree main --branch ${quote(branch)}` : ''} ${flags} 2> ${base}/thread.err && exit
      grep -q 'not advertised' ${base}/thread.err || break; sleep 1; done; cat ${base}/thread.err; exit 1`));
  const revoke = sessionId => machine.run(`${enter}${t3} auth session revoke ${sessionId} ${flags}`);
  return { machine, base, revoke, flags, sha256, start, stop, project, thread,
    socket: async () => `${await machine.run('echo $W')}/${base}/host.sock`,
    pairingCode: async label => JSON.parse(await machine.run(
      `${enter}${t3} auth pairing create --ttl 5m --label ${quote(label)} --json ${flags}`)).credential,
    sessions: async () => JSON.parse(await machine.run(`${enter}${t3} auth session list --json ${flags}`)) };
}

/** Whole T3 servers with installed companions: linked reads, then the browser, then both again without internet. */
async function installed(cleanups) {
  const there = await server(host, 'host', port);
  const here = await server(client, 'client', port + 1);
  let close;
  cleanups.push(async () => {
    await close?.();
    await Promise.all([there, here].map(async side => {
      await side.stop();
      const text = await side.machine.run(`cat ${side.base}/server.log`);
      writeFileSync(join(out, `${side.base.slice(4)}-server.log`), redact(text));
      await side.machine.run(`rm -rf ${side.base}`);
    }));
  });
  const [started, own] = await Promise.all([there.start(), here.start()]);
  const [projectId] = await Promise.all([there.project(), here.project()]);
  const harborId = await there.project('harbor', 'Synthetic harbor');
  const seen = await there.thread('Say hello', { wait: true });
  const held = await here.thread('hold');
  close = await tunnel(host, client, port);

  const link = async () => {
    const code = await there.pairingCode('two machines');
    await client.run(`${t3} environment link http://127.0.0.1:${port} --pairing-code ${code} --access read-only ${here.flags}`);
    const [session] = (await there.sessions()).filter(row => row.client?.label?.startsWith('T3 Code · '));
    assert.ok(session, 'linking created no session on the host');
    return session.sessionId;
  };
  const session = `$W/${here.base}/profile/agent/session.json`;
  const target = { environmentId: started.environmentId, threadId: seen.threadId };
  const unlinked = { ...target, environmentId: '00000000-0000-4000-8000-000000000000' };
  const compare = async input => JSON.parse(await client.run(
    `for i in $(seq 40); do test -s ${session} && break; sleep 0.5; done; node ${scripts}/tool.mjs ${session} compare-thread-activity ${quote(JSON.stringify({ input }))}`));
  const reads = async input => {
    const answer = await compare(input);
    assert.ok(answer.value, JSON.stringify(answer));
    return answer.value;
  };
  const refused = async input => {
    const answer = await compare(input);
    assert.ok(answer.refused, JSON.stringify(answer));
    assert.doesNotMatch(JSON.stringify(answer), /"counts"|"coverage"/);
    return answer.refused;
  };

  const result = { companions: { host: there.sha256, client: here.sha256 }, online: started.online,
    starts: { host: started.starts, client: own.starts }, cases: {} };
  const { cases } = result;
  const first = await link();
  const before = await reads(target);
  assert.equal(before.peer.counts.runs, 1);
  assert.ok(before.peer.counts.messages >= 1);
  assert.notEqual(before.peer.revision, before.local.revision);
  cases['named destination'] = before;
  cases.deny = {
    'unlinked environment': await refused(unlinked),
    'own environment': await refused({ environmentId: own.environmentId, threadId: held.threadId }),
    'thread that is not there': await refused({ ...target, threadId: held.threadId }),
  };
  await there.revoke(first);
  cases.revoke = await refused(target);
  assert.notEqual(await link(), first);
  cases['pair again'] = await reads(target);
  await close();
  cases.disconnect = await refused(target);
  close = await tunnel(host, client, port);
  cases.reconnect = await reads(target);

  const approval = await there.thread('approve');
  const world = { projectId, environmentId: started.environmentId, threadId: approval.threadId };
  const berths = await moor(there, harborId, 'online');
  result.browser = await visit({ there, client, out, port, world: { ...world, harbor: berths.harbor }, companion, name: 'online', first: true });
  result.travel = await berths.check();

  await close();
  await there.stop();
  cases['host stopped'] = await refused(target);
  const restarted = await there.start(true);
  assert.equal(restarted.environmentId, started.environmentId);
  result.offline = assertOffline(restarted.online);
  result.starts.hostOffline = restarted.starts;
  close = await tunnel(host, client, port, await there.socket());
  const after = await reads(target);
  assert.deepEqual(after.peer.counts, before.peer.counts);
  cases['restart without internet, same pairing'] = after;
  cases['deny after restart'] = await refused(unlinked);
  const again = await there.thread('approve');
  const later = await moor(there, harborId, 'offline');
  result.offlineBrowser = await visit({ there, client, out, port, companion,
    world: { ...world, threadId: again.threadId, harbor: later.harbor }, name: 'offline' });
  result.offlineTravel = await later.check();
  const [{ sessionId }] = (await there.sessions()).filter(row => row.client?.label?.startsWith('T3 Code · '));
  await there.revoke(sessionId);
  cases['revoke after restart'] = await refused(target);
  writeFileSync(join(out, 'installed.json'), JSON.stringify(result, null, 2));
  return { starts: result.starts, cases: Object.keys(cases), browser: result.browser.summary, offlineBrowser: result.offlineBrowser.summary };
}

const stages = { paired, 'paired-offline': cleanups => paired(cleanups, true), installed };
// An interrupted run still stops its servers and removes its profiles.
const interruption = new Promise((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => reject(new Error('Stopped by ' + signal)));
});
interruption.catch(() => {});
const summary = {
  host: await host.run('uname -srm; hostname; node -v'),
  client: await client.run('uname -srm; hostname; node -v'),
};
for (const name of chosen.length ? chosen : Object.keys(stages)) {
  const start = Date.now();
  const cleanups = [];
  try {
    summary[name] = await Promise.race([stages[name](cleanups), interruption]);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
  console.log(`${name}: ${JSON.stringify(summary[name])} (${Math.round((Date.now() - start) / 1000)} s)`);
}
console.log(JSON.stringify(summary, null, 2));

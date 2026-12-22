// Runs commands on the two test machines and joins them with ssh tunnels owned
// by this process. Both ends listen on loopback only. Nothing on either machine
// is reconfigured, and every process stops with the run.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';

const options = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10'];
// Pairing codes are short-lived, but they do not belong in evidence.
const secret = /((?:Token: |token(?:=|%3D)|--pairing-code |"credential": ?"))[A-Za-z0-9_-]{8,}/g;
/** Hides pairing codes, also where T3 prints one as a QR code. */
export const redact = text => text.replace(secret, '$1(hidden)').replace(/^[ \u2580\u2584\u2588]*[\u2580\u2584\u2588][ \u2580\u2584\u2588]*\n/gm, '');
export const quote = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

/** A prepared test folder on one machine. See README.md for its layout. */
export function machine(ssh, folder, log) {
  // A clean environment: no T3, provider or profile setting of the user is inherited.
  const clean = `cd ${folder} && W=$PWD && mkdir -p home tmp && exec env -i HOME=$W/home TMPDIR=$W/tmp USER=$USER LANG=C.UTF-8 `
    + 'XDG_CONFIG_HOME=$W/home/.config XDG_CACHE_HOME=$W/cache XDG_DATA_HOME=$W/data CODEX_HOME=$W/home/.codex '
    + 'CLAUDE_CONFIG_DIR=$W/home/.claude GIT_CONFIG_NOSYSTEM=1 T3_ROOT=$W/t3 PLAYWRIGHT_BROWSERS_PATH=$W/browsers '
    + 'PATH=$W/node/bin:/usr/bin:/bin:/usr/sbin:/sbin W=$W bash -c ';
  const start = (script, stdio = ['pipe', 'pipe', 'pipe']) =>
    spawn('ssh', [...options, ssh, clean + quote('set -euo pipefail; ' + script)], { stdio });
  const run = async (script, { input = '', timeout = 90_000 } = {}) => {
    const child = start(script);
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', text => { output[name] += text; });
    child.stdin.on('error', () => {}).end(input);
    const timer = setTimeout(() => child.kill(), timeout);
    const [code] = await once(child, 'close');
    clearTimeout(timer);
    appendFileSync(log, redact(`\n[${ssh}] ${script}\nexit ${code}\n${output.stdout}${output.stderr}`));
    if (code !== 0) throw new Error(`${ssh}: exit ${code} from ${script}\n${output.stdout}${output.stderr}`);
    return output.stdout.trim();
  };
  return { ssh, start, run };
}

async function forward(ssh, flag, spec) {
  const child = spawn('ssh', [...options, '-o', 'ExitOnForwardFailure=yes', flag, spec, ssh, 'echo open; exec cat'],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const opened = await Promise.race([once(child.stdout, 'data').then(() => true), once(child, 'close').then(() => false)]);
  if (!opened) throw new Error(`Could not open the tunnel ${flag} ${spec} on ${ssh}`);
  return async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, 'close');
  };
}

/**
 * Makes `port` on the client's loopback reach the host. `remote` is a loopback
 * port there, or the path of a Unix socket for a host without a network.
 */
export async function tunnel(host, client, port, remote = `127.0.0.1:${port}`) {
  const near = await forward(host.ssh, '-L', `127.0.0.1:${port}:${remote}`);
  try {
    const far = await forward(client.ssh, '-R', `127.0.0.1:${port}:127.0.0.1:${port}`);
    return async () => { await far(); await near(); };
  } catch (error) {
    await near();
    throw error;
  }
}


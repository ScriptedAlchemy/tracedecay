// Joins a Unix socket to a loopback port. A host in a namespace without any
// network is still reachable this way, and only this way.
import { rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const [path, port] = process.argv.slice(2);
rmSync(path, { force: true });
createServer(near => {
  const far = connect(Number(port), '127.0.0.1');
  for (const [from, to] of [[near, far], [far, near]]) from.on('error', () => to.destroy()).pipe(to);
}).listen(path);
// Leave with the host this relay was started for.
const host = process.ppid;
setInterval(() => { if (process.ppid !== host) process.exit(); }, 500);

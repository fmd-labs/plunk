// D45. Own nginx outside PM2 so a graceful QUIT neither restarts it nor
// signals its upstreams before it finishes their active requests.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';

const loopback = '127.0.0.1';
const pm2 = spawn('pm2-runtime', ['start', '/tmp/ecosystem.config.js'], {stdio: 'inherit'});
const nginx = spawn('nginx', ['-g', 'daemon off;'], {stdio: 'inherit'});
let draining = false;
let withdrawalTimer;
let drainTimer;

function shutdown(failed) {
  if (draining) return;
  draining = true;
  if (failed) process.exitCode = 1;
  console.log('[DRAIN] Readiness withdrawn');
  // Keep answering normal requests until the proxy has observed the 503.
  withdrawalTimer = setTimeout(
    () => {
      if (!nginx.kill('SIGQUIT')) return;
      drainTimer = setTimeout(() => {
        console.error('[DRAIN] nginx exceeded 60 seconds');
        process.exitCode = 1;
        nginx.kill('SIGKILL');
      }, 60_000);
    },
    failed ? 0 : 15_000,
  );
}

process.on('SIGTERM', () => shutdown(false));
process.on('SIGINT', () => shutdown(false));
pm2.on('exit', () => {
  if (!draining) shutdown(true);
});
nginx.on('exit', code => {
  clearTimeout(withdrawalTimer);
  clearTimeout(drainTimer);
  if (!draining || code !== 0) process.exitCode = 1;
  draining = true;
  console.log('[DRAIN] nginx exited, stopping PM2');
  readiness.close();
  pm2.kill('SIGTERM');
});

function listening(port) {
  return new Promise(resolve => {
    const socket = createConnection(port, loopback);
    const finish = ok => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1500, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function healthy(port) {
  const response = await fetch(`http://${loopback}:${port}/health`, {
    method: 'HEAD',
    signal: AbortSignal.timeout(1500),
  });
  return response.status === 200;
}

// Bound probe traffic even if clients request /ready directly.
let ready = false;
async function refresh() {
  const checks = [healthy(8080), healthy(8083), listening(3000), listening(4000), listening(1000)];
  ready = (await Promise.allSettled(checks)).every(result => result.status === 'fulfilled' && result.value);
  if (!draining) setTimeout(refresh, 1000).unref();
}

const readiness = createServer((_, response) => {
  response.writeHead(!draining && ready ? 200 : 503).end();
}).listen(8082, loopback);
void refresh();

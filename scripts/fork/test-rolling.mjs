#!/usr/bin/env node
// Test a local candidate with two overlapping containers and disposable dependencies.
// No published ports, external mail, host mounts or real credentials.
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';

const image = process.argv[2];
assert(image && !image.startsWith('-'), 'Usage: node scripts/fork/test-rolling.mjs IMAGE');
const net = 'drain-' + randomUUID();
const db = net + '-db';
const cache = net + '-redis';
const first = net + '-first';
const old = net + '-old';
const next = net + '-next';
const url = 'postgresql://postgres@db:5432/postgres';
const env = [
  'SERVICE=all',
  'NODE_ENV=production',
  'JWT_SECRET=local-rollover-test',
  'DATABASE_URL=' + url,
  'DIRECT_DATABASE_URL=' + url,
  'REDIS_URL=redis://redis:6379',
  'API_URI=http://api.localhost',
  'DASHBOARD_URI=http://app.localhost',
  'LANDING_URI=http://www.localhost',
  'AWS_SES_REGION=us-east-1',
  'AWS_SES_ACCESS_KEY_ID=test',
  'AWS_SES_SECRET_ACCESS_KEY=test',
].flatMap(value => ['-e', value]);
const rolling = [...env, '-e', 'PLUNK_ROLLING=true', image];
const containers = new Set();
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8'}).trim();
const run = ['run', '--rm', '--network', net];
function start(name, ...args) {
  docker(...run, '-d', '--name', name, ...args);
  containers.add(name);
}
function status(name, path, host = 'api') {
  return spawnSync(
    'docker',
    [
      'exec',
      name,
      'curl',
      '-s',
      '--max-time',
      '3',
      '-H',
      'Host: ' + host + '.localhost',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      'http://127.0.0.1' + path,
    ],
    {encoding: 'utf8'},
  ).stdout;
}
async function until(description, check, timeout = 120_000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + description);
    await wait(500);
  }
  console.log('OK', description);
}
const psql = ['exec', '-i', db, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'];
const query = sql => docker(...psql, '-c', sql);
function nodeIn(name, script) {
  const child = spawn('docker', ['exec', '-i', name, 'node', '--input-type=module'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.end(script);
  return child;
}

docker('network', 'create', '--internal', net);
try {
  start(db, '--network-alias', 'db', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:16-alpine');
  start(cache, '--network-alias', 'redis', 'redis:7-alpine');
  await until(
    'PostgreSQL ready',
    () => spawnSync('docker', ['exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0,
  );
  const invalid = spawnSync('docker', [...run, ...env, '-e', 'PLUNK_ROLLING=', image], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /PLUNK_ROLLING must be true or false/);
  const refused = spawnSync('docker', [...run, ...rolling], {encoding: 'utf8', timeout: 30_000});
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Rolling startup refused/);
  assert.equal(query("SELECT to_regclass('projects')"), '');
  console.log('OK rolling startup refused an empty DB without applying migrations');

  start(first, ...env, image);
  await until('default startup migrated and serves HTTP', () => status(first, '/health') === '200');
  docker('stop', first);
  containers.delete(first);

  start(old, ...rolling);
  await until('first rolling container ready', () => status(old, '/ready') === '200');
  for (const host of ['app', 'www', 'docs']) assert.equal(status(old, '/ready', host), '200');
  // The API alone still answers while the worker cannot reach its queue.
  docker('exec', cache, 'redis-cli', 'CLIENT', 'PAUSE', '7000', 'ALL');
  await until('Redis outage withdraws readiness', () => status(old, '/ready') === '503', 5000);
  assert.equal(status(old, '/health'), '200');
  await until('readiness recovered', () => status(old, '/ready') === '200', 15_000);

  // Hold a real, harmless maintenance job across PM2 shutdown. Start it before
  // the replacement, so only the outgoing worker can have taken it.
  const lock = spawn('docker', psql, {stdio: ['pipe', 'ignore', 'inherit']});
  lock.stdin.write('BEGIN; LOCK idempotency_keys IN ACCESS EXCLUSIVE MODE;\n');
  await until(
    'test lock held',
    () =>
      query(
        "SELECT count(*) FROM pg_locks WHERE relation='idempotency_keys'::regclass AND granted AND mode='AccessExclusiveLock'",
      ) === '1',
  );
  const job = nodeIn(
    old,
    `
    import {idempotencyKeyCleanupQueue as queue} from '/app/apps/api/dist/jobs/queues.js';
    await queue.add('probe', {}, {jobId: 'drain-test'});
    process.exit(0);
  `,
  );
  assert.equal((await once(job, 'exit'))[0], 0);
  await until(
    'job running on old worker',
    () => query("SELECT count(*) FROM pg_locks WHERE relation='idempotency_keys'::regclass AND NOT granted") !== '0',
  );
  start(next, ...rolling);
  await until('replacement ready', () => status(next, '/ready') === '200');
  assert.equal(status(old, '/ready'), '200');

  // nginx buffers this partial body until after QUIT. The upstream must
  // still be there to serve it when the client finishes the request.
  const client = nodeIn(
    next,
    `
    import {request} from 'node:http';
    const req = request({hostname: '${old}', path: '/health', headers: {'Content-Length': 2}, signal: AbortSignal.timeout(30000)}, res => {
      res.resume();
      process.exitCode = res.statusCode === 200 ? 0 : 1;
    });
    req.write('{', () => console.log('started'));
    setTimeout(() => req.end('}'), 19000);
  `,
  );
  const clientExit = once(client, 'exit');
  await once(client.stdout, 'data', {signal: AbortSignal.timeout(10_000)});
  const logs = spawn('docker', ['logs', '-f', old]);
  const logsClosed = once(logs, 'close');
  let output = '';
  logs.stdout.on('data', data => {
    output += data;
  });
  logs.stderr.on('data', data => {
    output += data;
  });
  const stopped = once(spawn('docker', ['stop', '-t', '210', old]), 'exit');
  await until('readiness withdrawn', () => status(old, '/ready') === '503', 5000);
  assert.equal(status(old, '/health'), '200');
  assert.equal(status(next, '/ready'), '200');
  assert.equal((await clientExit)[0], 0);
  await until('nginx drained before PM2 shutdown', () => output.includes('[DRAIN] nginx exited'), 10_000);
  await wait(4000); // Longer than the default PM2 worker kill timeout.
  lock.stdin.end('COMMIT;\n');
  assert.equal((await stopped)[0], 0);
  await logsClosed;
  containers.delete(old);
  assert.match(output, /Job drain-test completed/);
  assert.match(output, /\[WORKER\] All workers stopped/);
  assert.doesNotMatch(output, /nginx exceeded/);
  assert.equal(status(next, '/ready'), '200');
  assert.equal(status(next, '/health'), '200');
  console.log('OK in-flight HTTP and BullMQ job finished on the old container. Replacement healthy.');
} finally {
  // These containers are all disposable and run with --rm.
  if (containers.size) spawnSync('docker', ['stop', '-t', '3', ...containers]);
  docker('network', 'rm', net);
}

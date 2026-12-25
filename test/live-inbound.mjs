import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../scripts/live-inbound.mjs', import.meta.url));
const optIn = ['--start-ngrok'];
const host = '127.0.0.1';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'voice-inbound-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(process.execPath, join(dir, 'node'));
  await writeFile(join(dir, 'ngrok'), String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict');
const [protocol, upstream, option, origin, inspect] = process.argv.slice(2);
assert.equal(protocol, 'http');
assert.match(upstream, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
assert.equal(option, '--url');
assert.match(origin, /^https:\/\/(demo|exit)\.ngrok-free\.dev$/);
assert.equal(inspect, '--inspect=false');
assert.equal(process.argv.length, 7);
assert.deepEqual(Object.keys(process.env).filter(key => key !== '__CF_USER_TEXT_ENCODING'), ['PATH']);
async function health() {
  const response = await fetch(upstream + '/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
}
health().then(() => {
  if (!origin.includes('://exit.')) {
    const keepAlive = setInterval(() => {}, 1000);
    process.on('SIGTERM', async () => {
      await health();
      console.log('stub observed app still listening during tunnel shutdown');
      clearInterval(keepAlive);
    });
  } else {
    process.exitCode = 19;
  }
  console.log('stub reached the launcher app');
}).catch(error => { console.error(error); process.exitCode = 1; });
`, { mode: 0o700 });
  return {
    PATH: dir,
    PUBLIC_URL: 'https://demo.ngrok-free.dev/',
    TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'),
    RETRY_TOKEN: randomBytes(32).toString('hex'),
    SCHEDULER_TOKEN: randomBytes(32).toString('hex'),
    DB_PATH: join(dir, 'booking.sqlite')
  };
}

function run(args, env) {
  const result = spawnSync(process.execPath, [launcher, ...args], { env, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

async function reservePort() {
  const server = createServer((_request, reply) => reply.end('{"ok":true}'));
  server.listen(0, host);
  await once(server, 'listening');
  return { port: String(server.address().port), close: () => new Promise(resolve => server.close(resolve)) };
}

test('requires explicit opt-in and refuses unsafe configuration before startup', async t => {
  const env = await fixture(t);
  for (const [args, overrides, message] of [
    [[], {}, /Usage/],
    [[...optIn, '--inspect=true'], {}, /Usage/],
    [optIn, { TWILIO_AUTH_TOKEN: '' }, /TWILIO_AUTH_TOKEN/],
    [optIn, { HOST: '0.0.0.0' }, /HOST/],
    [optIn, { PORT: '0' }, /PORT/],
    [optIn, { ENABLE_REAL_DEMO_CALLS: 'true' }, /ENABLE_REAL_DEMO_CALLS/],
    [optIn, { PUBLIC_URL: 'https://demo.ngrok.app' }, /assigned ngrok-free/],
    [optIn, { PUBLIC_URL: 'https://demo.ngrok-free.dev:443' }, /assigned ngrok-free/]
  ]) {
    const result = run(args, { ...env, ...overrides });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
  }
});

test('refuses to start the tunnel when another service owns the port', async t => {
  const env = await fixture(t);
  const reserved = await reservePort();
  t.after(reserved.close);
  const result = run(optIn, { ...env, PORT: reserved.port });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /port is already in use/);
  assert.equal(result.stdout, '');
  const health = await fetch(`http://${host}:${reserved.port}/health`);
  assert.deepEqual(await health.json(), { ok: true });
});

test('starts the exact loopback upstream and tears it down after the tunnel exits', async t => {
  const env = await fixture(t);
  const { port, close } = await reservePort();
  await close();
  const result = run(optIn, { ...env, PORT: port, PUBLIC_URL: 'https://exit.ngrok-free.dev' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Inbound app listening at http:\/\/127\.0\.0\.1:/);
  assert.match(result.stdout, /stub reached the launcher app/, result.stderr);
  assert.match(result.stderr, /ngrok stopped/);
  assert.doesNotMatch(result.stderr, /AssertionError|fetch failed/);
  await assert.rejects(fetch(`http://${host}:${port}/health`), error => error.cause?.code === 'ECONNREFUSED');
});

test('a foreground signal stops the tunnel before releasing the loopback port', { timeout: 10000 }, async t => {
  const env = await fixture(t);
  const { port, close } = await reservePort();
  await close();
  const child = spawn(process.execPath, [launcher, ...optIn], {
    env: { ...env, PORT: port }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    if (line === 'stub reached the launcher app') break;
  }
  assert.match(output, /stub reached the launcher app/, errors);
  child.kill('SIGINT');
  assert.deepEqual(await closed, [130, null], errors);
  assert.match(output, /stub observed app still listening during tunnel shutdown/, errors);
  await assert.rejects(fetch(`http://${host}:${port}/health`), error => error.cause?.code === 'ECONNREFUSED');
});

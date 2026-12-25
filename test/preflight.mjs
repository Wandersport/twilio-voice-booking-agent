import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/preflight-twilio.mjs', import.meta.url));
const environment = {
  PUBLIC_URL: 'https://voice.example.com/',
  TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'),
  RETRY_TOKEN: randomBytes(32).toString('hex'),
  SCHEDULER_TOKEN: randomBytes(32).toString('hex'),
  HOST: '127.0.0.1'
};

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

function rejects(overrides, message) {
  const result = run(['--check-env'], { ...environment, ...overrides });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, message);
  assert.equal(result.stdout, '');
  for (const token of [environment.TWILIO_AUTH_TOKEN, environment.RETRY_TOKEN, environment.SCHEDULER_TOKEN]) {
    assert.equal(result.stderr.includes(token), false);
  }
}

test('environment preflight accepts a valid inbound launch and prints no config values', () => {
  const output = execFileSync(process.execPath, [cli, '--check-env'], {
    env: { ...environment, PORT: '4200', SERVICE_ZIPS: '10001, 10002', DB_PATH: 'booking.sqlite' },
    encoding: 'utf8', timeout: 10000
  });
  assert.equal(output, 'Environment preflight passed. Configuration format checked offline.\n');
});

test('environment preflight requires a configured HTTPS origin', () => {
  for (const PUBLIC_URL of ['', 'http://voice.example.com', 'https://voice.example.com/webhooks',
    'https://voice.example.com?', 'https://voice.example.com/#', 'https://user@voice.example.com',
    'https://127.0.0.1', 'https://voice.example.com:0', 'https://voice.example.com\\']) {
    rejects({ PUBLIC_URL }, /PUBLIC_URL/);
  }
});

test('environment preflight requires a Twilio webhook token of the expected shape', () => {
  rejects({ TWILIO_AUTH_TOKEN: '' }, /TWILIO_AUTH_TOKEN/);
  rejects({ TWILIO_AUTH_TOKEN: 'a'.repeat(32) }, /TWILIO_AUTH_TOKEN/);
});

test('environment preflight requires strong, distinct operator and scheduler tokens', () => {
  rejects({ RETRY_TOKEN: '' }, /RETRY_TOKEN/);
  rejects({ SCHEDULER_TOKEN: '0123456789abcdef'.repeat(4) }, /SCHEDULER_TOKEN/);
  rejects({ SCHEDULER_TOKEN: environment.RETRY_TOKEN }, /distinct/);
});

test('environment preflight rejects outward effects and ambiguous switches', () => {
  rejects({ ENABLE_REAL_DEMO_CALLS: 'true' }, /ENABLE_REAL_DEMO_CALLS/);
  rejects({ LLM_ENABLED: 'TRUE' }, /LLM_ENABLED/);
  rejects({ CRM_URL: 'https://crm.example.com' }, /CRM_URL/);
  rejects({ TRIGGER_TOKEN: randomBytes(32).toString('hex') }, /TRIGGER_TOKEN/);
});

test('environment preflight requires a loopback bind and a usable port', () => {
  rejects({ HOST: '' }, /HOST/);
  rejects({ HOST: '0.0.0.0' }, /HOST/);
  for (const PORT of ['0', '65536', '3e3']) rejects({ PORT }, /PORT/);
});

test('environment preflight rejects malformed ZIP lists and transient storage', () => {
  rejects({ SERVICE_ZIPS: '10001,,10002' }, /SERVICE_ZIPS/);
  rejects({ DB_PATH: ':memory:' }, /DB_PATH/);
});

test('CLI fails closed on omitted, unknown or combined modes', () => {
  for (const args of [[], ['--live'], ['--dry', '--check-env']]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, '');
  }
});

test('dry preflight exercises the full loopback path in an empty environment', () => {
  const result = run(['--dry']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Loopback webhooks, TwiML, WSS signing and protected ICS download verified/);
  assert.doesNotMatch(result.stderr, /Twilio preflight failed/);
});

test('dry preflight stays isolated from inherited production settings and proxies', () => {
  const result = run(['--dry'], {
    PUBLIC_URL: 'invalid', HOST: '0.0.0.0', PORT: 'invalid', DB_PATH: '/dev/null',
    ENABLE_REAL_DEMO_CALLS: 'true', TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32),
    CRM_URL: 'https://crm.example.test', LLM_ENABLED: 'true',
    NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Dry preflight passed/);
});

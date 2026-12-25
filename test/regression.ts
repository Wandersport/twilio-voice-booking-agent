import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createApp, type Config } from '../src/server.js';
import { Store } from '../src/store.js';
import type { Booking } from '../src/booking.js';

const origin = 'https://voice.example.test';
const authToken = 'fixture-auth';
const sid = 'CA' + 'a'.repeat(32);
const config: Config = { publicUrl: origin, authToken, retryToken: 'fixture-retry',
  triggerToken: 'fixture-trigger', database: ':memory:', area: new Set(['10001']),
  verifiedRecipients: new Set(['+12025550123']) };
const options = { timeout: 10000 };
async function withApp(fn: (app: ReturnType<typeof createApp>, base: string) => Promise<void>,
  overrides: Partial<Config> = {}, rewrite?: Parameters<typeof createApp>[1]) {
  const app = createApp({...config, ...overrides}, rewrite ?? (async prompt => prompt));
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  try { await fn(app, 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port); }
  finally {
    for (const ws of app.wss.clients) ws.terminate();
    app.wss.close();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    app.store.close();
  }
}
function signed(base: string, route: string, params: Record<string, string | string[]>,
  signUrl = origin + route, contentType = 'application/x-www-form-urlencoded') {
  const body = new URLSearchParams();
  for (const [key, values] of Object.entries(params)) {
    for (const value of [values].flat()) body.append(key, value);
  }
  return fetch(base + route, {method: 'POST', headers: {'content-type': contentType,
    'x-twilio-signature': twilio.getExpectedTwilioSignature(authToken, signUrl, params)}, body});
}
for (const route of ['/incoming-call', '/call-events']) {
  test(`${route} rejects signed missing, malformed and repeated CallSid`, options, async () => withApp(async (_, base) => {
    for (const params of [{}, {CallSid: 'CA123'}, {CallSid: [sid, sid]}, {CallSid: [sid, 'CA' + 'b'.repeat(32)]}]) {
      assert.equal((await signed(base, route, params as Record<string, string | string[]>)).status, 400);
    }
    assert.equal((await signed(base, route, {CallSid: sid})).status, 200);
  }));
}
test('signed repeated callback metadata cannot create a fresh callback receipt', options, async () => withApp(async (_, base) => {
  const route = '/call-events';
  const canonical = {CallSid: sid, CallStatus: 'completed'};
  assert.deepEqual(await (await signed(base, route, canonical)).json(), {duplicate: false});
  assert.equal((await signed(base, route, {...canonical, CallStatus: ['completed', 'completed']})).status, 400);
  assert.deepEqual(await (await signed(base, route, {CallStatus: 'completed', CallSid: sid})).json(), {duplicate: true});
}));
test('SDK signature binds configured public origin and webhook route', options, async () => withApp(async (_, base) => {
  const params = {CallSid: sid};
  assert.equal((await signed(base, '/incoming-call', params, base + '/incoming-call')).status, 403);
  assert.equal((await signed(base, '/incoming-call', params, origin + '/call-events')).status, 403);
  assert.equal((await signed(base, '/incoming-call', params)).status, 200);
}));
test('signed webhook accepts form charset but rejects lookalike media type', options, async () => withApp(async (_, base) => {
  const route = '/incoming-call';
  assert.equal((await signed(base, route, {CallSid: sid}, origin + route, 'application/x-www-form-urlencoded-invalid')).status, 415);
  assert.equal((await signed(base, route, {CallSid: sid}, origin + route, 'application/x-www-form-urlencoded; charset=UTF-8')).status, 200);
}));
test('form parser preserves a leading question mark instead of stripping it like query strings', options, async () => withApp(async (_, base) => {
  const route = '/incoming-call';
  const validForCallSid = twilio.getExpectedTwilioSignature(authToken, origin + route, {CallSid: sid});
  const tampered = await fetch(base + route, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': validForCallSid},
    body: '?CallSid=' + sid
  });
  assert.equal(tampered.status, 403);
  const literalKeySig = twilio.getExpectedTwilioSignature(authToken, origin + route, {'?Note': 'ok', CallSid: sid});
  const accepted = await fetch(base + route, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': literalKeySig},
    body: '?Note=ok&CallSid=' + sid
  });
  assert.equal(accepted.status, 200);
}));
test('callback deduplication sorts keys canonically even when keys and values contain commas', options, async () => withApp(async (_, base) => {
  const route = '/call-events';
  const first = await signed(base, route, {CallSid: sid, a: 'b,c', 'a,b': 'c'});
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {duplicate: false});
  const reordered = await signed(base, route, {CallSid: sid, 'a,b': 'c', a: 'b,c'});
  assert.equal(reordered.status, 200);
  assert.deepEqual(await reordered.json(), {duplicate: true});
}));
test('WebSocket upgrade accepts standard TLS port 443 and rejects port 80 on WSS', options, async () => {
  await withApp(async (_, base) => {
    const attempt = (signUrl: string) => new WebSocket(base.replace('http:', 'ws:') + '/ws', {
      headers: {'x-twilio-signature': twilio.getExpectedTwilioSignature(authToken, signUrl, {})}
    });
    const ok443 = attempt('wss://voice.example.test:443/ws');
    await once(ok443, 'open');
    ok443.close();
    const bad80 = attempt('wss://voice.example.test:80/ws');
    assert.match(String((await once(bad80, 'error'))[0]), /403/);
    const badHttps = attempt('https://voice.example.test/ws');
    assert.match(String((await once(badHttps, 'error'))[0]), /403/);
  });
  await withApp(async (_, base) => {
    const attempt = (signUrl: string) => new WebSocket(base.replace('http:', 'ws:') + '/ws', {
      headers: {'x-twilio-signature': twilio.getExpectedTwilioSignature(authToken, signUrl, {})}
    });
    const okCustom = attempt('wss://voice.example.test:8443/ws');
    await once(okCustom, 'open');
    okCustom.close();
    const okPortless = attempt('wss://voice.example.test/ws');
    await once(okPortless, 'open');
    okPortless.close();
    const bad443 = attempt('wss://voice.example.test:443/ws');
    assert.match(String((await once(bad443, 'error'))[0]), /403/);
  }, {publicUrl: 'https://voice.example.test:8443'});
});
test('invalid outbound authorization cannot consume the trigger reservation', options, async () => withApp(async (_, base) => {
  const post = (authorization?: string, contentType = 'application/json') => fetch(base + '/trigger-demo-call', {
    method: 'POST', headers: {'content-type': contentType, 'idempotency-key': 'fixture-key-00001',
      ...(authorization === undefined ? {} : {authorization})}, body: JSON.stringify({to: '+12025550123'})});
  for (const value of [undefined, 'Bearer', 'Basic fixture-trigger', 'Bearer fixture-auth', 'Bearer fixture-retry', 'Bearer fixture-triggerx']) {
    assert.equal((await post(value)).status, 401);
  }
  assert.equal((await post('Bearer fixture-trigger', 'application/json-invalid')).status, 415);
  assert.deepEqual(await (await post('Bearer fixture-trigger')).json(), {status: 'dry-run', duplicate: false});
}));

async function connect(base: string) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', {headers: {
    'x-twilio-signature': twilio.getExpectedTwilioSignature(authToken, 'wss://voice.example.test/ws', {})}});
  await once(ws, 'open');
  return ws;
}
function collect(ws: WebSocket, count: number) {
  return new Promise<any[]>(resolve => {
    const messages: any[] = [];
    const listener = (raw: Buffer) => {
      messages.push(JSON.parse(raw.toString()));
      if (messages.length === count) { ws.off('message', listener); resolve(messages); }
    };
    ws.on('message', listener);
  });
}
function prompt(ws: WebSocket, voicePrompt: string) {
  ws.send(JSON.stringify({type: 'prompt', voicePrompt, last: true}));
}
async function setup(ws: WebSocket) {
  const messages = collect(ws, 1);
  ws.send(JSON.stringify({type: 'setup', callSid: sid}));
  await messages;
}
test('rapid midcall language flips cancel stale rewrites and preserve booking stage', options, async () => {
  let hold = false;
  const pending: {text: string; signal: AbortSignal; release: (text: string) => void}[] = [];
  await withApp(async (app, base) => {
    const ws = await connect(base);
    await setup(ws);
    const zip = collect(ws, 1); prompt(ws, 'home'); await zip;
    hold = true;
    const changes = collect(ws, 5);
    for (const language of ['Spanish', 'English', 'Spanish', 'English', 'Spanish']) prompt(ws, language);
    assert.deepEqual((await changes).map(m => m.ttsLanguage), ['es-US', 'en-US', 'es-US', 'en-US', 'es-US']);
    assert.equal(pending.length, 5);
    assert.ok(pending.slice(0, -1).every(p => p.signal.aborted));
    assert.equal(pending[4].signal.aborted, false);
    const response = collect(ws, 1);
    for (const p of pending) p.release(p.text);
    assert.match((await response)[0].token, /postal/);
    assert.equal(app.store.get(sid)?.stage, 'zip');
    assert.equal(app.store.get(sid)?.service, 'home');
    hold = false;
    const next = collect(ws, 1); prompt(ws, '10001');
    assert.match((await next)[0].token, /urgente/);
  }, {}, async (text, signal) => hold ? new Promise<string>(release => pending.push({text, signal, release})) : text);
});
test('concurrent terminal prompt burst produces one CRM effect and preserves denial', options, async () => {
  const keys: string[] = [];
  const crm = createServer((req, res) => {
    keys.push(String(req.headers['idempotency-key'])); req.resume(); res.writeHead(200).end();
  });
  crm.listen(0, '127.0.0.1'); await once(crm, 'listening');
  try {
    await withApp(async (app, base) => {
      const deliveries: Promise<boolean>[] = [];
      const deliver = app.store.deliver.bind(app.store);
      app.store.deliver = (id, send) => {
        const delivery = deliver(id, send);
        deliveries.push(delivery);
        return delivery;
      };
      const ws = await connect(base); await setup(ws);
      for (const answer of ['home', '10001', 'routine', 'morning']) {
        const response = collect(ws, 1); prompt(ws, answer); await response;
      }
      const responses = collect(ws, 20);
      for (let i = 0; i < 20; i++) prompt(ws, 'no');
      await responses;
      const done = app.store.get(sid)!;
      assert.equal(done.consent, 'none'); assert.equal(done.summary, undefined); assert.equal(done.outcome, 'booking');
      // A retry can see an outstanding claim or an already delivered record, never a new effect.
      const retries = await Promise.all(Array.from({length: 10}, () => fetch(base + '/retry', {method: 'POST', headers: {authorization: 'Bearer fixture-retry'}})));
      assert.ok(retries.every(r => r.status === 200));
      assert.deepEqual(await Promise.all(deliveries), [true]);
      assert.deepEqual(keys, [sid + ':request']);
    }, {crmUrl: 'http://127.0.0.1:' + (crm.address() as AddressInfo).port});
  } finally { await new Promise<void>(resolve => crm.close(() => resolve())); }
});

test('dead letter partial recovery retries only the remaining failure', options, async () => withApp(async (app, base) => {
  const calls = ['a', 'b', 'c'];
  for (const callSid of calls) {
    const booking: Booking = {callSid, stage: 'done', language: 'en', outcome: 'alert', reason: 'human-request'};
    app.store.save(booking, callSid + ':event');
    await app.store.deliver(callSid + ':request', async () => { throw new Error('offline'); });
  }
  assert.equal((await fetch(base + '/retry', {method: 'POST', headers: {authorization: 'Bearer fixture-trigger'}})).status, 401);
  assert.ok(app.store.queue().every(row => row.attempts === 1));
  const effects: string[] = [];
  for (const row of app.store.queue()) await app.store.deliver(String(row.id), async id => {
    if (id === 'b:request') throw new Error('still offline');
    effects.push(id);
  });
  assert.deepEqual(app.store.queue().map(row => ({...row})), [{id: 'b:request', status: 'failed', attempts: 2}]);
  for (const row of app.store.queue()) await app.store.deliver(String(row.id), async id => { effects.push(id); });
  assert.deepEqual(effects.sort(), calls.map(id => id + ':request'));
  assert.equal(app.store.queue().length, 0);
}));
test('failed retry retains attempts and stable id while successful retry clears queue', async () => {
  const store = new Store(':memory:');
  try {
    store.save({callSid: sid, stage: 'done', language: 'es', outcome: 'alert'}, 'event');
    const id = sid + ':request';
    for (let i = 1; i <= 3; i++) {
      assert.equal(await store.deliver(id, async key => { assert.equal(key, id); throw new Error('failed'); }), false);
      assert.equal(store.queue()[0].attempts, i);
    }
    assert.equal(await store.deliver(id, async key => assert.equal(key, id)), true);
    assert.equal(await store.deliver(id, async () => assert.fail('duplicate delivery')), false);
  } finally { store.close(); }
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createApp } from '../src/server.js';

const config = {
  publicUrl: 'https://voice.example.test', authToken: 'synthetic-twilio-token',
  retryToken: 'synthetic-retry-token', triggerToken: 'synthetic-trigger-token',
  crmToken: 'synthetic-crm-token', database: ':memory:', area: new Set(['10001'])
};
const schedulerToken = randomBytes(32).toString('hex');
const english = 'CA' + '1'.repeat(32);
const spanish = 'CA' + '2'.repeat(32);
const active = 'CA' + '3'.repeat(32);
const alert = 'CA' + '4'.repeat(32);
const unknown = 'CA' + '5'.repeat(32);
const madrid = { startsAt: '2026-03-29T09:00:00+02:00', endsAt: '2026-03-29T09:30:00+02:00' };

async function listen(t: TestContext, token?: string) {
  const app = createApp({ ...config, schedulerToken: token }, async prompt => prompt);
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    app.wss.close();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    app.store.close();
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
  const post = (id: string, token: string | null = schedulerToken, body = JSON.stringify(madrid), contentType = 'application/json') =>
    fetch(`${base}/bookings/${id}/confirm`, {
      method: 'POST', headers: { 'content-type': contentType, ...(token === null ? {} : { authorization: 'Bearer ' + token }) }, body
    });
  const get = (path: string, token: string) => fetch(base + path, { headers: { authorization: 'Bearer ' + token } });
  const intake = async (callSid: string, prompts: string[]) => {
    const form = { CallSid: callSid };
    const signature = twilio.getExpectedTwilioSignature(config.authToken, config.publicUrl + '/incoming-call', form);
    const response = await fetch(base + '/incoming-call', {
      method: 'POST', headers: { 'x-twilio-signature': signature }, body: new URLSearchParams(form)
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /ConversationRelay/);
    const wsSignature = twilio.getExpectedTwilioSignature(config.authToken, 'wss://voice.example.test/ws', {});
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { headers: { 'x-twilio-signature': wsSignature } });
    sockets.add(ws);
    try {
      await once(ws, 'open');
      const exchange = (message: object) => new Promise<string>(resolve => {
        const receive = (raw: Buffer) => {
          const output = JSON.parse(raw.toString());
          if (output.type !== 'text') return;
          ws.off('message', receive);
          resolve(output.token);
        };
        ws.on('message', receive);
        ws.send(JSON.stringify(message));
      });
      let spoken = await exchange({ type: 'setup', callSid });
      for (const voicePrompt of prompts) spoken = await exchange({ type: 'prompt', voicePrompt, last: true });
      return spoken;
    } finally {
      ws.terminate();
    }
  };
  return { app, post, get, intake };
}

async function denied(response: Response, status: number, error: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { error });
}

async function capability(response: Response, id: string): Promise<{ path: string; token: string }> {
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('location'), null);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ['path', 'token']);
  assert.equal(result.path, `/bookings/${id}/calendar.ics`);
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
  return result;
}

test('scheduler token configuration rejects malformed, weak and reused secrets', () => {
  for (const token of ['', 'short', 'a'.repeat(64), '0123456789abcdef'.repeat(4), schedulerToken + '\n']) {
    assert.throws(() => createApp({ ...config, schedulerToken: token }), /independently generated scheduler token/);
  }
  for (const key of ['authToken', 'retryToken', 'triggerToken', 'crmToken'] as const) {
    assert.throws(() => createApp({ ...config, [key]: schedulerToken, schedulerToken }), /independently generated scheduler token/);
  }
});

test('HTTP confirmation stays disabled without scheduler configuration', { timeout: 10000 }, async t => {
  const { post, intake, get } = await listen(t);
  assert.match(await intake(english, ['home', '10001', 'routine', 'morning', 'no']), /request has been recorded/);
  await denied(await post(english), 404, 'not found');
  await denied(await get(`/bookings/${english}/calendar.ics`, schedulerToken), 404, 'not found');
});

test('scheduler requires its own bearer and a completed booking request', { timeout: 10000 }, async t => {
  const { post, intake } = await listen(t, schedulerToken);
  await intake(english, ['home', '10001', 'routine', 'morning', 'no']);
  await intake(active, ['home', '10001', 'routine', 'morning']);
  await intake(alert, ['human']);
  for (const token of [null, config.authToken, config.retryToken, config.triggerToken, config.crmToken, 'f'.repeat(64)]) {
    await denied(await post(english, token), 401, 'unauthorized');
  }
  for (const id of [active, alert, unknown, 'invalid']) await denied(await post(id), 404, 'not found');
  await capability(await post(english), english);
});

test('scheduler rejects unbounded or invalid appointment inputs before confirming', { timeout: 10000 }, async t => {
  const { post, intake } = await listen(t, schedulerToken);
  await intake(english, ['home', '10001', 'routine', 'morning', 'no']);
  await denied(await post(english, schedulerToken, '{}', 'text/plain'), 415, 'JSON required');
  await denied(await post(english, schedulerToken, ' '.repeat(1025)), 413, 'request too large');
  for (const body of ['{', 'null', '[]', '{}', JSON.stringify({ ...madrid, timezone: 'Europe/Madrid' })]) {
    await denied(await post(english, schedulerToken, body), 400, 'invalid request');
  }
  for (const times of [
    { ...madrid, startsAt: '2026-03-29T09:00:00' },
    { ...madrid, startsAt: '2026-02-29T09:00:00+01:00' },
    { ...madrid, startsAt: '2026-02-30T09:00:00Z' },
    { ...madrid, startsAt: '2026-03-28T24:00:00+01:00' },
    { ...madrid, startsAt: '2026-03-28T09:00:00+24:00' },
    { ...madrid, startsAt: '2026-03-28T09:00:00+00:60' },
    { ...madrid, startsAt: '2026-03-28T09:00:00-00:00' },
    { ...madrid, startsAt: '2026-03-28T09:00:60Z' },
    { ...madrid, startsAt: '2026-03-28T09:00:00.001Z' },
    { ...madrid, startsAt: '2026-03-28T09:00:00Z\n' },
    { ...madrid, startsAt: '0001-01-01T00:00:00+01:00' },
    { ...madrid, endsAt: '9999-12-31T23:59:59-01:00' },
    { ...madrid, endsAt: '2026-03-29T07:00:00Z' },
    { ...madrid, endsAt: '2026-03-29T07:29:00+01:00' },
    { ...madrid, endsAt: 0 }
  ]) await denied(await post(english, schedulerToken, JSON.stringify(times)), 400, 'invalid appointment times');
  await capability(await post(english), english);
});

test('English and Spanish completed intakes yield private, booking-specific calendars once', { timeout: 10000 }, async t => {
  const { app, post, get, intake } = await listen(t, schedulerToken);
  assert.match(await intake(english, ['home', '10001', 'routine', 'morning', 'no']), /request has been recorded/);
  assert.match(await intake(spanish, ['Spanish', 'dentista', '10001', 'rutina', 'tarde', 'SMS']), /solicitud está registrada/);
  const en = await capability(await post(english), english);
  await denied(await post(english, en.token), 401, 'unauthorized');
  const overlap = JSON.stringify({ startsAt: '2026-10-25T02:30:00+02:00', endsAt: '2026-10-25T02:30:00.000+01:00' });
  const racing = await Promise.all(Array.from({ length: 8 }, () => post(spanish, schedulerToken, overlap)));
  assert.equal(racing.filter(response => response.status === 201).length, 1);
  const es = await capability(racing.find(response => response.status === 201)!, spanish);
  for (const response of racing.filter(response => response.status !== 201)) await denied(response, 409, 'already confirmed');
  await denied(await post(english, schedulerToken, overlap), 409, 'already confirmed');

  assert.notEqual(en.token, es.token);
  await denied(await get(en.path, es.token), 404, 'not found');
  await denied(await get(es.path, en.token), 404, 'not found');
  await denied(await get(en.path, schedulerToken), 404, 'not found');
  for (const [result, dates] of [
    [en, /\r\nDTSTART:20260329T070000Z\r\nDTEND:20260329T073000Z\r\n/],
    [es, /\r\nDTSTART:20261025T003000Z\r\nDTEND:20261025T013000Z\r\n/]
  ] as const) {
    const response = await get(result.path, result.token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/calendar; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const ics = await response.text();
    assert.match(ics, dates);
    assert.match(ics, /\r\nSTATUS:CONFIRMED\r\n/);
    for (const value of [english, spanish, en.token, es.token, schedulerToken]) assert.equal(ics.includes(value), false);
  }
  assert.equal(app.store.revokeCalendar(english), true);
  await denied(await get(en.path, en.token), 404, 'not found');
  await denied(await post(english), 409, 'already confirmed');
});

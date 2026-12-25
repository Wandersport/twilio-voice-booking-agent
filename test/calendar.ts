import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { calendarTimestamp, parseAppointmentTimestamp, serializeCalendar } from '../src/calendar.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import type { Booking } from '../src/booking.js';

const first = 'CA' + '1'.repeat(32);
const second = 'CA' + '2'.repeat(32);
const pending = 'CA' + '3'.repeat(32);
const alert = 'CA' + '4'.repeat(32);
const active = 'CA' + '5'.repeat(32);
const unknown = 'CA' + '6'.repeat(32);
const fixture: Booking = {
  callSid: first, stage: 'done', outcome: 'booking', language: 'es', service: 'dental',
  zip: '28001', contact: '+15550100101', slot: 'morning',
  summary: { channel: 'sms', text: 'Private request details' }
};
const start = new Date('2026-03-29T09:00:00+02:00');
const end = new Date('2026-03-29T09:30:00+02:00');
const event = {
  uid: 'opaque@voice-booking-agent', startsAt: '20260329T070000Z',
  endsAt: '20260329T073000Z', confirmedAt: '20260328T230000Z', sequence: 0
};

test('calendar contains exactly one confirmed event with CRLF and required fields', () => {
  const ics = serializeCalendar(event);
  assert.match(ics, /^BEGIN:VCALENDAR\r\nPRODID:.+\r\nVERSION:2\.0\r\nBEGIN:VEVENT\r\n/);
  assert.match(ics, /\r\nSTATUS:CONFIRMED\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n$/);
  assert.equal(ics.match(/BEGIN:VEVENT/g)?.length, 1);
  assert.doesNotMatch(ics.replace(/\r\n/g, ''), /[\r\n]/);
});

test('TEXT escapes delimiters, backslashes and newline injection', () => {
  const ics = serializeCalendar(event, 'Visita, área; A\\B\r\nATTENDEE:bad\rNext\nLast\u0000');
  assert.ok(ics.includes('SUMMARY:Visita\\, área\\; A\\\\B\\nATTENDEE:bad\\nNext\\nLast\r\n'));
  assert.doesNotMatch(ics, /\r\nATTENDEE:/);
});

test('UTF-8 folding stays within 75 octets and unfolds losslessly', () => {
  const summary = 'a'.repeat(65) + '🦷mañana'.repeat(18);
  const bytes = Buffer.from(serializeCalendar(event, summary));
  const physicalLines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\r\n');
  assert.ok(physicalLines.filter(line => line.startsWith(' ')).length > 2);
  assert.ok(physicalLines.every(line => Buffer.byteLength(line) <= 75));
  assert.ok(physicalLines.join('\r\n').replace(/\r\n /g, '').includes('SUMMARY:' + summary + '\r\n'));
});

test('Madrid spring and autumn transitions use the offset of each appointment', () => {
  for (const [timestamp, expected] of [
    ['2026-03-28T09:00:00+01:00', '20260328T080000Z'],
    ['2026-03-29T09:00:00+02:00', '20260329T070000Z'],
    ['2026-10-24T14:00:00+02:00', '20261024T120000Z'],
    ['2026-10-25T14:00:00+01:00', '20261025T130000Z']
  ]) assert.equal(calendarTimestamp(new Date(timestamp)), expected);
});

test('repeated local time during autumn overlap remains two distinct instants', () => {
  assert.equal(calendarTimestamp(new Date('2026-10-25T02:30:00+02:00')), '20261025T003000Z');
  assert.equal(calendarTimestamp(new Date('2026-10-25T02:30:00+01:00')), '20261025T013000Z');
});

test('Madrid DST spans, midnight UTC rollovers and leap boundaries parse accurately', () => {
  const springStart = parseAppointmentTimestamp('2026-03-29T01:45:00+01:00')!;
  const springEnd = parseAppointmentTimestamp('2026-03-29T03:15:00+02:00')!;
  assert.equal(calendarTimestamp(springStart), '20260329T004500Z');
  assert.equal(calendarTimestamp(springEnd), '20260329T011500Z');
  assert.equal(springEnd.getTime() - springStart.getTime(), 30 * 60 * 1000);

  const autumnStart = parseAppointmentTimestamp('2026-10-25T02:45:00+02:00')!;
  const autumnEnd = parseAppointmentTimestamp('2026-10-25T02:15:00+01:00')!;
  assert.equal(calendarTimestamp(autumnStart), '20261025T004500Z');
  assert.equal(calendarTimestamp(autumnEnd), '20261025T011500Z');
  assert.equal(autumnEnd.getTime() - autumnStart.getTime(), 30 * 60 * 1000);

  for (const [raw, expected] of [
    ['2026-03-29T00:30:00+01:00', '20260328T233000Z'],
    ['2026-10-25T00:30:00+02:00', '20261024T223000Z'],
    ['2027-01-01T00:15:00+01:00', '20261231T231500Z'],
    ['2028-02-29T09:00:00+01:00', '20280229T080000Z'],
    ['2026-03-29t09:00:00.000000000z', '20260329T090000Z']
  ]) {
    const parsed = parseAppointmentTimestamp(raw);
    assert.ok(parsed, raw);
    assert.equal(calendarTimestamp(parsed), expected);
  }
  assert.equal(parseAppointmentTimestamp('2100-02-29T09:00:00+01:00'), undefined);
});

test('invalid and subsecond-only appointments cannot be confirmed', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.save(fixture, 'request');
  assert.throws(() => store.confirmBooking(first, new Date(NaN), end), RangeError);
  assert.throws(() => store.confirmBooking(first, new Date('+010000-01-01T00:00Z'), end), RangeError);
  assert.throws(() => store.confirmBooking(first, end, start), RangeError);
  assert.throws(() => store.confirmBooking(first, start, new Date(start.getTime() + 500)), RangeError);
  assert.ok(store.confirmBooking(first, start, end));
});

test('legacy requests remain pending and calendar access survives a database restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-calendar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'test.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec('CREATE TABLE calls (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  legacy.prepare('INSERT INTO calls VALUES (?,?)').run(first, JSON.stringify(fixture));
  legacy.close();
  const writer = new Store(dbPath);
  assert.equal(writer.authorizedCalendar(first, 'A'.repeat(43)), undefined);
  const capability = writer.confirmBooking(first, start, end)!;
  writer.close();

  const verifier = new DatabaseSync(dbPath);
  const row = verifier.prepare('SELECT digest FROM calendars WHERE call_id=?').get(first);
  assert.deepEqual(Buffer.from(row?.digest as Uint8Array), createHash('sha256').update(capability.token).digest());
  assert.equal(verifier.prepare('SELECT body FROM calls WHERE id=?').get(first)?.body, JSON.stringify(fixture));
  verifier.close();

  const restarted = new Store(dbPath);
  t.after(() => restarted.close());
  assert.equal(restarted.authorizedCalendar(first, capability.token)?.startsAt, event.startsAt);
  assert.equal(restarted.confirmBooking(first, start, end), undefined);
});

test('calendar HTTP capability and lifecycle', async t => {
  const app = createApp({
    publicUrl: 'https://voice.example.test', authToken: 'synthetic-twilio-token',
    retryToken: 'synthetic-operator-token', database: ':memory:', area: new Set()
  });
  t.after(async () => {
    app.wss.close();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    app.store.close();
  });
  for (const record of [
    fixture,
    { ...fixture, callSid: second },
    { ...fixture, callSid: pending },
    { ...fixture, callSid: alert, outcome: 'alert' },
    { ...fixture, callSid: active, stage: 'slot', outcome: undefined }
  ] satisfies Booking[]) app.store.save(record, record.callSid);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
  const path = (id: string) => '/bookings/' + id + '/calendar.ics';
  const get = (path: string, token?: string) => fetch(base + path, {
    headers: token ? { authorization: 'Bearer ' + token } : undefined
  });
  const denied = async (response: Response) => {
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'not found' });
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(response.headers.get('content-disposition'), null);
  };
  const one = app.store.confirmBooking(first, start, end)!;
  const two = app.store.confirmBooking(second, new Date('2026-10-25T14:00:00+01:00'),
    new Date('2026-10-25T14:30:00+01:00'))!;

  await t.test('a confirmed booking downloads its actual appointment with private response headers', async () => {
    assert.equal(one.path, path(first));
    const res = await get(one.path, one.token);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/calendar; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="booking.ics"');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const ics = await res.text();
    assert.match(ics, /\r\nDTSTAMP:\d{8}T\d{6}Z\r\nDTSTART:20260329T070000Z\r\nDTEND:20260329T073000Z\r\n/);
    assert.equal(await (await get(one.path, one.token)).text(), ics);
  });
  await t.test('capabilities use 32 random bytes and cannot cross bookings', async () => {
    for (const capability of [one, two]) {
      assert.match(capability.token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(Buffer.from(capability.token, 'base64url').length, 32);
      assert.equal(capability.path.includes(capability.token), false);
    }
    assert.notEqual(one.token, two.token);
    await denied(await get(two.path, one.token));
    await denied(await get(one.path, two.token));
    const another = await (await get(two.path, two.token)).text();
    assert.match(another, /DTSTART:20261025T130000Z/);
    assert.notEqual(another.match(/UID:.+/)?.[0], (await (await get(one.path, one.token)).text()).match(/UID:.+/)?.[0]);
  });
  await t.test('missing, malformed, incorrect and URL credentials yield uniform 404s', async () => {
    await denied(await get(one.path));
    await denied(await get(one.path, 'short'));
    await denied(await get(one.path, 'synthetic-operator-token'));
    await denied(await get(one.path, 'Z'.repeat(43)));
    await denied(await get(one.path + '?token=' + one.token));
    await denied(await get(one.path + '?token=wrong', one.token));
    await denied(await get(path('invalid'), one.token));
    await denied(await get(path(unknown), one.token));
  });
  await t.test('pending requests, alerts and active calls cannot download', async () => {
    assert.equal(app.store.confirmBooking(alert, start, end), undefined);
    assert.equal(app.store.confirmBooking(active, start, end), undefined);
    assert.equal(app.store.confirmBooking(unknown, start, end), undefined);
    for (const id of [pending, alert, active]) await denied(await get(path(id), one.token));
  });
  await t.test('calendar exposes neither booking data nor authentication material', async () => {
    const res = await get(one.path, one.token);
    const output = JSON.stringify([...res.headers]) + await res.text();
    for (const value of [first, second, fixture.contact!, fixture.zip!, fixture.summary!.text,
      fixture.service!, one.token, two.token, 'synthetic-operator-token']) assert.equal(output.includes(value), false);
  });
  await t.test('revocation and reissue invalidate the original capability', async () => {
    assert.equal(app.store.confirmBooking(first, start, end), undefined);
    const original = await (await get(one.path, one.token)).text();
    assert.equal(app.store.revokeCalendar(first), true);
    assert.equal(app.store.revokeCalendar(first), false);
    await denied(await get(one.path, one.token));
    const replacement = app.store.confirmBooking(first, new Date('2026-03-29T14:00:00+02:00'),
      new Date('2026-03-29T14:30:00+02:00'))!;
    assert.notEqual(replacement.token, one.token);
    await denied(await get(one.path, one.token));
    const result = await get(replacement.path, replacement.token);
    assert.equal(result.status, 200);
    const updated = await result.text();
    assert.equal(updated.match(/UID:.+/)?.[0], original.match(/UID:.+/)?.[0]);
    assert.match(original, /\r\nSEQUENCE:0\r\n/);
    assert.match(updated, /\r\nDTSTART:20260329T120000Z\r\nDTEND:20260329T123000Z\r\nSUMMARY:[^\r]+\r\nSEQUENCE:1\r\n/);
  });
  await t.test('a previously confirmed call that becomes ineligible cannot download', async () => {
    app.store.save({ ...fixture, callSid: second, outcome: 'alert' }, 'second-reclassified');
    await denied(await get(two.path, two.token));
  });
});

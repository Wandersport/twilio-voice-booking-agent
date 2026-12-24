import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Booking } from './booking.js';
import { calendarTimestamp, type CalendarEvent } from './calendar.js';

const capabilityDigest = (token: string) => createHash('sha256').update(token).digest();
const calendarEligible = "json_extract(body, '$.stage') = 'done' AND json_extract(body, '$.outcome') = 'booking'";
export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calendars (call_id TEXT PRIMARY KEY, uid TEXT NOT NULL,
        starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, confirmed_at TEXT NOT NULL,
        sequence INTEGER NOT NULL DEFAULT 0, digest BLOB);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, body TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS demo_triggers (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS demo_trigger_time ON demo_triggers(created);
      UPDATE outbox SET status='failed' WHERE status='sending';`);
  }
  reserveDemo(id: string, recipient: string, now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT recipient,status FROM demo_triggers WHERE id=?').get(id);
      let result: string;
      if (row) result = row.recipient === recipient ? String(row.status) : 'conflict';
      else if (Number(this.db.prepare('SELECT count(*) AS n FROM demo_triggers WHERE created>?').get(now - 3600000)!.n) >= 3 ||
        Number(this.db.prepare('SELECT count(*) AS n FROM demo_triggers').get()!.n) >= 10000) result = 'limited';
      else {
        this.db.prepare("INSERT INTO demo_triggers VALUES (?,?,?,'reserved')").run(id, recipient, now);
        result = 'new';
      }
      this.db.exec('COMMIT');
      return result;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  finishDemo(id: string, status: 'dry-run' | 'accepted' | 'unknown') {
    this.db.prepare("UPDATE demo_triggers SET status=? WHERE id=? AND status='reserved'").run(status, id);
  }
  get(id: string): Booking | undefined {
    const row = this.db.prepare('SELECT body FROM calls WHERE id=?').get(id);
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  confirmBooking(id: string, startsAt: Date, endsAt: Date, { reissueRevoked = true } = {}): { path: string; token: string } | undefined {
    const start = calendarTimestamp(startsAt);
    const end = calendarTimestamp(endsAt);
    if (end <= start) throw new RangeError('Appointment end must follow start');
    const token = randomBytes(32).toString('base64url');
    const result = this.db.prepare(`INSERT INTO calendars (call_id,uid,starts_at,ends_at,confirmed_at,digest)
      SELECT id,?,?,?,?,? FROM calls WHERE id=? AND ${calendarEligible}
      ON CONFLICT(call_id) DO UPDATE SET starts_at=excluded.starts_at, ends_at=excluded.ends_at,
        confirmed_at=excluded.confirmed_at, sequence=calendars.sequence+1, digest=excluded.digest
      WHERE ? AND calendars.digest IS NULL`).run(
      randomUUID() + '@voice-booking-agent', start, end, calendarTimestamp(new Date()), capabilityDigest(token), id, Number(reissueRevoked)
    );
    return result.changes ? { path: '/bookings/' + encodeURIComponent(id) + '/calendar.ics', token } : undefined;
  }
  revokeCalendar(id: string): boolean {
    return Boolean(this.db.prepare('UPDATE calendars SET digest=NULL WHERE call_id=? AND digest IS NOT NULL').run(id).changes);
  }
  authorizedCalendar(id: string, token: string): CalendarEvent | undefined {
    const row = this.db.prepare(`SELECT uid,starts_at,ends_at,confirmed_at,sequence,digest
      FROM calendars JOIN calls ON calls.id=calendars.call_id WHERE calls.id=? AND digest IS NOT NULL AND ${calendarEligible}`).get(id);
    const digest = row?.digest as Uint8Array | undefined;
    const matches = timingSafeEqual(capabilityDigest(token), digest ?? Buffer.alloc(32));
    if (!row || !matches) return undefined;
    return {
      uid: String(row.uid),
      startsAt: String(row.starts_at),
      endsAt: String(row.ends_at),
      confirmedAt: String(row.confirmed_at),
      sequence: Number(row.sequence)
    };
  }
  save(b: Booking, trigger: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO events VALUES (?)').run(trigger).changes;
      if (inserted) {
        this.db.prepare('INSERT INTO calls VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(b.callSid, JSON.stringify(b));
        if (b.outcome) this.db.prepare("INSERT OR IGNORE INTO outbox(id,body,status) VALUES (?,?,'pending')").run(b.callSid + ':request', JSON.stringify(b));
      }
      this.db.exec('COMMIT');
      return Boolean(inserted);
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  event(id: string): boolean {
    return Boolean(this.db.prepare('INSERT OR IGNORE INTO events VALUES (?)').run(id).changes);
  }
  async deliver(id: string, send: (id: string, b: Booking) => Promise<void>): Promise<boolean> {
    const claim = this.db.prepare("UPDATE outbox SET status='sending', attempts=attempts+1 WHERE id=? AND status IN ('pending','failed')").run(id);
    if (!claim.changes) return false;
    const row = this.db.prepare('SELECT body FROM outbox WHERE id=?').get(id)!;
    try {
      await send(id, JSON.parse(String(row.body)));
      this.db.prepare("UPDATE outbox SET status='sent' WHERE id=?").run(id);
      return true;
    } catch {
      this.db.prepare("UPDATE outbox SET status='failed' WHERE id=?").run(id);
      return false;
    }
  }
  queue() { return this.db.prepare("SELECT id,status,attempts FROM outbox WHERE status IN ('failed','pending')").all(); }
  close() { this.db.close(); }
}

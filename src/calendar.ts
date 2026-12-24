export interface CalendarEvent {
  uid: string;
  startsAt: string;
  endsAt: string;
  confirmedAt: string;
  sequence: number;
}

export function parseAppointmentTimestamp(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value.length > 35 || value.trim() !== value) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})[Tt]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.0{1,9})?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[1].startsWith('0000') || match[3] === '-00:00') return undefined;
  const local = match[1] + 'T' + match[2];
  // Check the wall-clock fields before applying the offset, since Date normalizes some invalid days.
  const wallClock = new Date(local + 'Z');
  if (!Number.isFinite(wallClock.getTime()) || wallClock.toISOString() !== local + '.000Z') return undefined;
  const instant = new Date(local + match[3].toUpperCase());
  const year = instant.getUTCFullYear();
  return year >= 1 && year <= 9999 ? instant : undefined;
}

export function calendarTimestamp(date: Date): string {
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) throw new RangeError('Invalid calendar date');
  return date.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
}

function escapeText(value: string): string {
  return value.replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/[;,]/g, '\\$&');
}

function fold(line: string): string {
  let octets = 0;
  let result = '';
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (octets + size > 75) {
      result += '\r\n ';
      octets = 1;
    }
    result += character;
    octets += size;
  }
  return result;
}

export function serializeCalendar(event: CalendarEvent, summary = 'Confirmed appointment'): string {
  return [
    'BEGIN:VCALENDAR',
    'PRODID:-//Voice Booking Agent//Calendar Export//EN',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:' + escapeText(event.uid),
    'DTSTAMP:' + event.confirmedAt,
    'DTSTART:' + event.startsAt,
    'DTEND:' + event.endsAt,
    'SUMMARY:' + escapeText(summary),
    'SEQUENCE:' + event.sequence,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].map(fold).join('\r\n') + '\r\n';
}

export interface CalendarEvent {
  uid: string;
  startsAt: string;
  endsAt: string;
  confirmedAt: string;
  sequence: number;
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

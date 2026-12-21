export type Language = 'en' | 'es';
export type Stage = 'service' | 'zip' | 'priority' | 'slot' | 'consent' | 'done';
export interface Booking {
  callSid: string;
  language: Language;
  contact?: string;
  stage: Stage;
  service?: 'home' | 'dental';
  zip?: string;
  priority?: 'urgent' | 'routine';
  slot?: 'morning' | 'afternoon';
  consent?: 'sms' | 'whatsapp' | 'none';
  summary?: { channel: 'sms' | 'whatsapp'; text: string };
  outcome?: 'booking' | 'alert';
  reason?: string;
}
const questions: Record<Stage, [string, string]> = {
  service: ['Home service or dental appointment? Say Spanish to switch languages.', '¿Servicio del hogar o cita dental? Diga inglés para cambiar el idioma.'],
  zip: ['What is your five digit ZIP code?', '¿Cuál es su código postal de cinco dígitos?'],
  priority: ['Is this urgent or routine?', '¿Es urgente o de rutina?'],
  slot: ['Do you prefer morning or afternoon?', '¿Prefiere la mañana o la tarde?'],
  consent: ['May we contact you about this request? Say SMS, WhatsApp, or no.', '¿Podemos contactarle sobre esta solicitud? Diga SMS, WhatsApp o no.'],
  done: ['Your request has been recorded. A person will confirm availability.', 'Su solicitud está registrada. Una persona confirmará la disponibilidad.']
};
export function question(b: Booking): string {
  if (b.reason === 'after-hours-emergency') return b.language === 'en'
    ? 'We are closed. If you are in immediate danger, contact local emergency services. Your request is recorded for human review.'
    : 'Estamos cerrados. Si está en peligro inmediato, contacte a los servicios de emergencia locales. Su solicitud queda registrada para revisión.';
  if (b.outcome === 'alert') return b.language === 'en'
    ? 'Your request has been recorded for human review.'
    : 'Su solicitud está registrada para revisión por una persona.';
  return questions[b.stage][b.language === 'en' ? 0 : 1];
}
export function advance(b: Booking, input: string, area: Set<string>, now = new Date()): Booking {
  const next = { ...b };
  const t = input.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[.!?¿¡,]/g, '').trim();
  if (/\b(hola|necesito|cita|hogar|dentista|rutina|manana|tarde|urgente|persona|emergencia)\b/.test(t)) next.language = 'es';
  else if (/\b(hello|home|dentist|routine|morning|afternoon|urgent|human|emergency)\b/.test(t)) next.language = 'en';
  if (/^(spanish|espanol|en espanol)$/.test(t)) { next.language = 'es'; return next; }
  if (/^(english|ingles|en ingles)$/.test(t)) { next.language = 'en'; return next; }
  if (b.stage === 'done') return next;
  if (/\b(emergency|emergencia)\b/.test(t)) {
    const local = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short',
      hour: 'numeric', hourCycle: 'h23' }).formatToParts(now);
    const hour = Number(local.find(part => part.type === 'hour')?.value);
    const weekday = local.find(part => part.type === 'weekday')?.value;
    const afterHours = weekday === 'Sat' || weekday === 'Sun' || hour < 9 || hour >= 17;
    return { ...next, priority: 'urgent', stage: 'done', outcome: 'alert', reason: afterHours ? 'after-hours-emergency' : 'urgent-review' };
  }
  if (/\b(human|agent|person|humano|persona|operador)\b/.test(t)) {
    return { ...next, stage: 'done', outcome: 'alert', reason: 'human-request' };
  }
  if (/\b(urgent|urgente)\b/.test(t) && !/\b(not urgent|no es urgente|no urgente)\b/.test(t)) {
    return { ...next, priority: 'urgent', stage: 'done', outcome: 'alert', reason: 'urgent-review' };
  }
  switch (b.stage) {
    case 'service':
      if (/\b(dental|dentist|dentista|diente)\b/.test(t)) next.service = 'dental';
      else if (/\b(home|plumbing|electric|hogar|fontaneria|casa)\b/.test(t)) next.service = 'home';
      if (next.service) next.stage = 'zip';
      break;
    case 'zip': {
      const zips = t.match(/\b(?:\d\s*){4}\d\b/g) ?? [];
      if (zips.length > 1 || (zips.length === 1 && /\d/.test(t.replace(zips[0], '')))) return { ...next, stage: 'done', outcome: 'alert', reason: 'ambiguous-zip' };
      const zip = zips[0]?.replace(/\s/g, '');
      if (!zip) break;
      next.zip = zip;
      if (!area.has(zip)) return { ...next, stage: 'done', outcome: 'alert', reason: 'outside-area' };
      next.stage = 'priority';
      break;
    }
    case 'priority':
      if (/\b(routine|rutina|normal|not urgent|no es urgente|no urgente)\b/.test(t)) { next.priority = 'routine'; next.stage = 'slot'; }
      break;
    case 'slot':
      if (/^(morning|manana|la manana)$/.test(t)) next.slot = 'morning';
      if (/^(afternoon|tarde|la tarde)$/.test(t)) next.slot = 'afternoon';
      if (next.slot) next.stage = 'consent';
      break;
    case 'consent':
      if (/^(sms|whatsapp|no)$/.test(t)) {
        next.consent = t === 'no' ? 'none' : t as 'sms' | 'whatsapp';
        if (next.consent !== 'none') {
          const morning = next.slot === 'morning';
          next.summary = { channel: next.consent, text: next.language === 'es'
            ? `Solicitud para la ${morning ? 'mañana' : 'tarde'} recibida. Pendiente de confirmación.`
            : `Your ${morning ? 'morning' : 'afternoon'} request is awaiting confirmation.` };
        }
        next.stage = 'done';
        next.outcome = 'booking';
      }
      break;
  }
  return next;
}

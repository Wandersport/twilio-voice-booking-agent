import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual, createHash, createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import twilio from 'twilio';
import { WebSocket, WebSocketServer } from 'ws';
import { advance, question, type Booking } from './booking.js';
import { Store } from './store.js';
import { parseAppointmentTimestamp, serializeCalendar } from './calendar.js';
import { rewrite } from './provider.js';

export interface Config {
  publicUrl: string;
  authToken: string;
  retryToken: string;
  database: string;
  area: Set<string>;
  triggerToken?: string;
  schedulerToken?: string;
  verifiedRecipients?: Set<string>;
  accountSid?: string;
  from?: string;
  realCalls?: boolean;
  crmUrl?: string;
  crmToken?: string;
}
function authorized(value: string | undefined, secret: string) {
  const digest = (input: string) => createHash('sha256').update(input).digest();
  return timingSafeEqual(digest(value ?? ''), digest('Bearer ' + secret));
}
class BodyTooLarge extends Error {}
async function body(req: IncomingMessage, limit?: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of limit === undefined ? req : req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > (limit ?? 65536)) {
      if (limit !== undefined) req.resume();
      throw new BodyTooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
async function form(req: IncomingMessage) {
  const raw = await body(req);
  const values: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of new URLSearchParams(raw.startsWith('?') ? '%3F' + raw.slice(1) : raw)) {
    const current = values[key];
    values[key] = current === undefined ? value : ([] as string[]).concat(current, value);
  }
  return values;
}
export function createApp(config: Config, rephrase = rewrite) {
  const origin = new URL(config.publicUrl);
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password || !config.authToken || !config.retryToken) throw new Error('Configure an HTTPS public origin and authentication tokens');
  const publicUrl = origin.origin;
  const wsUrl = publicUrl.replace(/^https:/, 'wss:') + '/ws';
  const e164 = /^\+[1-9]\d{6,14}$/;
  const callSid = /^CA[a-fA-F0-9]{32}$/;
  if (config.triggerToken && [config.authToken, config.retryToken].includes(config.triggerToken)) throw new Error('Use a distinct trigger token');
  const schedulerToken = config.schedulerToken;
  if (schedulerToken !== undefined && (
    schedulerToken.length !== 64 || !/^[a-f0-9]{64}$/.test(schedulerToken) ||
    new Set(schedulerToken).size < 8 || /^(.{1,32})\1+$/.test(schedulerToken) ||
    [config.authToken, config.retryToken, config.triggerToken, config.crmToken].includes(schedulerToken)
  )) throw new Error('Configure an independently generated scheduler token as 64 lowercase hex characters');
  const recipients = config.verifiedRecipients ?? new Set<string>();
  if ([...recipients].some(number => !e164.test(number))) throw new Error('Invalid verified recipient configuration');
  const real = Boolean(config.accountSid && config.realCalls);
  if (real && (!/^AC[a-fA-F0-9]{32}$/.test(config.accountSid!) || !e164.test(config.from ?? ''))) throw new Error('Invalid outbound call configuration');
  const client = real ? twilio(config.accountSid, config.authToken, { autoRetry: false, maxRetries: 0, timeout: 10000, logLevel: 'error' }) : undefined;
  const store = new Store(config.database);
  async function send(id: string, b: Booking) {
    if (!config.crmUrl) throw new Error('CRM not configured');
    const response = await fetch(config.crmUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'idempotency-key': id, ...(config.crmToken ? { authorization: 'Bearer ' + config.crmToken } : {}) },
      body: JSON.stringify({ ...b, idempotencyKey: id })
    });
    if (!response.ok) throw new Error('CRM rejected request');
  }
  const valid = (req: IncomingMessage, url: string, params: Record<string, string | string[]>) =>
    typeof req.headers['x-twilio-signature'] === 'string' &&
    twilio.validateRequest(config.authToken, req.headers['x-twilio-signature'], url, params);
  const validWs = (req: IncomingMessage) => {
    const header = req.headers['x-twilio-signature'];
    if (typeof header !== 'string') return false;
    const matches = (url: string) => {
      const expected = twilio.getExpectedTwilioSignature(config.authToken, url, {});
      return timingSafeEqual(
        createHash('sha256').update(header).digest(),
        createHash('sha256').update(expected).digest()
      );
    };
    const alternate = origin.port
      ? `wss://${origin.hostname}/ws`
      : `wss://${origin.hostname}:443/ws`;
    return matches(wsUrl) || matches(alternate);
  };
  const server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown, xml = false) => {
      res.writeHead(status, { 'content-type': xml ? 'text/xml' : 'application/json' });
      res.end(xml ? String(body) : JSON.stringify(body));
    };
    try {
      const path = req.url ?? '';
      if (req.method === 'POST' && /^\/bookings\/[^/?]*\/confirm(?:\?|$)/.test(path)) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (!schedulerToken) return reply(404, { error: 'not found' });
        if (!authorized(req.headers.authorization, schedulerToken)) return reply(401, { error: 'unauthorized' });
        const match = /^\/bookings\/(CA[0-9a-fA-F]{32})\/confirm$/.exec(path);
        if (!match) return reply(404, { error: 'not found' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return reply(415, { error: 'JSON required' });
        let input;
        try { input = JSON.parse(await body(req, 1024)); }
        catch (error) {
          if (error instanceof BodyTooLarge) return reply(413, { error: 'request too large' });
          return reply(400, { error: 'invalid request' });
        }
        if (!input || typeof input !== 'object' || Object.keys(input).length !== 2) return reply(400, { error: 'invalid request' });
        const start = parseAppointmentTimestamp(input.startsAt);
        const end = parseAppointmentTimestamp(input.endsAt);
        if (!start || !end || end <= start) return reply(400, { error: 'invalid appointment times' });
        try {
          const id = match[1];
          const capability = store.confirmBooking(id, start, end, { reissueRevoked: false });
          if (capability) return reply(201, capability);
          const booking = store.get(id);
          if (booking?.stage === 'done' && booking.outcome === 'booking') return reply(409, { error: 'already confirmed' });
          return reply(404, { error: 'not found' });
        } catch { return reply(500, { error: 'confirmation failed' }); }
      }
      if (req.method === 'GET' && /^\/bookings\/[^/?]*\/calendar\.ics(?:\?|$)/.test(path)) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const match = /^\/bookings\/(CA[0-9a-fA-F]{32})\/calendar\.ics$/.exec(path);
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
        const event = match && token ? store.authorizedCalendar(match[1], token) : undefined;
        if (!event) return reply(404, { error: 'not found' });
        res.writeHead(200, {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'attachment; filename="booking.ics"'
        });
        return res.end(serializeCalendar(event));
      }
      if (req.method === 'GET' && path === '/health') return reply(200, { ok: true });
      if (path === '/trigger-demo-call' && req.method === 'POST') {
        if (!config.triggerToken || !authorized(req.headers.authorization, config.triggerToken)) return reply(401, { error: 'unauthorized' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return reply(415, { error: 'JSON required' });
        const input = JSON.parse(await body(req));
        const key = req.headers['idempotency-key'];
        if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 ||
          typeof input.to !== 'string' || !e164.test(input.to) ||
          typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) return reply(400, { error: 'invalid request' });
        if (!recipients.has(input.to)) return reply(403, { error: 'recipient not allowed' });
        const id = createHash('sha256').update(key).digest('hex');
        const recipient = createHmac('sha256', config.triggerToken).update(input.to).digest('hex');
        const reservation = store.reserveDemo(id, recipient);
        if (reservation === 'conflict') return reply(409, { error: 'idempotency conflict' });
        if (reservation === 'limited') return reply(429, { error: 'trigger limit reached' });
        if (reservation !== 'new') return reply(200, { status: reservation === 'reserved' ? 'unknown' : reservation, duplicate: true });
        if (!client) {
          store.finishDemo(id, 'dry-run');
          return reply(200, { status: 'dry-run', duplicate: false });
        }
        try {
          await client.calls.create({ to: input.to, from: config.from!, url: publicUrl + '/incoming-call',
            method: 'POST', statusCallback: publicUrl + '/call-events', statusCallbackMethod: 'POST',
            statusCallbackEvent: ['completed'], timeLimit: 120, timeout: 20 });
          store.finishDemo(id, 'accepted');
          return reply(202, { status: 'accepted', duplicate: false });
        } catch {
          store.finishDemo(id, 'unknown');
          return reply(502, { status: 'unknown', duplicate: false });
        }
      }
      if (path === '/retry' && req.method === 'POST') {
        if (!authorized(req.headers.authorization, config.retryToken)) return reply(401, { error: 'unauthorized' });
        const results = [];
        for (const row of store.queue()) results.push({ id: row.id, delivered: await store.deliver(String(row.id), send) });
        return reply(200, { results });
      }
      if (req.method !== 'POST' || !['/incoming-call', '/call-events'].includes(path)) return reply(404, { error: 'not found' });
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reply(415, { error: 'form required' });
      const params = await form(req);
      if (!valid(req, publicUrl + path, params)) return reply(403, { error: 'invalid signature' });
      // The SDK canonicalizes repeated values for signing. Reject ambiguous fields before recording an event.
      if (Object.values(params).some(value => Array.isArray(value))) return reply(400, { error: 'duplicate form field' });
      if (typeof params.CallSid !== 'string' || !callSid.test(params.CallSid)) return reply(400, { error: 'valid CallSid required' });
      if (path === '/call-events') {
        const key = createHash('sha256').update(
          JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        ).digest('hex');
        return reply(200, { duplicate: !store.event('callback:' + key) });
      }
      const twiml = new twilio.twiml.VoiceResponse();
      const relay = twiml.connect().conversationRelay({ url: wsUrl, language: 'en-US', interruptible: 'speech' });
      relay.language({ code: 'en-US' });
      relay.language({ code: 'es-US' });
      return reply(200, twiml.toString(), true);
    } catch { reply(400, { error: 'request failed' }); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  const active = new Map<string, WebSocket>();
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws' || !validWs(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    let sid: string | undefined;
    let controller = new AbortController();
    const speak = async (b: Booking) => {
      controller.abort();
      controller = new AbortController();
      const signal = controller.signal;
      const token = b.stage === 'done' || b.stage === 'consent' ? question(b) : await rephrase(question(b), signal);
      if (!signal.aborted && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'text', token, last: true, interruptible: true }));
    };
    ws.on('message', raw => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.type === 'setup' && !sid && typeof m.callSid === 'string' && callSid.test(m.callSid)) {
          sid = m.callSid as string;
          active.get(sid)?.close();
          active.set(sid, ws);
          const b = store.get(sid) ?? { callSid: sid, stage: 'service', language: 'en' };
          store.save(b, sid + ':setup');
          if (b.language === 'es') ws.send(JSON.stringify({ type: 'language', ttsLanguage: 'es-US', transcriptionLanguage: 'es-US' }));
          void speak(b);
          return;
        }
        if (!sid || active.get(sid) !== ws) return;
        if (m.type === 'interrupt' || (m.type === 'prompt' && m.last === false)) { controller.abort(); return; }
        if (m.type !== 'prompt' || m.last !== true || typeof m.voicePrompt !== 'string') return;
        const b = store.get(sid)!;
        const next = advance(b, m.voicePrompt, config.area);
        // Relay has no universal prompt event ID. The terminal request key remains stable across reconnects.
        const trigger = next.language !== b.language
          ? sid + ':language:' + randomUUID()
          : sid + ':' + b.stage + ':' + createHash('sha256').update(m.voicePrompt.trim().toLowerCase()).digest('hex');
        store.save(next, trigger);
        const saved = store.get(sid)!;
        if (saved.language !== b.language) {
          const lang = saved.language === 'es' ? 'es-US' : 'en-US';
          ws.send(JSON.stringify({ type: 'language', ttsLanguage: lang, transcriptionLanguage: lang }));
        }
        if (saved.outcome && b.stage !== 'done') void store.deliver(sid + ':request', send);
        void speak(saved);
      } catch { ws.close(1007, 'Invalid message'); }
    });
    ws.on('close', () => { controller.abort(); if (sid && active.get(sid) === ws) active.delete(sid); });
    ws.on('error', () => controller.abort());
  });
  return { server, store, wss };
}
export function createAppFromEnv(env: NodeJS.ProcessEnv) {
  return createApp({
    publicUrl: env.PUBLIC_URL ?? '', authToken: env.TWILIO_AUTH_TOKEN ?? '',
    retryToken: env.RETRY_TOKEN ?? '', database: env.DB_PATH ?? 'booking.sqlite',
    area: new Set((env.SERVICE_ZIPS ?? '10001,10002').split(',').map(s => s.trim())),
    triggerToken: env.TRIGGER_TOKEN,
    schedulerToken: env.SCHEDULER_TOKEN,
    verifiedRecipients: new Set((env.CONSENTING_VERIFIED_RECIPIENTS ?? '').split(',').map(s => s.trim()).filter(Boolean)),
    accountSid: env.TWILIO_ACCOUNT_SID, from: env.TWILIO_FROM_NUMBER,
    realCalls: env.ENABLE_REAL_DEMO_CALLS === 'true',
    crmUrl: env.CRM_URL, crmToken: env.CRM_TOKEN
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createAppFromEnv(process.env);
  app.server.listen(Number(process.env.PORT ?? 3000), process.env.HOST);
}

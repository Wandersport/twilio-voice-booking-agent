import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import twilio from 'twilio';
import { WebSocket, WebSocketServer } from 'ws';
import { advance, question, type Booking } from './booking.js';
import { Store } from './store.js';
import { rewrite } from './provider.js';

export interface Config {
  publicUrl: string;
  authToken: string;
  retryToken: string;
  database: string;
  area: Set<string>;
  crmUrl?: string;
  crmToken?: string;
}
function authorized(value: string | undefined, secret: string) {
  const actual = Buffer.from(value ?? '');
  const expected = Buffer.from('Bearer ' + secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function form(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const values: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of new URLSearchParams(Buffer.concat(chunks).toString())) {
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
  const server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown, xml = false) => {
      res.writeHead(status, { 'content-type': xml ? 'text/xml' : 'application/json' });
      res.end(xml ? String(body) : JSON.stringify(body));
    };
    try {
      const path = req.url ?? '';
      if (req.method === 'GET' && path === '/health') return reply(200, { ok: true });
      if (path === '/retry' && req.method === 'POST') {
        if (!authorized(req.headers.authorization, config.retryToken)) return reply(401, { error: 'unauthorized' });
        const results = [];
        for (const row of store.queue()) results.push({ id: row.id, delivered: await store.deliver(String(row.id), send) });
        return reply(200, { results });
      }
      if (req.method !== 'POST' || !['/incoming-call', '/call-events'].includes(path)) return reply(404, { error: 'not found' });
      if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return reply(415, { error: 'form required' });
      const params = await form(req);
      if (!valid(req, publicUrl + path, params)) return reply(403, { error: 'invalid signature' });
      if (typeof params.CallSid !== 'string' || !params.CallSid) return reply(400, { error: 'CallSid required' });
      if (path === '/call-events') {
        const key = createHash('sha256').update(JSON.stringify(Object.entries(params).sort())).digest('hex');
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
    if (req.url !== '/ws' || !valid(req, wsUrl, {})) {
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
        if (m.type === 'setup' && !sid && typeof m.callSid === 'string' && /^CA[a-fA-F0-9]{32}$/.test(m.callSid)) {
          sid = m.callSid as string;
          active.get(sid)?.close();
          active.set(sid, ws);
          const b = store.get(sid) ?? { callSid: sid, stage: 'service', language: 'en',
            ...(typeof m.from === 'string' && /^\+[1-9]\d{6,14}$/.test(m.from) ? { contact: m.from } : {}) };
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp({
    publicUrl: process.env.PUBLIC_URL ?? '', authToken: process.env.TWILIO_AUTH_TOKEN ?? '',
    retryToken: process.env.RETRY_TOKEN ?? '', database: process.env.DB_PATH ?? 'booking.sqlite',
    area: new Set((process.env.SERVICE_ZIPS ?? '10001,10002').split(',').map(s => s.trim())),
    crmUrl: process.env.CRM_URL, crmToken: process.env.CRM_TOKEN
  });
  app.server.listen(Number(process.env.PORT ?? 3000));
}

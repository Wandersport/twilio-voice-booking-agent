import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const loopback = '127.0.0.1';
const publicUrl = 'https://voice.example.test';
const timeout = 3000;
const bearer = token => ({ authorization: 'Bearer ' + token });

export class PreflightError extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new PreflightError(message);
}

export function checkEnvironment(env) {
  const origin = URL.parse(env.PUBLIC_URL ?? '');
  requireCheck(origin && /^https:\/\/[a-z\d.-]+(?::\d+)?\/?$/i.test(env.PUBLIC_URL) &&
    origin.port !== '0' && !isIP(origin.hostname) &&
    origin.hostname.split('.').length > 1 &&
    origin.hostname.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)),
  'PUBLIC_URL must be an HTTPS origin with a dotted DNS hostname');
  requireCheck(/^[a-f\d]{32}$/i.test(env.TWILIO_AUTH_TOKEN ?? '') && new Set(env.TWILIO_AUTH_TOKEN).size >= 8,
    'TWILIO_AUTH_TOKEN must be the 32 character hexadecimal webhook token');
  const tokens = [env.RETRY_TOKEN, env.SCHEDULER_TOKEN];
  requireCheck(tokens.every(token => /^[a-f\d]{64}$/.test(token ?? '') &&
    new Set(token).size >= 8 && !/^(.{1,32})\1+$/.test(token)),
  'RETRY_TOKEN and SCHEDULER_TOKEN must each be independently generated 64 character lowercase hex tokens');
  requireCheck(tokens[0] !== tokens[1], 'RETRY_TOKEN and SCHEDULER_TOKEN must be distinct');
  for (const flag of ['ENABLE_REAL_DEMO_CALLS', 'LLM_ENABLED']) {
    requireCheck(env[flag] === undefined || env[flag] === 'false', flag + ' must be unset or false');
  }
  for (const name of ['TRIGGER_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_FROM_NUMBER',
    'CONSENTING_VERIFIED_RECIPIENTS', 'CRM_URL', 'CRM_TOKEN', 'LLM_PROVIDER', 'LLM_API_KEY', 'LLM_MODEL']) {
    requireCheck(!env[name], name + ' must be unset or empty for the inbound launch');
  }
  requireCheck(env.HOST === loopback, 'HOST must be 127.0.0.1');
  const port = env.PORT ?? '3000';
  requireCheck(/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535, 'PORT must be an integer from 1 to 65535');
  if (env.SERVICE_ZIPS !== undefined) {
    requireCheck(env.SERVICE_ZIPS.split(',').every(zip => /^\d{5}$/.test(zip.trim())),
      'SERVICE_ZIPS must contain comma separated five digit ZIP codes');
  }
  if (env.DB_PATH !== undefined) {
    requireCheck(env.DB_PATH.trim() && env.DB_PATH !== ':memory:', 'DB_PATH must name a persistent SQLite file');
  }
}

function signature(token, url, fields = {}) {
  const hmac = createHmac('sha1', token).update(url);
  for (const key of Object.keys(fields).sort()) hmac.update(key).update(fields[key]);
  return hmac.digest('base64');
}

function localRequest(agent, port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: loopback, port, path, method, agent, signal: AbortSignal.timeout(timeout),
      headers: body === undefined ? headers : { ...headers, 'content-length': Buffer.byteLength(body) }
    }, async response => {
      try {
        response.setEncoding('utf8');
        let text = '';
        for await (const chunk of response) text += chunk;
        resolve({ status: response.statusCode, headers: response.headers, body: text });
      } catch (error) {
        reject(error);
      }
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, headers: response.headers, body: '' });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function expectStatus(response, status, step) {
  requireCheck(response.status === status, step + ' expected HTTP ' + status + ', received ' + response.status);
}

async function completeIntake(WebSocket, agent, port, relayUrl, authToken, callSid, zip) {
  const socket = new WebSocket('ws://' + loopback + ':' + port + new URL(relayUrl).pathname, {
    agent, handshakeTimeout: timeout, headers: { 'x-twilio-signature': signature(authToken, relayUrl) }
  });
  // Keep the error handler attached during termination, including a failed handshake.
  socket.on('error', () => {});
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(timeout) });
    const steps = [{ type: 'setup', callSid }, ...['home', zip, 'routine', 'morning', 'no'].map(
      voicePrompt => ({ type: 'prompt', voicePrompt, last: true })
    )];
    let spoken;
    for (const step of steps) {
      const reply = once(socket, 'message', { signal: AbortSignal.timeout(timeout) });
      socket.send(JSON.stringify(step));
      const [raw] = await reply;
      spoken = JSON.parse(raw.toString());
      requireCheck(spoken.type === 'text' && spoken.last === true, 'ConversationRelay must return a final text prompt');
    }
    requireCheck(spoken.token.includes('request has been recorded'), 'ConversationRelay must record the booking request');
  } finally {
    socket.terminate();
  }
}

async function smoke(createApp, WebSocket) {
  const zip = '10001';
  const authToken = randomBytes(16).toString('hex');
  const schedulerToken = randomBytes(32).toString('hex');
  const callSid = 'CA' + randomBytes(16).toString('hex');
  const app = createApp({
    publicUrl, authToken, schedulerToken, retryToken: randomBytes(32).toString('hex'),
    database: ':memory:', area: new Set([zip]), realCalls: false
  }, async prompt => prompt);
  const agent = new Agent();
  try {
    const ready = once(app.server, 'listening');
    app.server.listen(0, loopback);
    await ready;
    const { port } = app.server.address();
    const send = (path, options) => localRequest(agent, port, path, options);
    const webhook = (path, fields, signedFields = fields, signedPath = path) => send(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': signature(authToken, publicUrl + signedPath, signedFields)
      },
      body: new URLSearchParams(fields).toString()
    });

    expectStatus(await send('/health'), 200, 'Health check');
    expectStatus(await send('/trigger-demo-call', { method: 'POST' }), 401, 'Disabled outbound trigger');
    const incoming = '/incoming-call';
    const callback = '/call-events';
    const call = { CallSid: callSid };
    expectStatus(await webhook(incoming, call, { CallSid: 'CA' + randomBytes(16).toString('hex') }), 403, 'Tampered incoming webhook');
    const twiml = await webhook(incoming, call);
    expectStatus(twiml, 200, 'Signed incoming webhook');
    requireCheck(twiml.headers['content-type'] === 'text/xml', 'TwiML must be served as XML');
    // Match the complete app document and extract the single advertised relay URL.
    const xml = /^<\?xml version="1\.0" encoding="UTF-8"\?><Response><Connect><ConversationRelay url="([^"<>&]+)" language="en-US" interruptible="speech"><Language code="en-US"\/><Language code="es-US"\/><\/ConversationRelay><\/Connect><\/Response>$/;
    const relayUrl = xml.exec(twiml.body)?.[1];
    requireCheck(relayUrl === 'wss://voice.example.test/ws', 'TwiML must return the expected ConversationRelay XML and WSS URL');

    const event = { CallStatus: 'completed', CallSid: callSid };
    expectStatus(await webhook(callback, event, event, incoming), 403, 'Callback signed for the wrong route');
    const receipt = await webhook(callback, event);
    expectStatus(receipt, 200, 'Signed status callback');
    requireCheck(JSON.parse(receipt.body).duplicate === false, 'Signed callback must record a fresh receipt');
    const duplicate = await webhook(callback, event);
    expectStatus(duplicate, 200, 'Repeated signed status callback');
    requireCheck(JSON.parse(duplicate.body).duplicate === true, 'Repeated callback must report a duplicate');

    const rejectedUpgrade = await send('/ws', { headers: {
      connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'),
      'x-twilio-signature': signature(authToken, publicUrl + '/ws')
    } });
    expectStatus(rejectedUpgrade, 403, 'WebSocket upgrade signed for HTTPS');
    await completeIntake(WebSocket, agent, port, relayUrl, authToken, callSid, zip);
    const booking = '/bookings/' + callSid;
    const confirmation = {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ startsAt: '2027-01-12T10:00:00+01:00', endsAt: '2027-01-12T10:30:00+01:00' })
    };
    expectStatus(await send(booking + '/confirm', confirmation), 401, 'Confirmation without scheduler token');
    confirmation.headers = { ...confirmation.headers, ...bearer(schedulerToken) };
    const confirmed = await send(booking + '/confirm', confirmation);
    expectStatus(confirmed, 201, 'Authorized booking confirmation');
    const { path, token } = JSON.parse(confirmed.body);
    requireCheck(path === booking + '/calendar.ics' && /^[a-z\d_-]{43}$/i.test(token),
      'Confirmation must issue a booking specific calendar capability');
    expectStatus(await send(path), 404, 'Calendar without capability');
    expectStatus(await send(path, { headers: bearer(randomBytes(32).toString('base64url')) }), 404, 'Calendar with the wrong capability');
    const calendar = await send(path, { headers: bearer(token) });
    expectStatus(calendar, 200, 'Authorized calendar download');
    requireCheck(calendar.headers['content-type'] === 'text/calendar; charset=utf-8' &&
      calendar.headers['content-disposition'] === 'attachment; filename="booking.ics"' &&
      calendar.headers['cache-control'] === 'private, no-store' &&
      calendar.headers['referrer-policy'] === 'no-referrer', 'Calendar download must have private attachment headers');
    const lines = calendar.body.split('\r\n');
    requireCheck(lines[0] === 'BEGIN:VCALENDAR' && lines.at(-2) === 'END:VCALENDAR' &&
      lines.filter(line => line === 'BEGIN:VEVENT').length === 1 &&
      lines.includes('END:VEVENT') && lines.includes('STATUS:CONFIRMED') &&
      lines.includes('DTSTART:20270112T090000Z') && lines.includes('DTEND:20270112T093000Z') &&
      ![token, schedulerToken, authToken, callSid].some(value => calendar.body.includes(value)),
    'ICS must contain the confirmed appointment without exposing credentials or the call SID');
  } finally {
    agent.destroy();
    for (const socket of app.wss.clients) socket.terminate();
    app.wss.close();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  }
}

async function main(args) {
  requireCheck(args.length === 1 && ['--dry', '--check-env'].includes(args[0]),
    'Usage: node scripts/preflight-twilio.mjs --dry | --check-env');
  if (args[0] === '--check-env') {
    checkEnvironment(process.env);
    console.log('Environment preflight passed. Configuration format checked offline.');
    return;
  }
  const [{ createApp }, { default: WebSocket }] = await Promise.all([import('../dist/src/server.js'), import('ws')]);
  await smoke(createApp, WebSocket);
  console.log('Dry preflight passed. Loopback webhooks, TwiML, WSS signing and protected ICS download verified.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const hint = error?.code === 'ERR_MODULE_NOT_FOUND' ? 'Install dependencies and run npm run build first.'
      : 'Loopback smoke failed (' + (error?.name === 'AbortError' ? 'timeout' : 'unexpected error') + ').';
    console.error('Twilio preflight failed. ' + (error instanceof PreflightError ? error.message : hint));
    process.exitCode = 1;
  }
}

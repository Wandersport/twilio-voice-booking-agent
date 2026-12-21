import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createApp } from '../src/server.js';
import { advance, type Booking } from '../src/booking.js';
import { Store } from '../src/store.js';

test('signed HTTP and websocket, bilingual booking, interruption, durable retry', { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-test-'));
  let fail = true;
  const keys: string[] = [];
  const crm = createServer((req,res) => { keys.push(String(req.headers['idempotency-key'])); req.resume(); res.writeHead(fail ? 503 : 200).end(); });
  crm.listen(0, '127.0.0.1'); await once(crm,'listening');
  const origin = 'https://voice.example.test';
  const token = 'synthetic-token';
  const callSid = 'CA' + 'a'.repeat(32);
  const config = { publicUrl: origin, authToken: token, retryToken: 'retry-test', database: join(dir,'test.sqlite'), area: new Set(['10001']), crmUrl: 'http://127.0.0.1:' + (crm.address() as AddressInfo).port };
  let hold = false;
  let aborted = false;
  const app = createApp(config, async (prompt, signal) => {
    if (hold) await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    return prompt;
  });
  app.server.listen(0,'127.0.0.1'); await once(app.server,'listening');
  const base = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
  const post = (path: string, signed = true) => fetch(base + path, { method: 'POST', headers: { 'content-type':'application/x-www-form-urlencoded', 'x-twilio-signature': signed ? twilio.getExpectedTwilioSignature(token,origin+path,{CallSid:callSid}) : 'bad' }, body: new URLSearchParams({CallSid:callSid}) });
  let ws: WebSocket | undefined;
  try {
    assert.equal((await fetch(base+'/health')).status,200);
    assert.equal((await post('/incoming-call',false)).status,403);
    const xml = await (await post('/incoming-call')).text();
    assert.match(xml,/ConversationRelay/); assert.match(xml,/wss:\/\/voice.example.test\/ws/);
    assert.equal((await post('/call-events',false)).status,403);
    const receipts = await Promise.all(Array.from({length:10}, async () => (await post('/call-events')).json()));
    assert.equal(receipts.filter(receipt => !receipt.duplicate).length,1);
    const rejected = new WebSocket(base.replace('http','ws')+'/ws');
    assert.match(String((await once(rejected,'error'))[0]),/403/);
    ws = new WebSocket(base.replace('http','ws')+'/ws',{headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,'wss://voice.example.test/ws',{})}});
    await once(ws,'open');
    const exchange = async (m: object, count=1) => {
      const result: any[] = [];
      const socket = ws!;
      const done = new Promise<void>(resolve => {
        const listener = (raw: Buffer) => { result.push(JSON.parse(raw.toString())); if(result.length===count){socket.off('message',listener);resolve();} };
        socket.on('message',listener);
      });
      socket.send(JSON.stringify(m)); await done; return result;
    };
    const prompt = (voicePrompt:string,count=1) => exchange({type:'prompt',voicePrompt,last:true},count);
    assert.match((await exchange({type:'setup',callSid}))[0].token,/Home/);
    const switched = await prompt('Spanish',2);
    assert.equal(switched[0].ttsLanguage,'es-US'); assert.match(switched[1].token,/hogar/);
    hold=true;
    ws.send(JSON.stringify({type:'prompt',last:true,voicePrompt:'dental'}));
    await new Promise(resolve=>setTimeout(resolve,30));
    ws.send(JSON.stringify({type:'interrupt'}));
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(aborted,true); hold=false;
    assert.equal(app.store.get(callSid)?.stage,'zip');
    await prompt('10001');
    hold=true;
    ws.send(JSON.stringify({type:'prompt',last:true,voicePrompt:'rutina'}));
    await new Promise(resolve=>setTimeout(resolve,30));
    aborted=false;
    ws.send(JSON.stringify({type:'prompt',last:false,voicePrompt:'mañ'}));
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(aborted,true); hold=false;
    assert.equal(app.store.get(callSid)?.stage,'slot');
    assert.equal(app.store.get(callSid)?.slot,undefined);
    assert.equal((await prompt('English',2))[0].ttsLanguage,'en-US');
    assert.equal((await prompt('Spanish',2))[0].ttsLanguage,'es-US');
    await prompt('mañana'); await prompt('WhatsApp');
    assert.equal(app.store.get(callSid)?.consent,'whatsapp');
    await prompt('WhatsApp');
    for(let i=0;i<100 && app.store.queue()[0]?.status!=='failed';i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(app.store.queue()[0].status,'failed');
    assert.equal(keys.length,1);
    assert.equal((await fetch(base+'/retry',{method:'POST'})).status,401);
    fail=false;
    const retry=await fetch(base+'/retry',{method:'POST',headers:{authorization:'Bearer retry-test'}});
    assert.equal((await retry.json()).results[0].delivered,true);
    assert.deepEqual(keys,[callSid+':request',callSid+':request']);
    assert.equal(app.store.queue().length,0);
  } finally {
    ws?.terminate(); app.wss.close(); await new Promise<void>(r=>app.server.close(()=>r())); await new Promise<void>(r=>crm.close(()=>r())); app.store.close();
    const restarted = new Store(config.database);
    assert.equal(restarted.get(callSid)?.stage,'done'); assert.equal(restarted.queue().length,0);
    restarted.close(); rmSync(dir,{recursive:true,force:true});
  }
});
test('English routine booking and escalation branches', () => {
  const initial: Booking={callSid:'synthetic',stage:'service',language:'en'};
  const area=new Set(['10001']);
  const run=(inputs:string[])=>inputs.reduce((b,t)=>advance(b,t,area),initial);
  assert.equal(run(['home','10001','routine','afternoon','no']).consent,'none');
  assert.equal(run(['home','99999']).reason,'outside-area');
  assert.equal(run(['dental','10001','urgent']).reason,'urgent-review');
  assert.equal(run(['human']).outcome,'alert');
  assert.equal(run(['Spanish','dentista','10001','rutina','tarde','sms']).outcome,'booking');
  const es = run(['Hola, necesito una cita dental.', '1 0 0 0 1','No es urgente.','tarde','WhatsApp.']);
  assert.equal(es.language, 'es');
  assert.equal(es.summary?.channel, 'whatsapp');
  assert.match(es.summary!.text, /tarde/);
  assert.equal(run(['home','10001','routine','morning','no']).summary, undefined);
  assert.equal(run(['home','10001','routine','morning','no SMS']).outcome, undefined);
  assert.equal(run(['Necesito una cita urgente']).reason,'urgent-review');
});

test('persistent trigger dedupe and exclusive downstream retry claim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-store-test-'));
  const path = join(dir, 'queue.sqlite');
  let store = new Store(path);
  const booking: Booking = { callSid: 'synthetic', stage: 'done', language: 'en', outcome: 'booking' };
  const id = 'synthetic:request';
  try {
    assert.equal(store.save(booking, 'trigger-1'), true);
    assert.equal(store.save({ ...booking, outcome: 'alert' }, 'trigger-1'), false);
    assert.equal(store.get(booking.callSid)?.outcome, 'booking');
    assert.equal(await store.deliver(id, async () => { throw new Error('offline'); }), false);
    store.close();
    store = new Store(path);
    assert.equal(store.queue()[0].status, 'failed');
    assert.equal(store.event('callback-1'), true);
    assert.equal(store.event('callback-1'), false);
    let release!: () => void;
    let calls = 0;
    const delivery = store.deliver(id, async key => {
      assert.equal(key, id);
      calls++;
      await new Promise<void>(resolve => { release = resolve; });
    });
    assert.deepEqual(await Promise.all(Array.from({length:9}, () => store.deliver(id, async () => { calls++; }))), Array(9).fill(false));
    release();
    assert.equal(await delivery, true);
    assert.equal(calls, 1);
    assert.equal(await store.deliver(id, async () => { calls++; }), false);
    assert.equal(store.queue().length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

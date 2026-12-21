import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import twilio from 'twilio';
import { advance, question, type Booking } from '../src/booking.js';
import { createApp, type Config } from '../src/server.js';
import { Store } from '../src/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const area = new Set(['10001']);
const initial: Booking = {callSid:'synthetic', stage:'service', language:'en'};
const run = (...inputs: string[]) => inputs.reduce((b,t) => advance(b,t,area),initial);
test('explicit Spanish switch preserves ZIP stage', () => {
  const b = run('home','Spanish');
  assert.equal(b.stage,'zip'); assert.equal(b.language,'es'); assert.match(question(b),/postal/);
});
test('explicit English switch preserves selected service and ZIP', () => {
  const b = run('Spanish','hogar','10001','English');
  assert.equal(b.language,'en'); assert.equal(b.zip,'10001'); assert.equal(b.stage,'priority');
});
test('Spanish implicit switch on routine answer', () => assert.equal(run('home','10001','rutina').language,'es'));
test('English implicit switch on afternoon answer', () => assert.equal(run('Spanish','hogar','10001','rutina','afternoon').language,'en'));
test('ambiguous ZIP escalates without selecting a ZIP', () => {
  const b = run('home','10001 or 10002');
  assert.equal(b.reason,'ambiguous-zip'); assert.equal(b.zip,undefined);
});
test('ZIP with additional digits escalates', () => assert.equal(run('home','10001 or 2').reason,'ambiguous-zip'));
test('spaced ZIP digits remain supported', () => assert.equal(run('home','1 0 0 0 1').zip,'10001'));
test('after-hours emergency escalates immediately in Spanish', () => {
  const b=advance(initial,'emergencia',area,new Date('2026-12-22T03:00:00Z'));
  assert.equal(b.reason,'after-hours-emergency'); assert.equal(b.outcome,'alert'); assert.match(question(b),/emergencia/);
});
test('business-hours emergency also escalates', () => {
  assert.equal(advance(initial,'emergency',area,new Date('2026-12-22T15:00:00Z')).reason,'urgent-review');
});
test('weekend emergency routes after hours', () => {
  assert.equal(advance(initial,'emergency',area,new Date('2026-12-20T15:00:00Z')).reason,'after-hours-emergency');
});
const config: Config = { publicUrl:'https://voice.example.test', authToken:'synthetic-auth',
  retryToken:'synthetic-retry', triggerToken:'synthetic-trigger', area, database:':memory:',
  verifiedRecipients:new Set(['+12025550123','+12025550124']) };
const to = '+12025550123';
async function withApp(fn: (base:string) => Promise<void>, overrides: Partial<Config> = {}) {
  const app=createApp({...config,...overrides});
  app.server.listen(0,'127.0.0.1'); await once(app.server,'listening');
  try { await fn('http://127.0.0.1:'+(app.server.address() as AddressInfo).port); }
  finally { app.wss.close(); await new Promise<void>(r=>app.server.close(()=>r())); app.store.close(); }
}
function trigger(base:string, data:unknown={to}, key='synthetic-key-0001', token=config.triggerToken) {
  return fetch(base+'/trigger-demo-call',{method:'POST',headers:{authorization:'Bearer '+token,
    'content-type':'application/json','idempotency-key':key},body:JSON.stringify(data)});
}
test('distinct bearer token required at configuration', () => assert.throws(()=>createApp({...config,triggerToken:config.retryToken}),/distinct/));
test('trigger rejects wrong and retry credentials', async () => withApp(async base => {
  assert.equal((await trigger(base,{to},undefined,'wrong')).status,401);
  assert.equal((await trigger(base,{to},undefined,config.retryToken)).status,401);
}));
test('trigger disabled without token', async () => withApp(async base => {
  assert.equal((await trigger(base)).status,401);
},{triggerToken:undefined}));
test('trigger fails closed without verified recipients', async () => withApp(async base => {
  assert.equal((await trigger(base)).status,403);
},{verifiedRecipients:undefined}));
test('trigger rejects invalid recipients and overrides', async () => withApp(async base => {
  for(const payload of [{to:'2025550123'},{to,from:to},{to,url:'https://example.test'},{to,timeLimit:999}]) {
    assert.equal((await trigger(base,payload)).status,400);
  }
  assert.equal((await trigger(base,{to:'+12025550199'})).status,403);
  assert.equal((await trigger(base,{to},'short')).status,400);
}));
test('dry run even with opt-in when SID missing', async () => withApp(async base => {
  assert.deepEqual(await (await trigger(base)).json(),{status:'dry-run',duplicate:false});
},{realCalls:true}));
test('SID alone does not enable calls', async () => withApp(async base => {
  assert.deepEqual(await (await trigger(base)).json(),{status:'dry-run',duplicate:false});
},{accountSid:'AC'+'a'.repeat(32),realCalls:false}));
test('ten concurrent trigger deliveries reserve exactly once', async () => withApp(async base => {
  const results=await Promise.all(Array.from({length:10},async()=> (await trigger(base)).json()));
  assert.equal(results.filter(r=>!r.duplicate).length,1);
  assert.ok(results.every(r=>r.status==='dry-run'));
  assert.equal((await trigger(base,{to:'+12025550124'})).status,409);
}));
test('global rate limit counts unique authorized triggers only', async () => withApp(async base => {
  for(let i=0;i<3;i++) assert.equal((await trigger(base,{to},'synthetic-key-000'+i)).status,200);
  assert.equal((await trigger(base,{to},'synthetic-key-0003')).status,429);
  assert.equal((await trigger(base,{to},'synthetic-key-0001')).status,200);
}));
test('durable rate and unresolved reservation survive restart', () => {
  const dir=mkdtempSync(join(tmpdir(),'voice-rate-')); const path=join(dir,'test.sqlite');
  let store=new Store(path);
  try {
    for(let i=0;i<3;i++) assert.equal(store.reserveDemo(String(i),'hash',10000),'new');
    store.close(); store=new Store(path);
    assert.equal(store.reserveDemo('0','hash',10001),'reserved');
    assert.equal(store.reserveDemo('3','hash',10001),'limited');
    assert.equal(store.reserveDemo('3','hash',3610001),'new');
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
test('signed webhook rejects tampered form fields', async () => withApp(async base => {
  const sig=twilio.getExpectedTwilioSignature(config.authToken,config.publicUrl+'/call-events',{CallSid:'CA'+'a'.repeat(32)});
  const response=await fetch(base+'/call-events',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','x-twilio-signature':sig},body:new URLSearchParams({CallSid:'CA'+'b'.repeat(32)})});
  assert.equal(response.status,403);
}));

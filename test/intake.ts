import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const workflow = JSON.parse(readFileSync('n8n-voice-booking-workflow.json', 'utf8'));
const validation = workflow.nodes.find((node: {name: string}) => node.name === 'Validate request');
const validate = new Script(`(function(){${validation.parameters.jsCode}\n})()`);
const callSid = 'CA' + 'a'.repeat(32);
const idempotencyKey = callSid + ':request';
const request = { callSid, idempotencyKey, stage: 'done', outcome: 'booking', language: 'es',
  priority: 'routine', service: 'dental', zip: '10001', slot: 'morning', consent: 'none' };
function intake(body: unknown, key = idempotencyKey) {
  return validate.runInNewContext({ $json: { body, headers: { 'idempotency-key': key } } }).json;
}

test('intake rejects mismatched keys, partial bookings and ambiguous consent', () => {
  assert.throws(() => intake(request, 'another-request'), /Invalid voice request/);
  for (const body of [null, {}, ...['callSid', 'service', 'priority', 'zip', 'slot', 'consent'].map(field => ({...request, [field]: undefined})),
    {...request, consent: 'maybe'}, {...request, stage: 'slot'}, {...request, priority: 'urgent'}]) {
    assert.throws(() => intake(body), /Invalid voice request/);
  }
});

test('queue omits private fields and accepts escalation before service selection', () => {
  const row = intake({...request, contact: 'private', summary: {text: 'private'}, transcript: 'private'});
  assert.equal(row.requestKey, idempotencyKey);
  assert.equal(row.details.consent, 'none');
  assert.doesNotMatch(JSON.stringify(row), /private/);
  const alert = intake({callSid, idempotencyKey, stage: 'done', language: 'en', outcome: 'alert', reason: 'human-request'});
  assert.equal(alert.details.reason, 'human-request');
  assert.equal(alert.outcome, 'alert');
});

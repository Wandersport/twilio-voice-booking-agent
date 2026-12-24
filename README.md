# Twilio Voice Booking Agent

A TypeScript ConversationRelay backend for English and Spanish home service and dental appointment intake. It records appointment preferences, routes requests to human review, and delivers a durable request to a CRM or n8n. The [separate browser simulator](https://wandersport.github.io/ws100-tools/voice-agent-demo/) illustrates the conversation.

![Booking simulator](cover-1600x900.png)

[Watch the 90 second browser walkthrough](demo-90s.mp4). This is a local simulation, not a live telephone call. The browser uses a separate in-memory example with ZIP codes 63101 to 63105. The server uses the configured service area and records a slot preference, not a reserved calendar slot. An explicit SMS or WhatsApp opt-in adds a summary payload for the downstream operator. This server does not send messages.
## Architecture

```mermaid
flowchart LR
  Caller --> Twilio
  Twilio -->|Signed HTTP| HTTP["/incoming-call and /call-events"]
  Twilio <-->|Signed upgrade and speech events| WS["/ws"]
  WS --> State["Deterministic booking"]
  State --> DB["SQLite state, triggers and outbox"]
  DB --> Delivery["CRM delivery"]
  Delivery --> N8N["n8n webhook"]
  Delivery -->|Failure| DB
  Operator -->|Bearer token| Retry["/retry"]
  Retry --> Delivery
  N8N --> Log["Booking or human review table"]
```

## Local setup

Install Node 22.13+ or 24, then run `npm ci`, `npm test` and `npm run build`. The tests use loopback HTTP, synthetic signatures and a temporary SQLite database.

For a real deployment, inject the following environment variables through your hosting environment.

| Variable | Purpose |
| --- | --- |
| PUBLIC_URL | Public HTTPS origin, for example https://voice.example.test |
| TWILIO_AUTH_TOKEN | Twilio webhook signing token |
| RETRY_TOKEN | Separate operator bearer token |
| TRIGGER_TOKEN | Independent demo trigger bearer token, disabled when unset |
| SCHEDULER_TOKEN | Independent scheduler bearer token, confirmation disabled when unset |
| CONSENTING_VERIFIED_RECIPIENTS | Comma separated E.164 numbers explicitly consenting to calls and verified in Twilio, empty by default |
| TWILIO_ACCOUNT_SID | Optional account SID for outbound calls |
| TWILIO_FROM_NUMBER | Authorized Twilio E.164 caller ID |
| ENABLE_REAL_DEMO_CALLS | Explicit true to enable real outbound calls with a configured SID, defaults to dry run |
| DB_PATH | Persistent SQLite file path, defaults to booking.sqlite |
| PORT | HTTP listening port, defaults to 3000 |
| SERVICE_ZIPS | Comma separated five digit ZIP codes, defaults to 10001,10002 |
| CRM_URL | Optional HTTPS downstream webhook |
| CRM_TOKEN | Optional downstream bearer token |
| LLM_ENABLED | Optional explicit true to enable prompt rewriting |
| LLM_PROVIDER | openai, anthropic or gemini |
| LLM_API_KEY | Optional provider key |
| LLM_MODEL | Provider model identifier |

Run `npm start` behind a TLS terminating reverse proxy that preserves WebSocket upgrades and request paths. Use a single application process with a persistent writable database volume. The configured public origin is used for signature checks instead of proxy supplied host headers.

Configure the Twilio Voice webhook as POST to /incoming-call and call status callback as POST to /call-events. The returned TwiML establishes a secure ConversationRelay connection at /ws. Enable ConversationRelay in your own Twilio environment before testing. The application validates signatures using the official Twilio SDK. HTTP signatures use the configured HTTPS origin and exact webhook path, while WebSocket upgrades use its WSS URL. Signed forms require a CallSid consisting of CA followed by 32 hexadecimal characters and reject repeated field names with HTTP 400. This avoids ambiguity because the SDK deduplicates repeated values when calculating signatures. Webhooks and the outbound trigger accept their respective form and JSON media types with optional parameters. Both declared languages have provider defaults. See the [ConversationRelay TwiML reference](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) and [Webhook security guide](https://www.twilio.com/docs/usage/security).

## Confirmed booking calendar API

The voice intake records a preferred time of day. After reserving an actual
appointment for a completed booking request, a trusted scheduler can call
`POST /bookings/:id/confirm` over HTTPS. Use the `callSid` from the request as
`:id`. CRM delivery alone does not confirm an appointment.

Generate a dedicated `SCHEDULER_TOKEN` with `openssl rand -hex 32` and configure
it privately on the server and scheduler. The server requires 64 lowercase hex
characters, rejects obvious repetition and reuse of another configured API
token, and fails startup for an invalid configured value. Leave the variable
unset to disable confirmation.

Send `Authorization: Bearer <scheduler token>` and a JSON object of at most
1,024 bytes with exactly `startsAt` and `endsAt`. Use RFC 3339 timestamps with
seconds and an explicit offset (`Z` or `±HH:MM`). The calendar uses whole
seconds. Zero fractions of one to nine digits are accepted. Invalid dates,
leap seconds, nonzero fractions and the unknown offset `-00:00` are rejected.
The end must be later than the start when compared in UTC.

This example shows a 30-minute Madrid appointment. Provide `PUBLIC_URL`,
`CALL_SID` and `SCHEDULER_TOKEN` through the scheduler's private environment.

```sh
curl -sS -X POST "$PUBLIC_URL/bookings/$CALL_SID/confirm" \
  -H "Authorization: Bearer $SCHEDULER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"startsAt":"2026-03-29T09:00:00+02:00","endsAt":"2026-03-29T09:30:00+02:00"}'
```

The first successful confirmation returns `201 Created` with `{ path, token }`
in a `Cache-Control: private, no-store` response. Store writes the calendar and
a hash of the capability atomically. Save the returned capability privately.
Later HTTP confirmations return `409 Conflict`, including concurrent attempts
after the first write and attempts after revocation. A retry cannot recover a
capability from a lost response. Incomplete calls, escalations, unknown bookings
and disabled confirmation return `404`. Invalid scheduler authentication returns
`401`, invalid JSON or times return `400`, unsupported media types return `415`,
and oversized JSON returns `413`.

Fetch the returned `path` over HTTPS with `Authorization: Bearer <token>`, using
the returned booking capability. The client can save the response as `booking.ics`.
Send credentials only in authorization headers. Keep them out of URLs, logs,
transcripts, CRM payloads and shared analytics. Redact authorization headers and
confirmation response bodies in proxy and client logs. Each calendar uses a
separate 256-bit capability. Missing, invalid, cross-booking and revoked
capabilities receive the same HTTP 404 response as an unavailable calendar.

A successful response is a private, non-cacheable `text/calendar; charset=utf-8`
attachment. Its single confirmed event contains an opaque UID, a generic title and
the booked start and end as UTC instants. Calendar apps display those instants in
the viewer's time zone. The response omits call identifiers, contact information,
service details and consent fields.

Trusted in-process integrations can use `app.store.revokeCalendar(callSid)` to
disable downloads for a canceled booking or before reissuing a capability. After
revocation, `app.store.confirmBooking(callSid, startsAt, endsAt)` takes two `Date`
values, preserves the event UID, increments its sequence and issues a new
capability. Downloaded copies are static and stay in the recipient's calendar
until the recipient updates or removes them.

The independent browser simulator offers 30-minute appointments in Europe/Madrid.
Complete an English or Spanish call and select **Download calendar (.ics)** once
the simulated CRM accepts the booking. If delivery is queued, restore the CRM and
retry while that call is still current. The simulator creates the file locally.

## Deployment and five minute preconfigured trial path

The trial lasts 30 days and is limited to verified recipients. Twilio documents 75 trial voice minutes, which does not establish that ConversationRelay is free. The account owner must accept any required AI terms and check Voice, ConversationRelay, provider and persistent hosting costs before enabling services. Stop if fees apply without separate authorization. See the [Twilio trial guide](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) and [ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding).

From the repository root, install dependencies and prepare a local environment:

```sh
npm ci
npm test
cp .env.example .env
```

Set PUBLIC_URL, TWILIO_AUTH_TOKEN, RETRY_TOKEN and TRIGGER_TOKEN in the private environment file using the appropriate configured values. Generate independent operator and trigger tokens with `openssl rand -hex 32`. On Node 22.13+ or 24, start locally with:

```sh
npm run build
node --env-file=.env dist/src/server.js
curl -fsS http://localhost:3000/health
```

For hosting, use the included Dockerfile, Render blueprint or Fly configuration. Both managed hosting options can incur fees, including persistent storage. Check pricing first and stop at fees until authorized. Do not horizontally scale the service.

- Render. Create a Blueprint from this repository's render.yaml, set the requested environment values, confirm one instance with a persistent disk at /data, and set PUBLIC_URL to its assigned HTTPS origin.
- Fly. With an already configured Fly CLI and existing authorized app, replace the placeholder app name in fly.toml. After confirming costs and authorization, create one volume in the configured region using `fly volumes create booking_data --size 1 --region iad`. Configure private environment values using the Fly secrets interface. Deploy with `fly deploy --ha=false`, verify exactly one machine with `fly status`, and ensure PUBLIC_URL matches the assigned HTTPS origin. Keep the machine running during review.
- Local Docker. After checking that the required image and dependencies are available, build with `docker build -t voice-booking .` and run with `docker run --rm --env-file .env -e DB_PATH=/data/booking.sqlite -v voice-booking-data:/data -p 3000:3000 voice-booking`. Provide TLS termination and WebSocket forwarding for external access.

Once an authorized trial account, number, recipient verification, AI terms acceptance, deployed HTTPS/WSS origin and CRM are already configured, allow approximately five minutes for this smoke test:

1. Check `GET /health` on the deployed HTTPS origin. In the Twilio number's Voice configuration, set incoming POST webhook to `PUBLIC_URL/incoming-call` and status callback to `PUBLIC_URL/call-events`. Confirm ConversationRelay onboarding is complete.
2. Keep ENABLE_REAL_DEMO_CALLS=false and configure only explicitly consenting, verified E.164 recipients in CONSENTING_VERIFIED_RECIPIENTS. Run the authenticated trigger example below and expect dry-run.
3. Only after owner authorization and cost confirmation, set TWILIO_ACCOUNT_SID and TWILIO_FROM_NUMBER, set ENABLE_REAL_DEMO_CALLS=true and restart. Use a fresh idempotency key for one approved call to the verified recipient. Expect accepted. Review the Twilio call record if the response is unknown.
4. Complete the bilingual intake using the verified phone. Switch languages mid-call, interrupt a prompt, then confirm the record in the downstream queue. Disable real outbound calls after the smoke test.

The five minute estimate excludes account registration, verification, provisioning, terms acceptance and deployment. The local automated suite makes no real calls.

## Outbound demo trigger

POST /trigger-demo-call accepts only JSON containing an E.164 `to` field and requires Authorization Bearer TRIGGER_TOKEN plus a unique Idempotency-Key of 16 to 128 ASCII letters, digits, underscores or hyphens. The server comes up with real calls disabled unless the SID and explicit opt-in are present. An empty recipient allowlist rejects every trigger, including dry runs. The operator must independently verify the number in Twilio and obtain explicit consent before adding it.

Example for an already configured recipient, with the environment loaded privately:

```sh
curl -sS -X POST "$PUBLIC_URL/trigger-demo-call" \
  -H "Authorization: Bearer $TRIGGER_TOKEN" \
  -H "Idempotency-Key: demo-$(openssl rand -hex 16)" \
  -H "Content-Type: application/json" \
  -d '{"to":"+12025550123"}'
```

Replace the example number with your consenting verified recipient. A server-wide rolling limit allows three unique reservations per hour, including dry runs. The persistent ledger caps lifetime reservations at 10,000 and fails closed at capacity. Reuse the same key to check the same operation. A repeated key for a different recipient returns 409. A reservation is written before the SDK call, so a crash or uncertain provider outcome returns unknown on repeat and never automatically places another call. Reconcile unknown outcomes in Twilio before considering any new authorized request. Retain the ledger and stable trigger token for the life of the demonstration.

Real calls use the configured caller ID and signed incoming/status routes, with a 120 second call limit and 20 second ringing timeout. The SDK does not retry or follow redirects. Responses omit recipient, account credentials and provider error details. The ledger contains hashed keys, keyed recipient digests, timestamps and status.

## Conversation

Say Spanish or español to change languages, and English or inglés to switch back. Answer with a service, ZIP, routine or urgent priority, morning or afternoon, then SMS, WhatsApp or no for contact consent. Spanish equivalents include hogar, dental, rutina, urgente, mañana and tarde. Urgent requests, unsupported ZIPs and requests for a human create human review records. Ambiguous ZIP answers escalate without choosing a ZIP. Emergency requests outside Monday to Friday, 09:00 to 17:00 America/New_York, are flagged for after-hours human review. The application does not collect new caller phone numbers or full transcripts.

Only final speech prompts advance the state. Partial speech and interrupt messages cancel an outstanding response generation, and Twilio handles interruption of its interruptible speech playback. Reconnecting with the same call SID restores persisted state. Optional provider rewriting receives fixed generic questions only and runs with a short deadline. Booking state and consent are determined locally.

## Delivery and retry

SQLite persists a request and its outbox record in the same transaction. Each call creates at most one terminal request with the stable key `CALL_SID:request`. The downstream receives this key in both the Idempotency-Key header and JSON. Failed or pending records are retried by an authenticated POST to /retry with Authorization containing Bearer followed by the operator token. The result lists IDs and delivery outcomes. Configure CRM_URL before retrying. Failed records are the dead letter queue, and interrupted sending records become failed at startup. The downstream must honor the key to prevent duplicate effects after ambiguous network failures.

## n8n

Import `n8n-voice-booking-workflow.json` into n8n with the built-in PostgreSQL node. This edition replaces Data Tables with an atomic queue. Before cutover, pause deliveries and migrate existing request keys or drain the previous retry window. In a separate application database, create the queue once:

```sql
CREATE TABLE public.voice_requests (
  request_key text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('booking', 'human-review', 'workflow-error')),
  details jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
```

Bind all three PostgreSQL nodes to a restricted role with INSERT and SELECT on this table and a two second statement timeout. Replace the Webhook credential with Header Auth using `Authorization` and `Bearer ` followed by your CRM_TOKEN. Match the Service Area If ZIP list to SERVICE_ZIPS. In workflow settings select this workflow as its own error handler. Test in isolation before activating and setting CRM_URL to the production webhook.

The body key must match both the call ID plus `:request` and the Idempotency-Key header. Invalid requests return 400. Each valid delivery attempts one parameterized insert. The primary key preserves the first result even under concurrent replay. Both new and duplicate requests return the same minimal 200 receipt. A database error returns 503 for retry by the sender. Review the human-review queue separately. Unexpected workflow failures use the Error Trigger, not the handled HTTP errors.

The queue omits phone numbers, transcripts and summary text. Resolve the call ID only in the protected source. Restrict access to both systems, retain keys until retries have expired, then purge rows under your retention policy. The export disables execution history. Verify host logging and pruning independently.

## Limitations

- Morning and afternoon are requested windows. A human must confirm exact availability and appointments.
- Escalation is an asynchronous human review request. Live transfers, staff notifications and outbound SMS or WhatsApp are deployment integrations. Consent is recorded but messages are never sent by this application.
- Callbacks are deduplicated by canonical form hash. Relay final prompts do not expose a universal event identifier, so stage and transcript are used for repeat detection. The terminal request key protects downstream effects across reconnects.
- SQLite is designed for one service instance on a persistent volume. Protect the database and establish retention and access controls before using real caller data. Avoid collecting clinical or payment information.
- Real Twilio calls, n8n import and provider APIs need separately configured environments. CI exercises Node 22 and 24. Optional providers are disabled by default and may incur costs if enabled.

MIT licensed.

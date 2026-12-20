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

Configure the Twilio Voice webhook as POST to /incoming-call and call status callback as POST to /call-events. The returned TwiML establishes a secure ConversationRelay connection at /ws. Enable ConversationRelay in your own Twilio environment before testing. The application validates signatures using the official Twilio SDK. Both declared languages have provider defaults. See the [ConversationRelay TwiML reference](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) and [Webhook security guide](https://www.twilio.com/docs/usage/security).

## Conversation

Say Spanish or español to change languages, and English or inglés to switch back. Answer with a service, ZIP, routine or urgent priority, morning or afternoon, then SMS, WhatsApp or no for contact consent. Spanish equivalents include hogar, dental, rutina, urgente, mañana and tarde. Urgent requests, unsupported ZIPs and requests for a human create human review records. An optional caller number from the authenticated setup message is stored when present.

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

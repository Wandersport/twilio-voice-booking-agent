# Twilio live call runbook

## Verify locally for $0

Use Node 22.13+ or 24. From the project root, install the locked dependencies with `npm ci`, then run the local checks.

```sh
npm test && node scripts/preflight-twilio.mjs --dry
```

Dry mode generates synthetic signing and scheduler tokens, uses an in-memory
database, and binds an ephemeral port on IPv4 loopback. It sends its own
HMAC-SHA1 signatures for the incoming webhook and status callback, checks
rejections, validates the TwiML and its WSS URL, then completes an intake over a
signed loopback WebSocket. It confirms the booking and checks that the actual
ICS attachment requires its booking capability. The app runs with outbound calls,
CRM delivery and model rewriting disabled.

## Check trial eligibility before a live call

Twilio lists Spain and Poland as supported trial signup countries. The trial
expires 30 days after signup and includes 75 Voice minutes. Trial calls stay
within the signup country, and the account can have up to five verified
recipients, including the signup recipient. [Twilio trial restrictions and supported countries](https://www.twilio.com/docs/usage/trials)

Twilio's Voice trial strips `<ConversationRelay>` from TwiML. Treat a full
ConversationRelay call as blocked on the documented trial. The trial Voice
minutes provide no guarantee of ConversationRelay coverage. Twilio lists Relay
and Voice as separate usage charges. Stop before upgrading, provisioning a paid
number or placing any call unless eligibility and zero cost for the complete
path are confirmed. If the owner already has an eligible configuration, check
ConversationRelay onboarding and any applicable terms before using it.
[Voice trial limitations](https://www.twilio.com/docs/usage/trials/try-out-voice)
[ConversationRelay pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing)
[ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding)

## Start an inbound demonstration

1. Confirm the local dry run passes and the owner already has an ngrok agent
   configured on the free plan. Use the assigned development domain with full
   traffic capture disabled. In one terminal, open a foreground tunnel with
   this command. Use the same port for the app and tunnel.

   ```sh
   ngrok http "http://127.0.0.1:${PORT:-3000}" --inspect=false
   ```

   Use ngrok's HTTPS forwarding origin, with no route suffix, for `PUBLIC_URL`.
   The HTTPS endpoint also forwards WebSocket upgrades.
   [ngrok free plan limits](https://ngrok.com/docs/pricing-limits/free-plan-limits)
   [ngrok HTTP endpoints](https://ngrok.com/docs/gateway/endpoints/http)
   [Traffic capture settings](https://ngrok.com/docs/gateway/security-dev-productivity/what-data-ngrok-can-see)

2. In a separate shell, privately inject `TWILIO_AUTH_TOKEN` from the eligible
   Twilio account and generate independent `RETRY_TOKEN` and `SCHEDULER_TOKEN`
   values with `openssl rand -hex 32`. Keep tokens out of commands you type,
   shell history, logs and repository files. Set `PUBLIC_URL` to the tunnel
   origin. Leave the outbound trigger, account SID, caller ID, recipient list,
   CRM and LLM settings unset. The default `DB_PATH` is `booking.sqlite`. Use a
   private writable path if setting it explicitly. Set `SERVICE_ZIPS` if needed.
   Launch with one command from the project root.

   ```sh
   (export HOST=127.0.0.1 ENABLE_REAL_DEMO_CALLS=false LLM_ENABLED=false
    npm run build && node scripts/preflight-twilio.mjs --check-env && npm start)
   ```

   The environment check validates the inbound configuration format offline.
   Check the app locally with `curl -fsS "http://127.0.0.1:${PORT:-3000}/health"`
   and verify the same health response through the HTTPS origin.

3. After eligibility and cost checks pass, configure the eligible Twilio
   number's Voice webhook to POST to `PUBLIC_URL/incoming-call`. If configuring
   a call status callback, use POST to `PUBLIC_URL/call-events`. Use the same
   HTTPS origin as the app so Twilio's signatures match. The signed incoming
   route returns the corresponding `wss://` URL at `/ws`. Use one authorized
   inbound test call with a consenting participant and synthetic intake
   answers. Review its final status before attempting another call.

4. To check a calendar from an authorized completed test intake, use the
   scheduler confirmation and download flow in the [README](README.md#confirmed-booking-calendar-api).
   Keep the returned capability private and send it as a bearer header. When
   finished, remove the temporary Twilio routing, stop the foreground app and
   tunnel, and clear the private shell environment.

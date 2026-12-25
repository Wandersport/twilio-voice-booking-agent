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

1. Confirm the local checks above pass and the owner already has ngrok v3
   installed on `PATH` and configured on the free plan. Confirm the assigned
   `ngrok-free.app` or `ngrok-free.dev` development domain and disable full
   traffic capture in the ngrok dashboard. Set `PUBLIC_URL` to that exact
   HTTPS origin with no route suffix or explicit port. The HTTPS endpoint also
   forwards WebSocket upgrades.
   [ngrok free plan limits](https://ngrok.com/docs/pricing-limits/free-plan-limits)
   [ngrok HTTP endpoints](https://ngrok.com/docs/gateway/endpoints/http)
   [Traffic capture settings](https://ngrok.com/docs/gateway/security-dev-productivity/what-data-ngrok-can-see)

2. In the launch shell, privately inject `TWILIO_AUTH_TOKEN` from the eligible
   Twilio account and generate independent `RETRY_TOKEN` and `SCHEDULER_TOKEN`
   values with `openssl rand -hex 32`. Keep tokens out of commands you type,
   shell history, logs and repository files. Leave the outbound trigger,
   account SID, caller ID, recipient list, CRM and LLM settings unset. Leave
   `HOST` unset or set it to `127.0.0.1`. Use a free local `PORT` (default
   `3000`) and a private writable `DB_PATH` (default `booking.sqlite`). Set
   `SERVICE_ZIPS` if needed. After confirming eligibility and zero cost above,
   explicitly opt in to starting the app and tunnel together from the project
   root with the build produced by `npm test`.

   ```sh
   node scripts/live-inbound.mjs --start-ngrok
   ```

   The launcher validates configuration offline and starts the app on
   `127.0.0.1` before ngrok can expose it. It passes the exact assigned origin
   to ngrok, disables tunnel inspection and keeps app tokens out of the ngrok
   environment. Keep the command in the foreground. Verify `{"ok":true}` at
   `/health` through the HTTPS origin before changing any Twilio routing.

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
   finished, remove the temporary Twilio routing, press Ctrl+C in the launch
   shell to stop both the tunnel and app, and clear the private shell
   environment. If ngrok exits, the launcher closes the app automatically.

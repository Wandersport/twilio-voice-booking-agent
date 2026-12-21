# Track 1: The Voice AI Agent

[Hackathon](https://twilio.devpost.com/) · [Official rules](https://twilio.devpost.com/rules)

Deadline: January 25, 2027 at 17:00 Pacific, January 26 at 02:00 Madrid. Confirm current eligibility, judging dates and registration with Devpost. The published prize pool is not guaranteed funding.

## Preconfigured trial smoke test

Allow five minutes only after an authorized Twilio account, verified consenting recipient, HTTPS/WSS host, persistent volume and CRM are ready. Run `npm ci`, `npm test` and `npm run build` from the repository root. Start locally with `node --env-file=.env dist/src/server.js` after filling a private copy of .env.example. For deployment follow the README and verify /health. Set the number's POST Voice webhook to /incoming-call and status callback to /call-events.

Begin with ENABLE_REAL_DEMO_CALLS=false. Set CONSENTING_VERIFIED_RECIPIENTS and use the authenticated POST /trigger-demo-call example in the README. Verify the dry-run receipt. The account owner must accept required AI terms and confirm costs before enabling real calls. Only with authorization, set the SID, caller ID and ENABLE_REAL_DEMO_CALLS=true, restart, and issue one fresh idempotency key for a verified recipient. Verify both languages, interruption and CRM receipt. Turn real calls off afterward.

Twilio trial access lasts 30 days and uses verified recipients only. The documented 75 trial voice minutes do not establish free ConversationRelay usage. Persistent hosting may also incur fees. Check costs and stop at fees before provisioning or usage. See [trial guidance](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) and [ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding). No account creation, paid service or real call is required for local tests.

## Before submission

1. Run npm ci and npm test. Deploy behind HTTPS and WSS with persistent storage. Configure the public origin, Twilio signing token, separate retry and trigger credentials, service area and authenticated CRM destination. Use the README deployment commands and persistent single-instance Render or Fly configuration. Keep credentials outside the repository. Use synthetic data, not real patient information.
2. Connect an authorized Twilio number to the incoming call and status endpoints. Check applicable charges before provisioning, calling or enabling an AI service. Verify audio and interruption in both languages on a real phone, test replay and downstream recovery, and confirm the resulting request in the CRM.
3. Provide a number judges can call or an outbound call trigger and the project phone number. Keep access available throughout judging. A browser simulator alone does not qualify.
4. Capture an actual end to end call. Combine it with the captioned walkthrough if useful. Keep the final English demonstration under three minutes, remove personal information and unlicensed assets, upload publicly to YouTube and check access while signed out.
5. Enter the public MIT repository, number, YouTube URL, setup and testing instructions, feature description and architecture. Explain the separate browser simulation, Twilio ConversationRelay transport, deterministic routing, optional rewriting, human review and durable retry boundaries. Disclose tools and contributions accurately. Review rights, eligibility and terms before submitting once. Save the confirmation.

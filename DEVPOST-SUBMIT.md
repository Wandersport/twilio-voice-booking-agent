# Track 1: The Voice AI Agent

[Hackathon](https://twilio.devpost.com/) · [Official rules](https://twilio.devpost.com/rules)

Deadline: January 25, 2027 at 17:00 Pacific, January 26 at 02:00 Madrid. Confirm current eligibility, judging dates and registration with Devpost. The published prize pool is not guaranteed funding.

## Before submission

1. Run npm ci and npm test. Deploy behind HTTPS and WSS with persistent storage. Configure the public origin, Twilio signing token, separate retry credential, service area and authenticated CRM destination. Keep credentials outside the repository. Use synthetic data, not real patient information.
2. Connect an authorized Twilio number to the incoming call and status endpoints. Check applicable charges before provisioning, calling or enabling an AI service. Verify audio and interruption in both languages on a real phone, test replay and downstream recovery, and confirm the resulting request in the CRM.
3. Provide a number judges can call or an outbound call trigger and the project phone number. Keep access available throughout judging. A browser simulator alone does not qualify.
4. Capture an actual end to end call. Combine it with the captioned walkthrough if useful. Keep the final English demonstration under three minutes, remove personal information and unlicensed assets, upload publicly to YouTube and check access while signed out.
5. Enter the public MIT repository, number, YouTube URL, setup and testing instructions, feature description and architecture. Explain the separate browser simulation, Twilio ConversationRelay transport, deterministic routing, optional rewriting, human review and durable retry boundaries. Disclose tools and contributions accurately. Review rights, eligibility and terms before submitting once. Save the confirmation.

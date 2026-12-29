# What a new app starts with

These are defaults for new apps, not a migration plan for existing apps. An app with a reason to differ records the choice and its reason in its own README. For interface requirements, follow [Interfaces follow Ouro UI](interfaces-follow-ouro-ui.md).

When proposing a new app, name these choices and their certainty, including the open shared-rules decision and the small-site suggestion.

| Part | Default and certainty | Why |
| --- | --- | --- |
| iPhone and Mac screens | Swift with Ouro UI for Apple — settled | Reason not recorded. |
| Android screens | Kotlin with Ouro UI's Android kit — settled | Reason not recorded. |
| Sites | Astro with Ouro HX — settled | Reason not recorded; an existing site uses it. |
| Rules shared by phone and server | One language, written once; Rust is the lean, **not settled** | Write the rules once. Nobody has run Rust on a phone yet; an Android speed test under way until 5 January 2027 decides the language. |
| Server for a small site with no app | TypeScript — a suggestion, not a settled default | Reason not recorded. |

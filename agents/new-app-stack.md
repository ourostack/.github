# What a new app starts with

Shared guidance for every agent and person starting an app, site or service in ourostack, spoonjoy and arimendelow repositories.

**Asked to start an app? Name these choices in your first reply, and say which one is still open, even if you also have to ask what the app does or where it goes.** Leave out only the parts the app won't have.

| Part | Start with | How sure | Why |
| --- | --- | --- | --- |
| iPhone and Mac screens | Swift, with [Ouro UI for Apple](https://github.com/ourostack/ouro-ui-apple) | Settled | Each platform's own toolkit feels best, and agents make writing an app per platform cheap ([decision](https://github.com/ourostack/ouro-ui-core/blob/main/docs/decisions/2026-11-17-native-kits-no-cross-platform.md)). |
| Android screens | Kotlin, with [Ouro UI for Android](https://github.com/ourostack/ouro-ui-android) | Settled | The same decision. |
| Sites | Astro, with Ouro HX | Settled | Sites use Ouro HX like every other screen, and [ouroboros.bot](https://github.com/ourostack/ouroboros-website) is already built this way. |
| Rules shared by phone and server | One language, written once. Rust is the lean | **Still open** | One copy of a rule can't disagree with another. Nobody has run Rust on a phone yet (see below). |
| Server for a small site with no app | TypeScript | A suggestion | Our shared sign-up code for servers, [app-services](https://github.com/ourostack/app-services), is TypeScript. |

- **These are defaults.** An app with a reason to differ says so in its own README.
- **Existing apps don't move** because of this page.
- How to use the kits is in [Interfaces follow Ouro UI](interfaces-follow-ouro-ui.md).

## What decides the open one

An Android speed test in Poopalz, under way until 5 January 2027. It times rules written once in Swift on an old, slow phone (a Galaxy A10), where a tap has to show its answer within 100 ms. If Swift misses that, Poopalz's shared rules move to Rust. The test doesn't time Rust itself.

The first full tap missed ([run of 29 December 2026](https://github.com/ourostack/poopalz/actions/runs/52573559043)), and fixes are being tried. Newer runs are under [Phones](https://github.com/ourostack/poopalz/actions/workflows/phones.yml). Whoever reads the final result puts it in the table above, and raises this page's `everyDays` in [`brand/policy.json`](../brand/policy.json) to 90. It's 6 until then, so that the daily check asks for a re-read just after the test ends.

Until then, keep those rules apart from the screens, so that changing their language changes nothing else.

# What a new app starts with

Shared guidance for every agent and person starting an app, site or service in ourostack, spoonjoy and arimendelow repositories.

**Asked to start an app? Name these choices in your first reply, and say which one is still open, even if you also have to ask what the app does or where it goes.** Leave out only the parts you know the app won't have.

| Part | Start with | How sure | Why |
| --- | --- | --- | --- |
| iPhone and Mac screens | Swift, with [Ouro UI for Apple](https://github.com/ourostack/ouro-ui-apple) | Settled | Each platform's own toolkit feels best, and agents make writing an app per platform cheap ([decision](https://github.com/ourostack/ouro-ui-core/blob/main/docs/decisions/2026-11-17-native-kits-no-cross-platform.md)). |
| Android screens | Kotlin, with [Ouro UI for Android](https://github.com/ourostack/ouro-ui-android) | Settled | The same decision. |
| Sites | Astro, with Ouro HX | Settled | Ouro HX is our kit for the web and is mostly React, but a site is mostly fixed pages. Astro serves those as plain files, as [ouroboros.bot](https://github.com/ourostack/ouroboros-website) does. |
| Rules shared by phone and server | One language, written once. Rust is the lean | **Still open** | One copy of a rule can't disagree with another. We haven't run Rust on a phone yet (see below). |
| Server | TypeScript | A suggestion | Our shared sign-up code, [app-services](https://github.com/ourostack/app-services), is TypeScript, and so is the template a new app with accounts [starts from](sign-up-protections.md). Rules the phone also needs follow the row above, so a server may end up running a second language for those. |
| Counting what people do, and trying things out | [PostHog](https://posthog.com), in the project Spoonjoy and Anyhoo already use. [app-services](https://github.com/ourostack/app-services#experiments) for trying out lines of text | Settled for our own apps, meaning any that isn't for an employer | Our apps can be compared in one place. An app for work reports to that company's own service, so code that both kinds of app use never calls PostHog itself. |

- **An app on more than one platform:** the aim is to describe each screen once, and have every platform draw it with its own controls. [Poopalz's first screen](https://github.com/ourostack/poopalz/issues/488) is trying that now. Its first row draws on iPhone, Android and the web, and the whole screen doesn't yet, so read where it stands before you write the same screen twice. If today's app is in SwiftUI and has pages left to move over, a shared workflow, [`page-needs.yml`](https://github.com/ourostack/ouro-ui/blob/main/.github/workflows/page-needs.yml), keeps an issue open for each one, so agents can take them side by side. An issue closes by itself once the shared Swift code draws the page and the tests of every platform you list cover it. The top of the file shows how to call it. The app's look is chosen once too: one file names its theme or its own colours, every platform's theme is made from that, and each platform's pictures are checked for it ([how](https://github.com/ourostack/ouro-ui-core/blob/main/standard/hx/look.md)). Whatever a screen needs that Ouro UI lacks goes into Ouro UI, for every app.
- **If what people do in your app is private,** such as anything about their health, don't let their phones talk to PostHog. Send it each day's totals from your server ([how](https://github.com/ourostack/app-services#daily-totals-and-posthog)), and leave out any total about the private thing itself, as [Poopalz](https://github.com/ourostack/poopalz/blob/main/api/README.md#counts) does. Before the first one goes, say so in the privacy notice. Counting is [on by default](privacy-and-terms.md#counting-how-an-app-gets-used-is-on-by-default), with no card or question in the app and one plain switch low down in Settings.
- **These are defaults.** An app with a reason to differ says so in its own README.
- **Existing apps don't move** because of this page.
- How we use the kits is in [Interfaces follow Ouro UI](interfaces-follow-ouro-ui.md). Each kit's README says how to add it.
- **A repository's own AGENTS.md has to point here,** because agents don't open every page it links. Search yours for `new-app-stack.md`. If it isn't there:
  - **[Ouro Current](https://ui.ouroboros.bot/current/) updates the repository:** do nothing. The next Ouro UI update adds the paragraph and keeps it in step.
    - **Unless it's holding your repository back.** To find out, run `GH_TOKEN=$(gh auth token) node scripts/current/current.mjs --dry-run --only <owner/repo>` in a clone of [ouro-ui](https://github.com/ourostack/ouro-ui). It changes nothing. If its `state` is `skipped` and its `reason` names something to fix, fix that, because the paragraph waits for it.
  - **Ouro Current leaves your AGENTS.md alone** (`.github/ouro-current.json` lists it under `ignore`) **or doesn't update the repository:** copy the paragraph `NEW_APP` from [`agents.mjs`](https://github.com/ourostack/ouro-ui/blob/main/scripts/current/agents.mjs), beside your link to Interfaces follow Ouro UI if you have one.
  - **There is no AGENTS.md:** nothing to do until you write one. Then follow whichever line above fits.
  - To change its words, change them in `agents.mjs`, then in the copies made by hand.

## The open one

**If you need shared rules now,** write them once in one language, apart from the screens and the server, and say in the app's README which language and why. Then a later change of language touches nothing else.

**What's being tested:** Poopalz is timing rules written once in Swift on an old, slow Android phone (a Galaxy A10) until 5 January 2027. A tap has to show its answer within 100 ms. If it can't with Swift, Poopalz's shared rules move to Rust. No public record says whether the usual tap or the slowest has to meet that. The test doesn't time Rust.

**So far:** the first full tap missed, at about 260 ms, but the Swift rules took under 20 ms of that. Most of the rest went on turning their answer into a drawn page, which is work by Ouro UI for Android and by Android itself; this run doesn't separate the two ([run of 29 December 2026](https://github.com/ourostack/poopalz/actions/runs/52573559043)). Fixes are being tried. Newer runs are under [Phones](https://github.com/ourostack/poopalz/actions/workflows/phones.yml).

**The test ending doesn't settle this by itself.** The choice stays open until somebody writes the language and the reason in the table. Whoever does that also changes this section, the line in [AGENTS.md](../AGENTS.md), and this page's entry in [`brand/policy.json`](../brand/policy.json): set `reviewed` to that day and `everyDays` to 90, and remove `find`. Until then the daily check asks for a re-read on 6 January 2027, the day after the test ends.

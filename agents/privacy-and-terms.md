# Privacy notices and terms: short, plain and lasting

Shared guidance for every agent and person writing or changing a privacy notice, terms or any other policy for an app, site or service of ours. Each repository's AGENTS.md points here.

**Write down lasting promises and kinds of data, so that an ordinary new feature needs no edit and people almost never have to be told that the policy changed.** Ari said this about Poopalz on 27 and 28 December 2026, and about hosted Desk on the 29th ("use same idea we discussed earlier re policies"):

> let's also make the whole thing as written much shorter and more straightforward and scalable as the app grows lol

> i don't want to ever need to tell people the policy has changed, or at least rarely etc

> use the same approach as the other policies - do more research and make both short sweet and evergreen :)

Two to start from: [Desk's notice](https://my.ouro.bot/privacy) and [terms](https://my.ouro.bot/terms), and [Poopalz's notice](https://poopalz.org/privacy).

## What it says

- **Kinds, not features.** What kinds of things we keep and why, who can see them, which companies handle them, how long, and how to take them away or delete them. A test: hold three features that already shipped against the text as if they were new. None should need an edit.
- **Never vague.** No "we may collect information such as". Name the kind of data, the company and the time.
- **Never more privacy than there is.** If we could read it, say so, next to the promise that we don't. Say whatever people wouldn't expect: what strangers see, what an AI reads, what stays behind after deleting.
- **When people are told.** Only before we break a promise, collect a new kind of information about them, use it for something new, or share it with a new kind of company they didn't choose. Swapping one company for another that does the same job only changes its name on the page. A time we name is a promise too. Say how they'll hear, and only a way that really reaches them. Any other edit only changes the date at the top. When a change would need telling, first look for a way to build it that doesn't.
- **Short.** Aim for two minutes for the notice and one for the terms, in the words you'd use to a friend. What the law needs stays, even if it takes longer. A detail about one feature goes in one line where people use that feature.
- **Terms** cover whose content it is, fair use, what we can and can't promise, money, how it ends, and how terms change. Promise only what we'll really do.

## Counting how an app gets used is on by default

Our apps count how they get used and collect crash reports, and the notice says so. **No card, popup or question in the app, and one plain switch low down in Settings.**

- **One lasting line in the notice:** we count how the app gets used and collect crash reports, to run and fix it, a company that does that job for us adds it up, and you can turn it off in Settings. If your servers still count something with the switch off, say that too. Name that company in one place, in the list of who helps us, so that swapping tools changes one word.
- **That line goes live before the counting, or together with it,** so the notice is never untrue.
- **What you send stays small:** never a name or what somebody wrote, and nothing about a private thing such as somebody's health. Those need the rest of this page. An app about something private sends [only each day's totals](https://github.com/ourostack/app-services#daily-totals-and-posthog), from its server.
- **If an app's notice already promises more,** such as "off until you turn it on", keep that promise until the owner changes it.
- **The switch is one plain row at the bottom of Settings,** on until somebody turns it off. Off stops the usage counts and crash reports from that device, and throws away any still waiting to go. Its words name no company, and no other screen in the app mentions it. An app has it before it opens to everybody on the App Store; one that's already there gets it in its next update and keeps counting meanwhile.
- **Apple's [guideline 5.1.1(ii)](https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage)** wants an easy way to withdraw consent, and the switch is that. It also asks for consent to begin with, which a switch isn't. The owner knows, so don't add a question or a card for it.

## How to write it

1. **Read what is really kept**, in the code, the database tables, the live settings and each company's own pages about backups and deletion.
2. **Read the rules as they are now**, not a summary: [GDPR Article 13](https://gdpr-info.eu/art-13-gdpr/), [App Review 5.1.1](https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage) for an app, the store's rules for Android. Children have rules of their own, and so do some kinds of data, such as health data, which can need [a page of its own](https://poopalz.org/health-privacy).
3. **Fix the service when the honest sentence sounds bad.** "We keep your email for good if you stop halfway" became a clean-up job in Desk instead of a line in its notice.
4. **Check it on fresh readers.** Give one only the pages and ask what people ask: can you read my things, who gets what, how do I delete everything and what's left. Give another the facts from step 1 and ask for every line that's false, missing or impossible to keep.
5. **Put it where people decide.** Link it from every page and from the place where they sign up, with no extra step or box to tick unless the law asks for one.

**A change to what is kept, who gets it or how long changes the policy in the same pull request.** Leave a comment saying so beside the page's text.

Who runs the service, a legal filing or an appointed representative is the owner's to decide. Say what is missing; never fill it in for them.

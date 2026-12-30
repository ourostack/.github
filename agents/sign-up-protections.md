# Sign-up protections every app with accounts has

Shared guidance for every agent and person working on an app or site of ours where people have accounts. Each repository's AGENTS.md points here.

An app with accounts gets these from its first version, without being asked, and nobody signing up notices them. Ari, 2026-12-27: "yeah let's do all these things and agreed no added friction - and make standard for our apps".

## The protections

| Name | What it means |
| --- | --- |
| `proof` | The server makes no account without a proved Apple account, email or phone number. The server checks it. An app that asks nicely isn't enough. |
| `limits` | One address or network can make only so many accounts, and ask for so many codes. |
| `daily-limit` | Whatever costs money, such as texts, stops at a daily limit. |
| `old-builds` | A build that can't prove who it is gets told in plain words to update, and can. If it can't show the message, take it off TestFlight or make the server's answer something it does show. |
| `real-app` | On Apple platforms, App Attest shows the server that a request comes from our app. |
| `nobody-locked-out` | When App Attest can't run (a device without it, Apple being down), the person still gets in under the limits, and it's counted. |

**No captchas, puzzles or extra screens.** Count what App Attest says before you refuse anyone for it, and refuse only when the counts show real people pass.

**Accounts also need a privacy notice and terms**, up before anyone signs up. [How we write them](privacy-and-terms.md).

## How an app shows it has them

`.github/sign-up.json` names the test that proves each one. For one that's missing, it links the open issue:

```json
{
  "proof": { "test": "api/test/sign-up.test.ts", "named": "makes no account without a proof" },
  "limits": { "test": "api/test/sign-up.test.ts", "named": "limits accounts from one network" },
  "daily-limit": { "not-needed": "It sends no texts, and email costs nothing here." },
  "old-builds": { "not-needed": "Every build ever released signs in first." },
  "real-app": { "issue": "https://github.com/example/app/issues/12" },
  "nobody-locked-out": { "test": "api/test/sign-up.test.ts", "named": "lets a phone without App Attest in" }
}
```

Only `daily-limit`, `old-builds` and `real-app` can be `not-needed`, and `nobody-locked-out` when `real-app` is. When code only looks like it makes accounts, the file is `{ "no-accounts": "<why>" }`.

**Add the check to the app's CI in the change that adds accounts**, with the lines at the top of [`sign-up-reusable.yml`](../.github/workflows/sign-up-reusable.yml). It fails when:

- the code makes accounts and there's no file
- a protection is missing from the file
- the test it names is gone, commented out, or skipped on its own line
- the issue it links is closed

**A reviewer reads what the check can't:** whether each named test really proves its protection and runs in CI (its whole suite may be skipped), and whether each `not-needed` is true.

## Where to get the code

Don't write it again. [app-services](https://github.com/ourostack/app-services) has it all, for a Cloudflare Worker and for iPhone and Mac.

- **A new app** starts from [its template](https://github.com/ourostack/app-services/tree/main/template), which has every protection and the check before you change a line: `npx giget gh:ourostack/app-services/template my-app`. See also [the new app stack defaults](new-app-stack.md).
- **An app you have** [installs it](https://github.com/ourostack/app-services#add-it-to-a-worker-you-have) and calls it where it makes accounts.
- **An app on something else** (another server, Android) meets the same list its own way. Its `.github/sign-up.json` says how.

## Finding the ones that don't

Once a day, [a scan](../.github/workflows/sign-up-scan.yml) of every public repository of ours keeps one issue here, naming those that make accounts and don't pass the check or don't run it. It can't read private repositories, so a private app relies on its own CI.

# Use what we ship, once a week

People find faults by using things, often while every check is green. [`see-it-working`](../see-it-working/README.md) tries the fixes in each release, so it never looks at an app that released nothing, or at the parts nobody reported.

Each day, [`weekly-use.yml`](../../.github/workflows/weekly-use.yml) opens an issue in this repository for a few of the apps and sites we ship, labelled `weekly-use`. An agent that hasn't worked on that app takes it, gets the released version the way people do, does two or three things people come to it for, and files what's wrong in that app's own repository. The issue's wording, which is all the agent gets, is `body` in `weekly-use.mjs`.

## Which repositories

Nobody keeps a list. A public repository of ourostack or spoonjoy that isn't archived or a fork is asked for as soon as it has any of these:

- a published release
- a `testflight/` tag
- a finished deployment to an environment for people (so not a preview, a test or a staging one)
- a run that passed on its default branch, of a workflow named `deploy…`, `pages…`, `testflight…` or `app-store…`, excluding workflows with `test` or `tests` as a separate name part

Some of those have nothing anybody uses by itself, such as a package other apps build in. The agent that finds that out closes the issue as not planned, and it's asked again after three months, in case it has an app by then.

The website link can still carry the right name after a business replaces the app with a site somebody else builds and runs. The agent checks what the repository still ships, files the outdated link rather than faults in their site, contacts nobody there, and uses any verified release of ours that remains. If nothing of ours is left, it closes the request as not planned, so next week doesn't ask again. Uncertain ownership calls for a verified alternative or a wait for evidence, not reports about the unverified site. Another company hosting a site the repository still ships doesn't exclude it.

Private repositories are left out, because an issue here would name them. So are repositories under a person's own account, as in our other shared jobs.

## What this one leaves out

`node tools/weekly-use/weekly-use.mjs --the-rest <owner/repo> [--open]` asks for those: the two organizations' private repositories, and everything under Ari's own account. It opens its issues in the repository you name, and stops before it reads or prints anything if that isn't private. The rules above are the same. The agent on a private one is also told to name it nowhere public, and not to use a public repository's machines. Its token has to be able to read them, which a workflow's own can't, so it runs outside this repository.

## How often

An app is due 6½ days after its last issue was opened, and never while one is open. Each day opens at most a seventh of them, the longest unused first. `node tools/weekly-use/weekly-use.mjs` prints what's due and opens nothing. Each run's summary says what it asked for and what it left.

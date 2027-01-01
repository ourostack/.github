# See released fixes working

An issue closes when its fix merges, and by then nobody has tried the release. In `ouroboros`, about 10 of the 63 issues closed as fixed on 24 and 25 December 2026 have a comment that shows the original problem gone in a release. After each release, this lists the fixes in it on one open issue, labelled `see-it-working`. An agent who made none of them tries each one, and other ways to hit the same fault, on that release and on the last one without the fix. It comments on the original issue, and reopens it if it still goes wrong.

Fixes join the open list until somebody takes it (an assignee) or it's labelled `waiting`. Each run also gives every open list the wording in `see-it-working.mjs`, over any edit made above its `## Fixes`. One issue per fix would have added about 40 a day to `ouroboros`.

Add this as `.github/workflows/see-it-working.yml`, with the name of the workflow that publishes your releases:

```yaml
name: See released fixes working
on:
  workflow_run:
    workflows: [Release]
    types: [completed]
  workflow_dispatch:
permissions: {}
jobs:
  list:
    if: github.event_name == 'workflow_dispatch' || (github.event.workflow_run.conclusion == 'success' && !contains('pull_request merge_group', github.event.workflow_run.event))
    permissions:
      contents: read
      issues: write
      pull-requests: read
    uses: ourostack/.github/.github/workflows/see-it-working-reusable.yml@main
```

Tags pushed by a person or an app can start it too, with `on: push`. `on: release` starts nothing when a workflow published the release with its own `GITHUB_TOKEN`, which is how most of ours are published. `on: workflow_run` starts nothing either when a workflow started the release with that token. Then have the release's last step run `gh workflow run see-it-working.yml --ref main` (it needs `actions: write`), as `ouro-ui` does. After the next release, check that a run started by itself.

Where every action must be pinned, use the commit of the newest `see-it-working/` tag. That also pins the tool. When a new tag comes out, [an issue here](https://github.com/ourostack/.github/blob/main/tools/pins/pins.mjs) names every public repository in ourostack and spoonjoy still on an older one, with the change to make.

## Say what you ship

With nothing more, it reads GitHub Releases. A repository that ships another way, or ships several things, says so, a line each: how it reaches people, then the folders that go into it.

On a run that reads Releases, it also compares stable three-part version tags (`v1.2.3` or `1.2.3`) with those Releases. If a tag is newer, it opens one issue labelled `see-it-working-source` asking someone to check what actually ships. It does not open another, even if that issue is closed. Prerelease and other tag names are ignored, as are things configured to ship by another route. A failed check is logged and does not stop the list. This check needs a run; it cannot start a workflow whose trigger never fires.

```yaml
    with:
      from: 2026-12-25T22:00Z
      ships: |
        tags:testflight/ App/ Packages/
        runs:deploy.yml api/ sites/
```

| Start the line with | Something is out when | Extra permission |
|---|---|---|
| `v2-` | a GitHub Release's tag starts with that | |
| `tags:v` | a tag starts with that; the highest number is the newest | |
| `deployments:testflight-builds` | a deployment to that environment worked | `deployments: read` |
| `branch:release` | it's on that branch | |
| `runs:deploy.yml` | that workflow passed on a push, or after another workflow | `actions: read` |

Pick the one that means a person can get it: a TestFlight build testers can install, not one that's still processing. The deployments GitHub makes for a job's `environment` name the commit the run started from, which can be older or newer than what went out, so record your own.

Name everything a release is built from. The run's summary lists the fixes that touch none of it, and nobody is asked to try those. `from` leaves out what was closed before you added this.

It finds a closed issue's fix through the commit or pull request in this repository that closed it, or any pull request that names it and merged after it was opened. One in another repository counts when what's out here says which version of that repository it uses, and it merged after 06:00Z on 26 December 2026 and no more than a week before the oldest closed issue the run looks at. When there is a fix, that alone says whether the issue is listed and in which release: if it changes nothing that ships, the issue isn't listed, even if a pull request that's only linked to it, such as by a comment, did ship, and it doesn't wait for that one either. When there is none, any pull request here that's linked to it counts as the fix. An issue is listed whole, `- #9 in v3`, once every part of its fix is out. The list keeps a hidden note of which changes each whole issue stood for, so an edit or a release later doesn't change what somebody was asked to try. The run's summary names the closed issues that have neither.

**An issue that's still open** gets a line for each released pull request that names it, `- #15 for #9 in v3`, once. Naming it means `#9` or a link to it, in the title or description. That includes a pull request that only mentions the issue, so the list says to pass over a line whose pull request fixes no part of it. This started with what merged after 06:00Z on 26 December 2026.

**An issue that was listed before** gets a line for each later change that names it or that GitHub records as closing it, once it has been reopened or closed again: `- #15 for #9 in v3`, or `- commit/<sha> for #9 in v3` for a commit with no pull request. A pull request that's only linked to it doesn't count. If a pull request linked to an issue was listed alone, each other change that names or closes the issue gets its own line the same way, also one in another repository. What's only linked gets one too when the pull request listed alone was itself part of the fix, as above. If it was listed alone only after the issue closed, those lines wait until every part of the fix here, and every part elsewhere that names the issue, is out. Nothing already on a list is listed again under another name.

**A fix that no issue asked for** gets a line too, `- pull request #15 in v3`, once, when its description says nobody has tried it on the real thing: "Nobody has tried it on a real phone", or "Not tried yet: a real upload". It has to have merged on or after 25 December 2026. Without those words it isn't listed.

**A fix in a shared package** is listed by the app whose issue it names, once what's out was built with a version that has it. The app's own files say which: `.github/ouro-hx-installed.json`, `Package.resolved`, `Package.swift`, `project.yml` or `app/project.yml`. When none does, the fix isn't listed, and the run's summary names it. That includes a fix that ships from the other repository by itself.

See what it would list, writing nothing: `GITHUB_REPOSITORY=ourostack/ouro-md node tools/see-it-working/see-it-working.mjs --dry-run`, with `SHIPS` and `FROM` set if you use them. Print usage: `node tools/see-it-working/see-it-working.mjs --help`. Test: `node --test tools/see-it-working/*.test.mjs`.

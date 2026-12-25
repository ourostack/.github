# See released fixes working

An issue closes when its fix merges, and by then nobody has tried the release. In `ouroboros`, about 10 of the 63 issues closed as fixed on 24 and 25 December 2026 have a comment that shows the original problem gone in a release. After each release, this lists the fixes in it on one open issue, labelled `see-it-working`. An agent who made none of them tries each one, comments on the original issue, and reopens it if it still goes wrong.

Fixes join the open list until somebody takes it (an assignee) or it's labelled `waiting`. One issue per fix would have added about 40 a day to `ouroboros`.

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

`on: release` starts nothing when a workflow published the release with its own `GITHUB_TOKEN`, which is how most of ours are published.

A repository that ships two things under different tags says which folders go into each, so a fix isn't tried before the release that has it:

```yaml
    with:
      ships: |
        v2- engine/
        v0. src/ skills/ package.json
```

Name everything a release is built from. The run's summary lists the fixes that touch none of it, and nobody is asked to try those.

It reads GitHub Releases, so a repository that only tags, or ships from `main`, gets no list. It finds a fix through the commit that closed the issue, or any pull request in the same repository that names it and merged after it was opened. The run's summary names the closed issues that have neither.

See what it would list, writing nothing: `GITHUB_REPOSITORY=ourostack/ouro-md node tools/see-it-working/see-it-working.mjs --dry-run`. Test: `node --test tools/see-it-working/*.test.mjs`.

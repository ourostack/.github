# Cancel orphaned merge-group runs

A reformed merge queue leaves the old groups' `merge_group` runs going, and they hold runners the live groups wait
for. `.github/workflows/orphan-runs-reusable.yml` cancels the calling repository's runs whose merge group has
left the queue, with that repository's own `GITHUB_TOKEN` (`actions: write`), so no personal token is needed.

It force-cancels them. After an ordinary cancel, a job with `if: always()` still waits for a machine: in one ouroboros run it
waited 26 minutes and then ran for 3 seconds. Nobody reads what a dropped group's last job reports.

A run's group has left the queue when its branch under `gh-readonly-queue/` is gone. GitHub makes that branch before the group's runs
and deletes it when the group leaves, but now and then it never does. So a run older than five minutes also counts when its pull
request's place in the queue shows that it has no group now, or another one. If that can't be read, the run is left alone.

A restarted queue starts one cleanup for each group. They share the dropped runs out between them, and each looks again after its
share, so the runs of a cleanup that died are stopped by another. A cleanup stops early, with a warning, after two and a half minutes
or when a fifth of the repository's hourly API allowance is left. The next one goes on from there.

Cleanup jobs run side by side. A concurrency group would let a newer one replace a waiting one, which leaves a red cross
on that group's commit once it lands on `main`. Two that cancel the same run do no harm.

Add this to any repository that has a merge queue, as `.github/workflows/orphan-runs.yml`:

```yaml
name: Cancel orphaned merge-group runs
on:
  schedule:
    - cron: "*/10 * * * *"
  merge_group:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  cancel:
    permissions:
      actions: write
      contents: read
    uses: ourostack/.github/.github/workflows/orphan-runs-reusable.yml@main
```

A group that has landed has left the queue too. Where a push to `main` uses what the group's run built, as ouroboros's releases do,
name that workflow's file, and its run goes on once its commit has a push run of the same workflow. That workflow's `on: push` has
to name its branches, or the queue's own branches give every group one. Of several that land together, only the last one's run goes on.

```yaml
    with:
      keep-landed: release.yml
```

## Cancel a closed pull request's runs

A pull request that merges or closes leaves its runs going, and they hold runners `main` and other pull requests wait for.
`.github/workflows/closed-pr-runs-reusable.yml` cancels them the moment it closes. Add this as
`.github/workflows/closed-pr-runs.yml`:

```yaml
name: Cancel a closed pull request's runs
on:
  pull_request:
    types: [closed]
permissions: {}
jobs:
  cancel:
    permissions:
      actions: write
      contents: read
      pull-requests: read
    uses: ourostack/.github/.github/workflows/closed-pr-runs-reusable.yml@main
    with:
      dispatched: ci.yml   # only if agents start CI by hand on a branch; leave out release and deploy workflows
      keep: two-phones.yml # only for checks that run on pull requests and nowhere else
```

Before you add it, look for checks that run only on pull requests and aren't required: a quick merge stops them, and no run on
`main` finds what they would have. `keep` lets a merged pull request's finish. It takes whole workflows: a job like that inside
a bigger workflow should run on `main` too.

A run made after the close is left alone, and nothing is cancelled while another pull request is open from the same branch. GitHub starts no `pull_request` run for a pull request with conflicts, so one
closed that way keeps its runs.

Test: `node --test tools/orphan-runs/*.test.mjs`.

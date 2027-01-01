# branch-prune

Deletes a repository's stale remote branches once a day, so the branch list stays the work in progress.

- `prune.mjs`: the rule (`screen`, `recentPushReason`, `decide`) and the CLI that lists the branches and their pull requests, deletes what the rule picks, and prints the counts. Node built-ins only.
- `brief-retry.mjs`: tries a call again when GitHub answers with a 5xx or the connection drops. `quota-retry.mjs`: waits for the API allowance to come back.
- `test/`: `run.sh` runs `prune.test.mjs`, which covers each rule, the arguments and the CLI against a fake `gh`.
- `../../.github/workflows/branch-prune-reusable.yml`: the reusable workflow every repository calls. `branch-prune-test.yml` runs the tests on a pull request that touches this folder or the reusable workflow.

## The rule

A branch is deleted only when one of these holds, and never when one of the keep rules applies. The first rule that matches decides, and its reason is printed.

**Kept, always:**

- the default branch;
- a protected branch, or one a ruleset forbids deleting;
- a release or system branch: `release/…`, `releases/…`, `hotfix…`, a version tag such as `v1.3.0`, the merge queue's `gh-readonly-queue/…`, and `gh-pages`. A name that only starts like one, such as `released-notes`, is an ordinary branch. A release branch whose tip a tag marks as released is the exception: rule (e) decides it;
- a branch with an open pull request, from it or into it. Deleting the base of an open pull request would close that pull request;
- a branch pushed to in the last `min-age-days` days (3 by default). Its last push counts, or the commit date of its tip when no push is recorded. A branch with neither time is kept.

**Deleted:**

- (a) a branch fully merged into the default branch, with no commits the default branch lacks;
- (b) a branch whose most recent pull request was closed unmerged at least `min-age-days` days ago, and whose tip is still that pull request's head;
- (c) a branch whose most recent pull request was merged at least `min-age-days` days ago, and whose tip is still that pull request's head. A squash or rebase merge leaves the branch's own commits outside the default branch, so it isn't fully merged, but nothing on it is left to merge;
- (d) a branch with no pull request, not merged, whose last push (or its tip's commit date, when no push is recorded) is at least `stale-days` days old (14 by default). Work nobody opened a pull request for in that time is abandoned; anything worth keeping goes on a `rescue/` branch.
- (e) a release branch whose tip carries a tag (it has shipped), last pushed at least `stale-days` days ago. Trunk-based development deletes a release branch some time after its release, and the tag keeps the code; a fix goes to the default branch first and is cherry-picked to a release branch ([trunkbaseddevelopment.com](https://trunkbaseddevelopment.com/youre-doing-it-wrong/)). Tags are read only when the repository has a release branch.

A `rescue/` branch with no pull request is never deleted by (d): someone saved it on purpose, so a person decides. Rules (a) to (c) still apply to it.

Only pull requests from this repository count. A pull request from a fork does not protect or condemn a branch.

Everything else is kept, with the reason: for example `PR #12 merged, branch changed since`, `PR #12 closed unmerged, branch changed since`, `no PR, not merged, pushed 10 days ago`, or `rescue branch, no PR: a person decides`.

Each delete is checked just before it happens. If the branch's tip has moved, or an open pull request has appeared for it, the branch is skipped and the log says so.

## Repositories left out

`excluded-repos.json` lists the repositories branch-prune never runs in, each with its reason. `prune.mjs` exits 0 there without listing or deleting, so a caller workflow that slipped in does nothing. Put starter and template repositories on it, such as `ourostack/my-agent` (the workshop starter attendees clone), and keep the caller workflow out of them. An org-wide rollout reads this file before adding the caller to a repository.

## Adopting it

Copy this to `.github/workflows/branch-prune.yml`:

```yaml
name: Branch prune
on:
  schedule:
    - cron: "17 7 * * *"
  workflow_dispatch:
    inputs:
      dry-run:
        description: "List what would be deleted and delete nothing."
        type: boolean
        default: false
permissions:
  contents: read
concurrency:
  group: branch-prune
  cancel-in-progress: false
jobs:
  prune:
    uses: ourostack/.github/.github/workflows/branch-prune-reusable.yml@main
    permissions:
      contents: write
      pull-requests: read
    with:
      dry-run: ${{ inputs.dry-run || false }}
      min-age-days: 3
      stale-days: 14
```

It runs daily at 07:17 UTC and by hand. The caller grants `contents: write`, which deleting a branch needs, and `pull-requests: read`, which the rule reads. The reusable workflow checks out `ourostack/.github` at `main` for the CLI, with the checkout SHA the other reusable workflows pin, and sets up Node 24 with `actions/setup-node` v7.1.0 and no cache.

## Dry run and output

Run it by hand with `workflow_dispatch` and `dry-run` set to see what it would delete. The output is also written to the job summary. An example, with made-up names and counts:

```text
owner/name: default branch main
before: 7 branches
would delete 2 branches:
would delete merged-old: fully merged into main
would delete fix/abandoned: PR #8 closed unmerged 4 days ago, unchanged since
kept 5:
  default branch: 1
  open PR: 1
  pushed inside the window: 1
  protected: 1
  no PR, not merged: 1
dry run: nothing deleted
would leave: 5 branches
```

A real run prints the same lines as `deleting`, `deleted`, `already gone` or `skipped`, then `after: N branches`, so the before and after counts sit side by side in the summary.

Exit codes: a delete that fails with anything other than a missing branch (a 404, or a 422, which GitHub sends for a reference that no longer exists, so another run deleted it first) exits 1, and so does a run that cannot read the branches or the pull requests, since nothing can then be decided.

A call that meets a 5xx or a dropped connection is tried again after 2, 10 and 30 seconds, with at most 10 minutes of such waiting in one pass. A delete is tried again only after its checks are. If one branch still can't be read, it is kept, the log names it with GitHub's error, and the other branches are handled; the run exits 0 and the next one judges that branch again. A listing that still can't be read, or a delete that still fails, exits 1.

When GitHub reports that its API allowance is exhausted, the CLI reports the incomplete pass and retries from a fresh listing just after the allowance resets, or after 10 minutes when it cannot read the reset time. It keeps trying across at least three hourly resets, and exits 1 if every one is used up before it finishes. Other failures are not suppressed, even if a later retry succeeds.

To try it by hand from a checkout, with a token that can read the branches and pull requests:

```sh
GH_TOKEN=<token> REPO=owner/name node tools/branch-prune/prune.mjs --dry-run [--min-age-days 3] [--stale-days 14]
```

Drop `--dry-run` to delete. The CLI reads `REPO` and `GH_TOKEN` from the environment and needs `gh` on the path.

# Yield to the default branch

Pull-request bursts across the org can starve default-branch CI of runners (the org shares about 150 concurrent jobs).
`.github/workflows/yield-to-default-branch.yml` is one cheap Linux job. Before a pull request's fan-out starts it checks
the busy repositories (default: ouroboros, ouro-ui, desk, .github, ouroboros-website, plus the caller's own) for a job of a
default-branch push, `merge_group` or `release` run that has been queued without a runner for 30 seconds or more. While
there is one it waits, polling once a minute (every 2 minutes past the cap, logging the API calls left), for at most 20 minutes, and past that for as long as a `merge_group` job has been queued over 10 minutes, up to a hard cap, so a starved merge queue is not handed a whole fan-out. It reads merge groups first and stops at the first waiting job (merge groups, release and push runs are listed by event, and a run's jobs are paged only until one waits), so a 260-job merge group or a burst of pull request runs cannot hide queued jobs. It never skips or fails: any API error, 403 or 429
proceeds at once, and what it waited for goes in the step summary. Only jobs in the caller's runner pool count (`YIELD_RUNNER`, default `ubuntu-latest`; ubuntu and linux labels are one pool, macOS and Windows are others), because the pools have separate caps and waiting on another pool gains nothing.

The hard cap is `YIELD_HARD_CAP_MINUTES`, and without it the wait ends at the 20 minutes. Keep it below the job's `timeout-minutes`: GitHub cancels a job that passes its timeout, and every job that needs it, which leaves the pull request with no check and nothing to run it again (#513). The shared workflow uses 50 and 55.

Adopt it on pull requests only, so default-branch and merge-queue runs never wait, and make the fan-out `needs` it:

```yaml
jobs:
  yield:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
      actions: read
    uses: ourostack/.github/.github/workflows/yield-to-default-branch.yml@main
  shards:
    needs: [yield]
    # a skipped `yield` (push, merge_group) must not skip the shards
    if: ${{ !cancelled() && (needs.yield.result == 'success' || needs.yield.result == 'skipped') }}
```

## Let a release have the next Mac

A finished build waits for a Mac like everything else. While one waited 65 minutes on 25 December, 68 Mac jobs that had asked after it got theirs first, 16 of them on the same kind of Mac (#740). With `to: releases`, pull request and trial runs wait in one Linux job while a release listed in `RELEASES` (`yield.mjs`) has a job without a runner, and then go:

```yaml
jobs:
  yield:
    permissions:
      contents: read
      actions: read
    uses: ourostack/.github/.github/workflows/yield-to-default-branch.yml@main
    with: { to: releases, runner: macos-26, cap-minutes: 10 }
  mac-tests:
    needs: yield
```

Give `yield` no `if:`. It goes at once on the default branch, on tags and in the merge queue, and GitHub would skip every job behind a skipped one.

- **It only holds back jobs that haven't asked for a Mac yet.** A release still waits behind the ones that asked before it, and behind workflows that don't use this.
- **It costs about ten API calls a look**, and two or three while a release waits. When GitHub refuses, the job goes.
- **Add an app's release workflow to `RELEASES` when it gets one.** Private repositories can't be on it, because another repository's token can't read them.

Test: `node --test tools/yield-to-default-branch/yield.test.mjs`.

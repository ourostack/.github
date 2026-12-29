# Yield to the default branch

**Give the queue's and the default branch's jobs a runner label of their own first** ([the rule in step 9](../../agents/eng-system.md)). Runners are handed out in a separate line for each repository and label, so those jobs stop waiting behind the repository's pull requests, and no pull request is held back. This job costs pull requests time: in 45 of ouroboros's runs on 29 December 2026 it waited a median of 19.5 minutes for a runner and then held the test shards for another 16.6.

If the queue's jobs still wait too long on their own label, try this job for a day, and keep it only if their wait drops by more than it costs the pull requests. It can help only when the whole organization is at its limit of concurrent jobs, which every label shares.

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

Test: `node --test tools/yield-to-default-branch/yield.test.mjs`.

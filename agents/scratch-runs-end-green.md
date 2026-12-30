# Scratch runs end green

Shared guidance for every agent and person working in this organization's repositories. Each repository's AGENTS.md points here.

GitHub emails Ari about every failed run he triggered, and agents trigger runs as him. A probe that is meant to go red, or that fails because the thing it measures is broken, still lands in his inbox, and red that nobody needs to act on hides the red that matters. Between 2026-11-25 and 2026-11-28, 184 failed probe runs did: ouro-ui's windowing and visual-baseline probes (166), gatefold's Jank hunt (12) and six more.

## The rule

A probe, diagnostic or scratch run is one whose result you read and then throw away: a workflow on a never-merged branch (`probe/…`, `diag/…`, `jank-hunt/…`), or a dispatch of a probe workflow. Its verdict goes in the run's summary and an artifact, never in the run's colour.

1. **Every job continues on error.** Put `continue-on-error: true` on each job, so the run ends green whatever the steps do. A matrix leg that must fail (a "before" leg in a before/after proof) is the case this exists for. A job that calls a reusable workflow (`uses:` at job level) can't take `continue-on-error`, and adding it makes the workflow invalid, which fails at startup. Call the probe from steps instead.
2. **Write the verdict down.** Append the result to `$GITHUB_STEP_SUMMARY` (for example `before: red as expected` or `after: 3 of 30 runs hung`), and upload the logs with `if: always()` so the upload still runs after a failed step. Read the verdict from there, never from the run's colour.
3. **Delete the branch when you have read it.** A scratch branch with no open pull request is deleted once its result is read.
4. **Open a build, not the live site.** A probe that visits pages builds the site in the job and serves it on `127.0.0.1`. For another repository's site, check that repository out in the job and build it there. Whether a check, a rule or a component behaves on our real pages is a question for the build: it has the same pages. The live site is only for what a build can't show, such as its HTTPS answers or a file that never deployed: open one or two pages, once, and write in the summary how many. A browser loads every file of every page, so a crawl adds up: on 2026-12-27 one probe, started three times to look for false alarms, sent ui.ouroboros.bot about 142,000 requests in 11 minutes and crawled four more of our live sites.
5. **Use the free machines.** GitHub's standard machines (`ubuntu-latest`, `windows-latest`, `macos-latest`) cost nothing in our public repositories. When one is queued, another of them may start sooner, if the thing you're testing runs there too. Its larger ones, such as any label ending in `-large` or `-xlarge` or naming a core count, are billed to Ari by the minute, [even in a public repository](https://docs.github.com/en/billing/concepts/product-billing/github-actions), and a cancelled job is billed for the time it ran. On 2026-12-29 one probe's Linux jobs were waiting, so it moved to `macos-latest-xlarge`: four short jobs, $2.04, and the first two still waited 7 and 9 minutes for a machine.

```yaml
jobs:
  proof:
    runs-on: ubuntu-latest
    continue-on-error: true
    steps:
      - uses: actions/checkout@v4
      - run: |
          set +e
          ./the-probe > probe.log 2>&1; rc=$?
          echo "verdict: exit $rc" >> "$GITHUB_STEP_SUMMARY"
          exit $rc
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: probe-log
          path: probe.log
```

CI that guards `main` and pull requests stays as it is: its red is a real verdict.

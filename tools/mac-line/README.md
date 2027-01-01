# A fix for a red main gets its Mac from main's line

GitHub lines jobs up per repository and label. Our repositories keep `macos-26` for main and give everything else `macos-latest`, the same image, so main doesn't wait behind pull requests. But then the run that proves the fix for a red main does wait there. `mac-line.mjs` says when a run is for such a fix, so its Mac jobs can ask for main's label.

A run counts when its open pull request is labelled `fixes-main` or says `Fixes #N` for an open issue with that label, which [the red-main watch](../red-main/README.md) opens. A run by hand is matched by its branch, so open the pull request, as a draft if need be, before you start the run.

## Use it

Add this step to a Linux job that the workflow's Mac jobs already need, after its checkout:

```yaml
    permissions:
      contents: read
      issues: read
      pull-requests: read
    outputs:
      mac-line: ${{ steps.line.outputs.mac }}
    steps:
      - id: line
        name: Is this a fix for a red main?
        if: github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main'
        continue-on-error: true
        timeout-minutes: 1
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh api -H 'Accept: application/vnd.github.raw' repos/ourostack/.github/contents/tools/mac-line/mac-line.mjs > "$RUNNER_TEMP/mac-line.mjs"
          echo "mac=$(node "$RUNNER_TEMP/mac-line.mjs" macos-26)" >> "$GITHUB_OUTPUT"
```

and ask for it in each Mac job:

```yaml
    runs-on: ${{ github.ref == 'refs/heads/main' && 'macos-26' || needs.<job>.outputs.mac-line || 'macos-latest' }}
```

When the step fails or can't tell, it says nothing, and the run waits in the usual line. It fetches one file because `uses:` would download this whole repository, art included.

# File AX Feel's findings

[AX Feel](https://github.com/ourostack/ouro-ui/tree/main/scripts/ax-feel) has fresh agents do real jobs with one of our agent tools every day, on made-up data, and publishes what tripped them to `ouro-ui`'s `ax-feel-data` branch. This reads the result for one tool and opens an issue for each finding in the tool's own repository, labelled `tool-friction`, where its issue drain takes it.

- **A finding that already has an open issue** moves that issue's "Last seen" line. It gets no comment.
- **A finding whose issue was closed as fixed** is filed again only when agents trip on a commit made after the closing. The new issue names the old one.
- **A finding closed as not planned** stays closed: the tool is right as it is.
- **When AX Feel's own result is over three days old, missing, or can't be trusted**, one issue says so. It closes by itself after a good run. The check runs in the tool's repository, so it still notices when everything in `ouro-ui` has stopped.

It blocks nothing. Add this as `.github/workflows/ax-feel-findings.yml` once the tool has a folder in `ouro-ui`'s `scripts/ax-feel/tools/`:

```yaml
name: File AX Feel's findings
on:
  schedule:
    - cron: "17 13 * * *"
  workflow_dispatch:
permissions: {}
jobs:
  file:
    permissions:
      contents: read
      issues: write
    uses: ourostack/.github/.github/workflows/ax-feel-findings-reusable.yml@main
    with:
      tool: desk
```

To see what it would file, run `GITHUB_REPOSITORY=ourostack/desk TOOL=desk node tools/ax-feel-findings/ax-feel-findings.mjs --dry-run`.

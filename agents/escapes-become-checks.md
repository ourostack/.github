# Escapes become checks

Shared guidance for every agent and person working in this organization's repositories. Each repository's AGENTS.md points here.

An escape is a bug a person found before a machine did: Ari saw it on his phone, a group chat hit it, a release failed. Each one means a check was missing. Counting them by the stage that should have caught them shows where the checks are thin, and the fix is the moment to add the missing one.

## The rule

1. **When a person finds a bug before a machine did, file an escape** in the repository that broke. The agent that hears about it files it, with the form (New issue > Escape) or one command:

   ```sh
   gh label create escape --repo <owner/repo> --color D93F0B --description "A bug a person found before a machine did" --force
   gh issue create --repo <owner/repo> --label escape --title "Escape: <what broke>" --body "$(printf '### What broke\n\n%s\n\n### Who noticed, and where\n\n%s\n\n### Should have been caught at\n\n%s\n\n### Fix\n\n%s\n' '<what they saw>' '<who, on what surface>' '<unit|corpus|ui-check|canary|review>' '<PR link, once open>')"
   ```

   The first line makes the label if the repository lacks it, and changes nothing if it has it. The stage is the first check that could have noticed: `unit` (a unit test), `corpus` (a fixture or corpus row), `ui-check` (a UI check), `canary` (a scheduled contract or health canary) or `review` (code review).

2. **The fix adds the check.** The pull request that fixes it adds the check that would now notice this break first, names it on a `Caught by:` line in its body (`gh ouro-pr` refuses a fix without one), and links the escape (`Fixes #n`). Leave the reported case as it was, so the shipped fix turns it green: that is the proof ([rule 4](keep-the-work-moving.md#the-rules)). If no check can notice it, the line says why: `Caught by: none, <reason>`.

3. **Ask it of every change, not only escapes.** Before you build or fix something, ask "How would a person first notice this broke?" and add the check that notices first.

## Where the record lives

An escape is a GitHub issue, not a log event: escapes cross repositories and need a link to their fix, and a log fades. The form is this repository's [`.github/ISSUE_TEMPLATE/escape.yml`](../.github/ISSUE_TEMPLATE/escape.yml), which every ourostack repository without its own `.github/ISSUE_TEMPLATE` folder offers; a repository with its own folder loses the organization's forms, so it copies `escape.yml` into its folder. The [escape rollup](../tools/escape-rollup/README.md) counts escapes across ourostack by stage and week every Monday, in its job summary.

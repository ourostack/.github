# gh, but looking again is free

GitHub doesn't count an answer of "unchanged" against the hourly allowance that all our agents share, but `gh` never asks "has this changed?". So a loop around `gh run view` pays 2 to 4 calls each time it looks, even when nothing has happened. On 27 December such loops were about two fifths of our REST calls, and the allowance ran out three hours in a row.

This goes in front of `gh` and asks that question for it. Scripts and habits stay as they are.

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
```

Run it again to update. To take it out: `rm ~/.local/bin/gh`. To skip it for one command: `GH_CACHE_OFF=1 gh ...`.

## What it does

- **It covers `gh run view`, `list` and `watch`, `gh workflow view` and `list`, and `gh api`** apart from GraphQL. It also [shows the closest open issues](#filing-an-issue-shows-the-closest-open-ones) when you file one. Every other command is the real `gh`, untouched.
- **GitHub is asked every time.** When it says "unchanged", you get the answer from last time. Answers that hold a short-lived link or token, such as a private file's `download_url`, aren't kept, because GitHub says "unchanged" after those have stopped working.
- **One exception:** for an agent, `gh run view --json` also asks which pull request a run belongs to, to print a tip about it. That answer is used again for 10 minutes.
- **It never stops you.** It has no limit or budget, and the only wait is up to 15 seconds for the list when you file an issue. If it can't start, plain `gh` runs instead.
- **Nothing stays running.** Its helper starts with `gh` and ends with it. The command you see is the real `gh`, with its own output, exit code and signals.
- **Answers are kept in `~/.cache/gh-cache`**, which only you can open, for a week or up to 300 MB. Each sign-in has its own. Your token isn't written there.
- **You may notice three things:** each command takes a little longer (0.1 to 0.5 seconds on a busy Mac), `gh api -i` shows `HTTP/1.1` instead of `HTTP/2.0`, and when GitHub can't be reached, `gh` says `EOF` instead of `error connecting to api.github.com`.

Searches, job logs and a repository's list of latest runs change or can't be compared, so most of those still count.

## Filing an issue shows the closest open ones

Agents file issues that an open one already covers, because nothing shows them that one. So `gh issue create --title ...` prints the five closest open issues with their links, and asks what's new about yours. Yours is filed either way. If one of the five covers your problem, comment there with whatever yours adds and close yours with `gh issue close <yours> --duplicate-of <that one>`.

- **It never stops a filing.** The list goes to the error stream before `gh` runs, so the new issue's link is still the last line, and `url=$(gh issue create ...)` still gets only the link.
- **It's something to read, not a verdict.** GitHub's search by meaning finds them, and most won't fit.
- **It looks across all of ourostack.** When fewer than three of the five are from the repository you're filing in, the next closest from there follow, up to three in all. In any other organization it looks only in that repository.
- **GitHub allows 10 of these searches a minute, and our agents share them.** When they're used up, or GitHub takes over 15 seconds, the issue is filed without a list.
- **It doesn't see** an issue filed through `gh api`, in the browser, by a command without `--title`, or with a flag before `create`. For no list on one command: `GH_CACHE_OFF=1 gh issue create ...`.

## What it saved

It writes a line for each call to GitHub, apart from the search for the closest issues: when, whether it counted, what was asked and the folder it was asked from. `gh ouro-pr watch` asks GitHub without `gh`, and adds a line here only for the calls that counted. For today, by folder:

```sh
cut -f2,5 ~/.cache/gh-cache/calls-$(date -u +%F).tsv | sort | uniq -c | sort -rn | head -20
```

`charged` counted, `free` was unchanged, `kept` never left this machine and `refused` means the allowance had run out, and that line also names the counter and when it's full again. These lines are kept for 14 days.

Tests: `bash tools/gh-cache/test/run.sh`.

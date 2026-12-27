# gh, but looking again is free

GitHub doesn't count an answer of "unchanged" against the hourly allowance that all our agents share, but `gh` never asks "has this changed?". So a loop around `gh run view` pays 2 to 4 calls each time it looks, even when nothing has happened. On 27 December such loops were about two fifths of our REST calls, and the allowance ran out three hours in a row.

This goes in front of `gh` and asks that question for it. Scripts and habits stay as they are.

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
```

Run it again to update. To take it out: `rm ~/.local/bin/gh`. To skip it for one command: `GH_CACHE_OFF=1 gh ...`.

## What it does

- **It covers `gh run view`, `list` and `watch`, `gh workflow view` and `list`, and `gh api`** apart from GraphQL. Every other command is the real `gh`, untouched.
- **GitHub is asked every time.** When it says "unchanged", you get the answer from last time. Answers that hold a short-lived link or token, such as a private file's `download_url`, aren't kept, because GitHub says "unchanged" after those have stopped working.
- **One exception:** for an agent, `gh run view --json` also asks which pull request a run belongs to, to print a tip about it. That answer is used again for 10 minutes.
- **It never stops you.** It has no limit, budget or wait. If it can't start, plain `gh` runs instead.
- **Nothing stays running.** Its helper starts with `gh` and ends with it. The command you see is the real `gh`, with its own output, exit code and signals.
- **Answers are kept in `~/.cache/gh-cache`**, which only you can open, for a week or up to 300 MB. Each sign-in has its own. Your token isn't written there.
- **You may notice three things:** each command takes a little longer (0.1 to 0.5 seconds on a busy Mac), `gh api -i` shows `HTTP/1.1` instead of `HTTP/2.0`, and when GitHub can't be reached, `gh` says `EOF` instead of `error connecting to api.github.com`.

Searches, job logs and a repository's list of latest runs change or can't be compared, so most of those still count.

## What it saved

It writes a line for each call to GitHub: when, whether it counted, what was asked and the folder it was asked from. `gh ouro-pr watch` asks GitHub without `gh`, and adds a line here only for the calls that counted. For today, by folder:

```sh
cut -f2,5 ~/.cache/gh-cache/calls-$(date -u +%F).tsv | sort | uniq -c | sort -rn | head -20
```

`charged` counted, `free` was unchanged, `kept` never left this machine and `refused` means the allowance had run out, and that line also names the counter and when it's full again. These lines are kept for 14 days.

Tests: `bash tools/gh-cache/test/run.sh`.

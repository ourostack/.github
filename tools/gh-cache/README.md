# gh, but looking again is free

GitHub doesn't count an answer of "unchanged" against the hourly allowance that all our agents share, but `gh` never asks "has this changed?". So a loop around `gh run view` pays 2 to 4 calls each time it looks, even when nothing has happened. On 27 December such loops were about two fifths of our REST calls, and the allowance ran out three hours in a row.

This goes in front of `gh` and asks that question for it. Scripts and habits stay as they are.

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
```

Run it once on each machine. After that, what's merged to `tools/gh-cache` on `main` arrives by itself within about 15 minutes. A machine that got `gh-cache` before 28 December 2026 needs it run once more to start that.

To see whether this machine is up to date, and whether `gh` here is this one:

```sh
~/.local/share/gh-cache/bin/gh-cache status
```

To take it out, run the same installer with `--uninstall` (`... | bash -s -- --uninstall`). To skip it for one command: `GH_CACHE_OFF=1 gh ...`.

## How it's found, and how it stays up to date

- **It's in `~/.local/share/gh-cache/bin`,** put first in `PATH` by a marked block in your zsh and bash startup files. Another program at `~/.local/bin/gh`, such as one that picks the account, is left alone, and `gh-cache` runs it as if it were `gh`.
- **A daemon has its own `PATH`,** which those files don't change. Run the status command from something the daemon starts. If `gh` there isn't this one, put `~/.local/share/gh-cache/bin` first in the daemon's `PATH` and restart it.
- **On a Mac, a LaunchAgent looks for a new version every 15 minutes** (`bot.ouro.gh-cache.update`). It uses `git`, so it takes nothing from the API allowance. A new version is used only once all of its files are there, so a failed update leaves the working one in place, and `status` says why it failed. The new version then sets itself up again, so a change to the startup files or the LaunchAgent arrives too; a changed LaunchAgent takes effect the next time you log in. On Linux, run `~/.local/share/gh-cache/bin/update` from cron.

## What it does

- **It covers `gh run view`, `list` and `watch`, `gh workflow view` and `list`, and `gh api`** apart from GraphQL. It also [shows the closest open issues](#filing-an-issue-shows-the-closest-open-ones) when you file one or rerun a failed workflow. Every other command is the real `gh`, untouched.
- **GitHub is asked every time.** When it says "unchanged", you get the answer from last time. Answers that hold a short-lived link or token, such as a private file's `download_url`, aren't kept, because GitHub says "unchanged" after those have stopped working.
- **One exception:** for an agent, `gh run view --json` also asks which pull request a run belongs to, to print a tip about it. That answer is used again for 10 minutes.
- **It never stops you.** It has no limit or budget. Finding issues can take up to 15 seconds when you file; after a rerun, reading the previous attempt and searching may also take time. If it can't start, plain `gh` runs instead.
- **Nothing of it stays running.** Its helper starts with `gh` and ends with it, and the updater runs for a moment and stops. The command you see is the real `gh`, with its own output, exit code and signals.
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

## After a rerun

After `gh run rerun` or an API request to rerun a workflow, the rerun starts first. When its previous attempt's failed steps and error lines can be read, the wrapper shows them and the closest open issues on stderr, with commands to add the run to an issue or file one. A refused or unavailable lookup says nothing; the rerun's output and exit status stay unchanged. `GH_CACHE_OFF=1` skips the notice. Interactive reruns without a run or job ID cannot be matched.

## What it saved

It writes a line for each call to GitHub, apart from the search for the closest issues: when, whether it counted, what was asked and the folder it was asked from. `gh ouro-pr watch` asks GitHub without `gh`, and adds a line here only for the calls that counted. For today, by folder:

```sh
cut -f2,5 ~/.cache/gh-cache/calls-$(date -u +%F).tsv | sort | uniq -c | sort -rn | head -20
```

`charged` counted, `free` was unchanged, `kept` never left this machine and `refused` means the allowance had run out, and that line also names the counter and when it's full again. These lines are kept for 14 days.

Tests: `bash tools/gh-cache/test/run.sh`.

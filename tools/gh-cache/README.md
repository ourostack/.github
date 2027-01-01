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
- **A Mac's updater that stopped is loaded again by `gh`.** When its last attempt is over two hours old, the next `gh` command looks, in the background, whether the LaunchAgent is loaded from this home folder, and loads it if it isn't. Nothing a script reads changes, and after one look the next is 10 minutes later. A sandboxed shell isn't allowed to load it, so there it's left to the next `gh` outside. If it can't be loaded, later commands say why on the error stream, only when that is a terminal. An updater that's loaded but still has no recent attempt at a second look, at least 10 minutes later, gets a terminal warning too. The first look stays quiet for a Mac that has just woken; a new attempt, sleep or reboot starts that grace period again. A Mac whose updater stopped before this arrived can't receive it, so run the installer there once.
- **To stop updates on purpose,** run `launchctl disable gui/$(id -u)/bot.ouro.gh-cache.update` and then `launchctl bootout` with the same name, because `gh` undoes a `bootout` alone. After two hours `gh` says on a terminal that they're turned off. To turn them on again, run `launchctl enable` with that name and then the installer.

## What it does

- **It covers `gh run view`, `list` and `watch`, `gh workflow view` and `list`, and `gh api`** apart from GraphQL. It also shows the closest open issues [when you file one](#filing-an-issue-shows-the-closest-open-ones) and [when you rerun a failed run](#a-rerun-shows-what-failed-and-where-to-report-it), says so [when you comment on an issue that still waits](#a-comment-on-a-waiting-issue-says-it-still-waits), and [what's safe to know when GitHub refuses your sign-in](#a-refused-sign-in-says-whats-safe-to-know). Every other command is the real `gh`, untouched except for [how it checks certificates on a Mac](#on-a-full-mac-gh-no-longer-waits-for-macos).
- **`gh run watch` looks once a minute.** It waits for the same run, prints less and ends with `gh`'s exit code. `gh`'s own watch looks again after 3 seconds, and each look makes three calls and one more for each unfinished job. A slower `--interval` is kept. Without `--exit-status` a run that failed still ends with 0, as with `gh`. If it can't read the run ten times in a row, for over 70 minutes, it says the run wasn't seen to finish and ends with 1. It names the jobs that didn't pass. For `gh`'s own: `GH_CACHE_OFF=1 gh run watch <run>`. To wait for several at once: `gh ouro-pr watch`. `run-watch.sh` also works by itself on Linux: `bash run-watch.sh "$(command -v gh)" run watch <run>`.
- **GitHub is asked every time.** When it says "unchanged", you get the answer from last time. Answers that hold a short-lived link or token, such as a private file's `download_url`, aren't kept, because GitHub says "unchanged" after those have stopped working.
- **One exception:** for an agent, `gh run view --json` also asks which pull request a run belongs to, to print a tip about it. That answer is used again for 10 minutes.
- **It never stops you.** It has no limit or budget. `gh run watch` waits as long as the run takes, and the only other waits are up to 15 seconds for the list when you file an issue, up to 20 after a rerun has started, up to 10 after a comment on an issue is posted, and up to 15 after `gh auth status` has failed. If it can't start, plain `gh` runs instead.
- **A filtered `gh api` failure has no answer.** With `--jq` or `--template`, output is held until the command ends and discarded if it fails, so a GitHub error body can't be mistaken for a filtered answer. This includes partial output from a failed paginated command. The error stream and exit code stay as `gh` gave them. Without a filter, or with `-i`/`--include` or `--verbose`, output is unchanged. This applies with `GH_CACHE_OFF=1` too; it can't help a command that finds a different `gh` first.
- **Nothing of it stays running.** Its helper starts with `gh` and ends with it, and the updater runs for a moment and stops. For filtered `gh api`, `gh auth status`, a rerun and a new comment on an issue a small program starts `gh`, passes signals on and ends the way it did.
- **Answers are kept in `~/.cache/gh-cache`**, which only you can open, for a week or up to 300 MB. Each sign-in has its own. Your token isn't written there.
- **You may notice three things:** each command takes a little longer (0.1 to 0.5 seconds on a busy Mac), `gh api -i` shows `HTTP/1.1` instead of `HTTP/2.0`, and when GitHub can't be reached, `gh` says `EOF` instead of `error connecting to api.github.com`.

Searches, job logs and a repository's list of latest runs change or can't be compared, so most of those still count. [`gh-cache read`](#reading-a-long-list) does keep job logs.

## Reading a long list

`gh` starts a new process for each address, which can take many seconds on a busy Mac. `gh-cache read` starts it once, to learn how it asks and as whom, and then reads the whole list itself:

```sh
gh-cache read --paginate -o answers.jsonl addresses.txt
jq -r '.address as $a | .answer.jobs[]? | [$a, .name, .conclusion] | @tsv' answers.jsonl
```

If your shell doesn't find it, it's `~/.local/share/gh-cache/bin/gh-cache`.

- **The list has one API address on each line,** with or without `https://api.github.com/` in front. Without a file, it's read from standard input.
- **Each answer is one line of JSON:** `{"address": "<as you wrote it>", "status": 200, "answer": ...}`, in the order GitHub gives them. A job's log is a string. An address that isn't there has its own line too, with `"status": 404`.
- **`--paginate` reads the further pages** and joins them into one answer, asking for 100 to a page unless the address says otherwise, as `gh` does. Without it, an answer that has more says so with `"next"`.
- **`-o <file>` adds to that file,** and doesn't ask again for what it already has with status 200. So after a stop, the same command goes on. An older answer stays until there's a newer one, and two runs can add to one file. To ask for everything anew, give it a new file. Without `-o`, the answers go to standard output.
- **It ends with 1 when some addresses weren't read.** It says why, puts them all in a file and prints the command that goes on. When one of GitHub's two REST counters has run out, it still reads what's on the other.
- **It shares its answers with `gh api`,** and each call gets the same line in the log below. Reading the same list again asks GitHub "has this changed?", which is free. A finished job's log can't change, so a kept one isn't asked for at all.
- **Kept answers belong to one sign-in.** When `gh` renews a short-lived sign-in, which ours needs every 8 hours, the next read of the same list counts again, logs included.
- **It has no limit or budget.** When GitHub itself asks for a pause, it waits that long and goes on. A break in the network of up to 15 seconds is waited out. When one kind of address gives only errors, in one repository or everywhere, it reads the others and tries that kind again every few seconds. It leaves the rest unread only when going on can't help: GitHub refuses the sign-in, can't be reached, still gives only errors for one kind when the others are done and at least half a minute has passed, or has asked for ten pauses in a row and answered nothing in between. If nearly every address of one kind in a repository always fails, it can miss the few that work; the command it prints asks for those that failed last.

## Reading the jobs of many runs

```sh
gh-cache jobs runs.txt > jobs.jsonl
```

This reads the jobs of 100 runs for about 2 points of the GraphQL allowance. One at a time through REST, that's 100 calls. `runs.txt` has a run's link or API address on each line, from as many repositories as you like; without a file it reads the list from its input. Every run becomes one line of output:

```json
{"address": "<your line>", "repository": "<owner>/<repo>", "run": 123, "jobs": [{"id": 456, "html_url": "…", "name": "build", "status": "completed", "conclusion": "failure", "started_at": "…", "completed_at": "…"}]}
```

`--steps` adds each job's steps, for about one more point per 100 jobs. Other fields, such as the runner's name, are only in REST, so use `gh-cache read` for those. Nothing is kept: reading the same runs again costs the same again.

A run GraphQL can't give in full is read through REST, and it says how many were. Those are runs that were run again, have two jobs of the same name or have more than 100 jobs. If some can't be read, it names them and ends with 1.

When `gh` has read the jobs of 10 different runs from one folder within ten minutes, it says so on its error output and names this command, once an hour.

## Filing an issue shows the closest open ones

Agents file issues that an open one already covers, because nothing shows them that one. So `gh issue create --title ...` prints the five closest open issues with their links, and asks what's new about yours. Yours is filed either way. If one of the five covers your problem, comment there with whatever yours adds and close yours with `gh issue close <yours> --duplicate-of <that one>`.

- **It never stops a filing.** The list goes to the error stream before `gh` runs, so the new issue's link is still the last line, and `url=$(gh issue create ...)` still gets only the link.
- **It says so when an issue wasn't filed.** While GitHub blocks our account from posting, `gh issue create` can print no link and still exit 0. With a title and a body given, that now prints `NOT FILED` and exits 1.
- **It's something to read, not a verdict.** GitHub's search by meaning finds them, and most won't fit.
- **It looks across all of ourostack.** When fewer than three of the five are from the repository you're filing in, the next closest from there follow, up to three in all. In any other organization it looks only in that repository.
- **GitHub allows 10 of these searches a minute, and our agents share them.** When they're used up, or GitHub takes over 15 seconds, the issue is filed without a list.
- **It doesn't see** an issue filed through `gh api`, in the browser, or by a command without `--title`. For no list on one command: `GH_CACHE_OFF=1 gh issue create ...`.

## A rerun shows what failed and where to report it

Agents rerun a run that failed through no fault of their change, and nobody else hears, so the next agent meets the same fault. `gh run rerun <run>` and `gh api` calls to `rerun` and `rerun-failed-jobs` start the rerun, then print what failed last time, the open issues closest to it, and the commands to add the run to one or file a new one. It goes to the error stream, so the rerun's own output and exit code stay as they were.

- **For a job that ran out of time, it names the step that used the time up**, by comparing each step with the last run that passed before it. GitHub marks only the step that was running at the end, and then fails the job that waits for the others.
- **It says nothing** when nothing had failed, when GitHub refuses one of its questions or takes over 20 seconds, or when `gh run rerun` is given no run and asks you to pick one. For no notice on one command: `GH_CACHE_OFF=1 gh run rerun ...`.

## A comment on a waiting issue says it still waits

Nobody starts on an issue with the `waiting` label. On 1 January 2027 an agent posted the result an issue was waiting for, and the label stayed on because nothing told the agent about it. So after `gh issue comment`, or a POST through `gh api` to an issue's `comments`, `gh` now says so on the error stream when the issue is open and still marked `waiting`, with the command that ends the wait and how to set a new one.

- **It never stops a comment.** The comment goes first, and its output and exit code stay `gh`'s own. The command ends up to 10 seconds later, which counts towards a time limit of your own. A command that joins both streams with `2>&1` gets the note after `gh`'s output, so its last line is no longer the comment's link.
- **It costs one REST call for each comment,** two when the issue has moved, and none when the note couldn't apply: the comment has a `Look again by:` line of its own, it's a claim or a release, the address is a pull request's, or the error stream goes to `/dev/null`. A pull request given by its number alone does cost the call.
- **A comment piped in isn't read,** because it's `gh`'s to read. The note then adds that there's nothing to do if the comment already gives a time. A heredoc that the shell keeps in a file is read.
- **When another label holds the issue too,** such as `blocked`, it says so and names no command that takes a label off.
- **It says nothing** when GitHub refuses the question or takes over 10 seconds, when the issue or its repository has moved, or on another host than github.com. An SSH alias counts as github.com when its name starts with `github.com-`. For no note on one command: `GH_CACHE_OFF=1 gh issue comment ...`.
- **Without Python, such as on Windows,** run `gh api repos/<owner>/<repo>/issues/<number> --jq "<the text of waiting.jq>"` after the comment. It prints the same note or nothing. The top of [`waiting.jq`](waiting.jq) says what the caller decides and how to pass the text from Windows PowerShell 5.1.

## A refused sign-in says what's safe to know

When GitHub refuses a sign-in, `gh` calls its token invalid and suggests signing in again. Agents want to know why, so they open `hosts.yml` to see when it was written, when it runs out and which kind it is. That file also holds the tokens, and filters miss some: on 29 December 2026, 13 sessions on one Mac printed theirs. All of them had read what `gh auth status` said in an earlier step. So that's where it now says those three things, and why to leave the file closed and the sign-in alone while somebody may be repairing it:

```
GitHub refused a sign-in (401). What's safe to know about it:
someone, the one gh uses now
  Kind: a short-lived access token, and a refresh token gh renews it with (`refreshable_oauth_token`).
  Written: hosts.yml last changed 2026-12-29 09:02Z (31 minutes ago).
  Runs out: access token 2026-12-29 17:02Z (in 7 hours), refresh token 2027-06-29 09:02Z (in 181 days).
  So running out isn't why GitHub refuses it.
```

- **It picks what it shows by name,** from `gh auth status --json hosts`, which leaves the tokens out. It never opens `hosts.yml`, and dates are written out again from what was read as a date, so a token in the wrong place can't get through.
- **`gh run view`, `list` and `watch`, `gh workflow view` and `list`, and `gh api` say it in fewer lines** and point to `gh auth status`. That comes just before `gh`'s own error, when GitHub's first answer is "Bad credentials" and you gave no `Authorization` header yourself.
- **It goes to the error stream.** `gh`'s output, exit code and signals stay as they were, and nothing is stopped: `gh auth login`, `refresh` and `logout` work as before. A failed `gh auth status` ends up to 15 seconds later, which counts towards a time limit of your own.
- **It says nothing** when the sign-in works, when GitHub can't be reached, or for `gh auth status --json`. After `gh pr`, `gh issue` and `gh api graphql` there's only `gh`'s own error. For nothing on one command: `GH_CACHE_OFF=1 gh auth status`.
- **It can't help an agent that opens the file in the same command as its first `gh auth status`.** Only the file itself could.

## On a full Mac, gh no longer waits for macOS

On a Mac, `gh` asks macOS to check GitHub's certificate and gives up after 10 seconds. On a full Mac that isn't enough: on 30 December 2026, with a load of about 620, 9 of 20 reads failed with `net/http: TLS handshake timeout`. So `gh-cache` sets `SSL_CERT_FILE=/etc/ssl/cert.pem` for the real `gh`, which then checks the certificate itself, against the list macOS ships. In the same minutes, 0 of 20 failed that way.

- **Only where that list is all `gh` needs.** Every 15 minutes the updater checks whether this Mac trusts or distrusts any certificate besides Apple's own, as one does whose company inspects traffic, and whether the real `gh` reaches GitHub with the list alone. If either says no, `gh` leaves the check to macOS as before. Without a network, or when the updater has stopped, the last answer counts for two hours.
- **A setting of yours stays.** If `SSL_CERT_FILE` or `SSL_CERT_DIR` is set, `gh-cache` changes nothing, so `SSL_CERT_FILE= gh ...` leaves the check to macOS for one command. `GH_CACHE_OFF=1` does too.
- **What `gh` starts gets it as well,** such as `git`, an extension or a hook. A program that doesn't know the setting ignores it, and so does an older `gh`, which then waits for macOS as before.
- **It can't help with a server that sends an incomplete certificate chain.** macOS looks up the missing part, and `gh` on its own refuses the connection. GitHub sends all of it. For a GitHub Enterprise server that doesn't, use `SSL_CERT_FILE= gh ...`.
- **To see what this Mac does:** `cat ~/.local/share/gh-cache/state/certificates` prints the list's name when `gh` is told to use it. If there's no such file, or it's over two hours old, macOS does the check.

## What it saved

It writes a line for each call to GitHub through the cache, `gh-cache read` included, apart from what it asks to find the closest issues, say what failed before a rerun or see whether an issue still waits: when, whether it counted, what was asked and the folder it was asked from. Every other `gh` command gets one `invoked` line before it starts, with its first two words, the folder and, for `gh api graphql`, the query's name when the command gives the query itself and it starts with that name, not with a fragment. It leaves out values: a word it doesn't know is written as `other`. Such a line says a command was started, not what it cost. `gh ouro-pr watch` asks GitHub without `gh`, and adds a line here only for the calls that counted. For today, by folder:

```sh
cut -f2,5 ~/.cache/gh-cache/calls-$(date -u +%F).tsv | sort | uniq -c | sort -rn | head -20
```

`charged` counted, `free` was unchanged, `kept` was answered on this machine and `refused` means the allowance had run out, and that line also names the counter and when it's full again. `invoked` is not a charge count. These lines are kept for 14 days.

For a shareable summary of the observed REST calls on one UTC date:

```sh
gh-cache totals 2026-01-01
```

Each output line is JSON with only an `hour` and an `observed_rest` count of lines marked `charged`. Hours without a charged line are omitted, not asserted to be zero. GraphQL, free, kept, refused and invoked lines are excluded. A missing, unreadable or incomplete log fails rather than reporting zero. The log can include different sign-ins and counters and still misses calls that bypass the cache, including direct clients and some `gh` commands; these counts do not measure all calls on a machine or establish which machine used the most. No totals are shared automatically.

## When a Python crashes

macOS's crash report gives a process id and a time, and every script of ours is just "Python" there. Each helper is written down with its process id, so you can tell whether it was one:

```sh
awk -F'\t' -v id=<process id> '$2 == id' ~/.cache/gh-cache/helpers-*.tsv
```

- **A line from when the process started (UTC), or a few seconds after on a busy machine:** it was this helper. The line has the time, the helper's process id, `gh`'s, which of the two wrote it and the folder `gh` ran in. There are normally two lines. Process ids are used again, so a line from another time is another process.
- **No such line, but other helpers have lines from just before and just after:** it was probably something else, but this can't prove it. A `gh` that ran with another `HOME` or with `XDG_CACHE_HOME` set wrote its lines there instead (`gh-cache` in that cache folder), and a disk that was full for a moment loses single lines.
- **No lines from around then at all:** you can't tell. The disk may have been full, or this machine's version may be older than these lines.

They are kept for 14 days.

Tests: `bash tools/gh-cache/test/run.sh`.

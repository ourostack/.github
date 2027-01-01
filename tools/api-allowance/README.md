# What's left of our GitHub API allowance

All our agents share one GitHub account. When its allowance runs out, GitHub refuses everybody's calls until it's full again, which takes up to an hour. The refusal says "API rate limit exceeded".

To see what's left, when it comes back and what on your machine is using it:

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/api-allowance/allowance.sh | bash
```

It reads and changes nothing, and it works while calls are being refused. It watches your machine for 20 seconds; `| bash -s -- --seconds 60` makes that 60, and `0` skips it.

**Don't go by `gh api rate_limit`.** GitHub keeps two counters for REST calls, and that command shows only one. It has looked healthy while every call to our repositories was refused.

## If it has run out

- **Wait for the time it shows, then try again.** A refused check hasn't checked anything, so say it couldn't look. Never read a refusal as "nothing to do" or "it's down".
- **Try the other kind of call if you can't wait.** REST and GraphQL run out separately. `gh pr view` uses GraphQL, and most `gh api` calls use REST.
- **Read public files without the API**, at `https://raw.githubusercontent.com/<owner>/<repo>/main/<path>`.

## Waiting without asking again and again

```sh
gh ouro-pr watch <pull request or run>...
```

It ends when one pull request has merged, one run has passed or one of them needs you, and says which. Give it several numbers or links at once, and add `--all` to wait for every one; one that needs you, such as a failed run, still ends it. It prints little while it waits, so run it in the background, or add `--for 30` to stop after 30 minutes. Everything is looked at every 30 seconds. All the waits on one Mac with the same sign-in share one answer about their pull requests, which costs 3 GraphQL points for 100 of them, about 100 times an hour, however many wait. One more point goes on a pull request when it changes in a way that may need somebody. Nearly all looks at runs are free, because GitHub doesn't charge for an answer of "unchanged". A wait uses none of the 100 event subscriptions an account can have. When `watch.sh` changes on main, waits that are already running take up the new one after about half an hour. Those started before this arrived, on 28 December 2026, can't, and keep the old way until they end.

A look starts `curl` and a `sleep`, not `gh`, and doesn't read the keychain. The watch keeps your sign-in in its own memory, and asks `gh` for it again as soon as the keychain or `gh`'s settings change, when GitHub refuses it, and every 10 minutes. The sign-in is never written to a file or put on a command line.

On your own pull requests add `--comments`, and the wait also ends within about two minutes of a new comment or review, so advice reaches you while you wait. It prints the link and the command that goes on from there. A new wait pays for at least three reads of each pull request, and after that a read that finds nothing new is free.

Don't write a loop around `gh pr view`, `gh pr checks` or `gh run view`: each pass is charged. Don't wait with `gh run watch` either: 3 seconds after each look it looks again, and a look is three calls plus one for each job that hasn't finished. With five such jobs that's roughly 100 a minute. With [`gh-cache`](../gh-cache/README.md), unchanged answers to `gh run view` and `gh run watch` are free, and changed ones still count.

## Making the reads you already have cheaper

`tools/gh-cache` sits in front of `gh` and asks GitHub "has this changed?" for each run, job or `gh api` read, which is free while the answer is no. Loops get cheaper with nothing rewritten. [How to install it and see what it saved](../gh-cache/README.md).

## Reading a lot of runs, jobs or logs

**For the jobs of more than a few runs, use `gh-cache jobs`.** It reads 100 runs for about 2 points, where a loop or `gh-cache read` takes 100 calls. On 31 December 2026, loops over runs' jobs were the biggest single use of the allowance:

```sh
gh-cache jobs runs.txt > jobs.jsonl
```

`runs.txt` has a run's link on each line, and `--steps` adds the steps. [What comes out](../gh-cache/README.md#reading-the-jobs-of-many-runs).

**For more than about ten other addresses, use `gh-cache read` instead of a loop around `gh` or a downloader of your own:**

```sh
gh-cache read --paginate -o answers.jsonl addresses.txt
```

`addresses.txt` has one address on each line, such as `repos/<owner>/<repo>/pulls/<number>/files?per_page=100` or `repos/<owner>/<repo>/actions/jobs/<id>/logs`. All of them are read by one process, over eight connections that stay open. The answers are kept, so the next agent on this Mac that reads the same addresses pays almost nothing, until `gh` renews its sign-in (ours does every 8 hours): then they count once more. If the allowance runs out, it says what it didn't read, and the same command goes on from there. [What comes out, and how to use it](../gh-cache/README.md#reading-a-long-list).

For a few addresses, `gh` itself is fine. However many there are, read logs only for the jobs that failed.

- **Keep what can't change.** Add `--cache 24h` to a `gh api` call for a finished run, its jobs or a log, and running your script again costs nothing: `gh api --cache 24h repos/<owner>/<repo>/actions/jobs/<id>/logs`. Leave it off anything still running, because the answer would stay as it was.
- **Ask for fields.** `gh run view <id> --json status,jobs` takes 2 or 3 calls. Without `--json` it also reads every job's notes: 40 calls on one of Desk's runs, and over 200 on a bigger one.

Tests: `bash tools/api-allowance/test/run.sh`.

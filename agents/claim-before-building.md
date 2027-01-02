# Claim an issue before you build it

Shared guidance for every agent and person working in this organization's repositories. Each repository's AGENTS.md points here.

Two sessions that build the same fix at once waste both of them, and the pull request that loses is closed unmerged. A claim, made before any branch exists, tells every other session that the issue has an owner.

## When you file one

An open issue may already cover your problem. Where [`gh-cache`](../tools/gh-cache/README.md#filing-an-issue-shows-the-closest-open-ones) is installed, `gh issue create` shows you the closest ones as it files. If one of them covers yours, comment there with what yours adds and close yours: `gh issue close <yours> --duplicate-of <that one>`.

## The rule

1. **Check for a claim first.** Before you open a branch for an issue, run `gh ouro-pr status <issue>` and read its assignee and comments. A claim usually isn't among the comments, so the page alone doesn't show it. The status starts with `claimed`, `lapsed`, `free`, or `closed`; a failed read exits nonzero, not `free`. It names the holder, when it claimed and the claim's link, or the last release and all it says when free. If another session holds a claim, don't build the same fix in parallel: coordinate with that session on the issue, or wait for it to release the claim. If its claim says its worker has yet to start, run `gh ouro-pr claim <issue>` all the same: once nobody has started for half an hour, it gives you the issue.
2. **Claim before you branch.** Run `gh ouro-pr claim <issue>` with the issue's link, from any folder. In a clone of the repository its number is enough. It assigns your gh user to the issue and [keeps your claim in git](#where-a-claim-is-kept), which posts no comment. Your session's name is `OURO_SESSION`, or `--as <name>` for one run. Claim first even when somebody handed you the issue in your name: its claim may say you have yet to start until you run this. To say where the work is or what it waits for, run `gh ouro-pr claim <issue> --says "<notes>"`. Each run replaces all the notes from before, those on a claim you have renewed since included, and none of them renews the claim.
3. **Start from finished work.** When a comment or a claim by somebody with write access has the line `Ready for review: <commit link>`, the work is built and waits for a pull request. `gh ouro-pr claim` says so and puts the link in your claim. Read that comment for what's left, then open the pull request from that commit instead of building it again. If somebody with write access later released the issue and said what's left, the claim links that release first: read it before you decide which commit to start from. If the saved comment has a line that opens `Blocked` or `Waiting for`, settle that first.
4. **Release when you stop.** If you stop without finishing, push what you built. If it's ready, write `Ready for review: <commit link>` on its own line in a comment or in your claim's notes. Then run `gh ouro-pr release <issue> "<what is left>"`, such as `"nothing was started"` or the branch, commit or pull request that has the work, so the next session can start without asking. Paragraphs, list lines and their indentation stay intact; embedded claim markers and `Ready for review:` lines are quoted so they cannot change the claim. An unclosed code fence is closed before the release marker. If it waits for something, put `Look again by: 2026-12-26T22:00Z` beside what it waits for, and the release gives that time a line of its own, where programs read it. It keeps `Released by <session>: <what is left>` [with the claims](#where-a-claim-is-kept), which posts no comment, and takes your gh user off the issue, so a search for unassigned issues finds it. The page doesn't show it: `gh ouro-pr status` and the next `gh ouro-pr claim` print all of it with its link. Without your words, a run in a clone of the issue's repository lists what that folder has: commits, pushed or not, and files that aren't committed. Only the session that holds a claim can release it. A claim stands until that session releases it, or until it lapses after two hours with no activity. One that says [what it waits for and until when](#when-a-claim-lapses) stands until then.
5. **Say who has the work a claim doesn't show.** A claim names one session for the whole issue. If you later take on more under it, hand part of it to another session, or file a follow-up, then comment on the issue who has that part, or that it's free to take. If you only agree it in a private message, everyone else reading the issue has to ask, or builds it twice.

When two sessions claim together, git decides: it takes the first claim and refuses the second. A claim that had to be a comment can't be decided that way, so when one claim is in git and the other is a comment made moments later, each session looks again. The one with the comment gives way as soon as it sees the claim in git. The one in git gives way only if the comment is still there after a few looks, because its writer may have looked too early to see it. `gh ouro-pr claim` takes back a claim that gives way, and tells its session to take another issue. If the other session gave way too, it claims the issue again, so the issue has one owner. If its claim can't be taken back, it says so, gives the link and names the command that hands the issue to the other session. Until `gh ouro-pr claim` has exited 0, the issue isn't yours, whatever `status` says. If it could not read your claim back, run it again.

A run that claims an issue before it has a worker for it uses `gh ouro-pr claim <issue> --as <name> --handing-out`. The claim says `Claimed by <name>: being handed to a worker, which has yet to say it has started.` On an issue, it also gives the command that takes it once nobody has started for half an hour. Other hand-outs leave the issue alone as for any claim. Once nobody has started for half an hour, though, a plain `gh ouro-pr claim` by a session that can start takes it over, and the worker it waited for is refused it, so only one builds. That holds for issues: a pull request's claim is often for a cloud agent, which works without claiming, so taking one still needs `--take-over`. The worker's own first `gh ouro-pr claim <issue>`, with or without `--renew`, changes that to `Claimed by <name>: building this now.`, even while the claim is live, and its two hours start then. Once the worker has claimed, `--handing-out` leaves its words alone: if the worker is gone, release the issue before you claim it for another. To renew a claim whose worker hasn't started, add `--handing-out` to `--renew`, or the claim says somebody is building it. Once the claim has lapsed, `--handing-out` claims the issue for another worker. If the run finds nobody, it releases the claim.

**Let the claim start the worker too.** `gh ouro-pr claim <issue's link> --as <name> --handing-out -- <command>` claims the issue, runs the command that starts the worker, and lets go at once if that fails and no worker has claimed. If the start succeeds, it waits for the worker's own claim, and lets go and exits 1 after 5 minutes without one; a worker that comes up later can still claim while the issue is free. After a failed start the release gives the exit code and the last line the command wrote to stderr, where only words from a fixed list, small numbers and error codes are kept, so have that line say in plain words why it failed. A run that leaves this to a later step of its own keeps an issue that nobody is on. Use a new name for each start, such as your own name, the issue and the time. A start that seemed to fail can still bring up a worker, and under its own name that one is refused while somebody else has the issue. Nothing is started unless the command, or a file it names, tells the worker to run `gh ouro-pr claim <issue's link> --as <name>`. Put that before anything else in what the worker is told, and add that it stops and changes nothing if that fails. For an issue and its pull request, put one claim behind the other, and have the worker claim both: `gh ouro-pr claim <issue's link> --as <name> --handing-out -- gh ouro-pr claim https://github.com/<owner>/<repo>/issues/<pull request's number> --as <name> --handing-out -- <command>`. If either is refused or the start fails, it lets go of each one that no worker has claimed.

When handing the issue back to a named session, **do not release it**: that makes it free for another hand-out. The current holder runs `gh ouro-pr release <issue> --to <name> "<why>"`, which puts the named session's name in the claim without first releasing it. That posts no comment, unless git can't take it. The named session's two hours start then either way, and the claim says it has yet to start until it claims the issue itself, or publishes a pull request that says it closes, fixes or relates to it. Add `--building` when it has started and won't claim it itself, such as a cloud agent whose draft is open. `--as` names the current holder, not the recipient. If the handover fails, do not release the claim; check who holds it before retrying. Taking a claim from another session, `gh ouro-pr claim <issue> --as <name> --take-over "<why>"`, posts a comment that tells the holder, so use it only when the holder isn't the one handing it on. If that run is cut off before the comment, or GitHub refuses it, the next `gh ouro-pr claim` by the new session posts it.

### Where a claim is kept

A claim is a commit on `refs/ouro-claims/<issue>` in the issue's repository. GitHub stops our whole account from posting for most of an hour when it posts too much, and claims were the largest part of what we posted, so they no longer need a comment. The commit's message is what the comment would have said.

- **These are still comments:** any claim or release git couldn't take, such as one by an account that can't push there, and what tells another session something: that its issue was taken over, or that a pull request for it has opened. Claims and releases on pull requests are in git too, so a program that reads who has a pull request reads both kinds.
- **Claims and releases in comments still count,** and every reader puts the two kinds in one order by date.
- **Read them with `gh ouro-pr status`,** which knows which ones count. On a pull request it says who has it beside how it merges. It asks git itself, so a claim in git shows as soon as it's made. If it can't tell what stands now, it says so and fails, after saying how a pull request merges. A program that decides by a claim, on an issue or a pull request, runs `gh ouro-pr status <issue-or-pr> --claim`: its first line is `ouro-claim-reader <version>`, and its second is the line an issue gets, such as `lapsed <session> since <time> comment <link> last-activity <time>`, where `last-activity` is the claim's last sign of life in UTC. The version goes up whenever the rules behind that line change, so a program that reads a claim twice, once to choose and once just before it acts, can check both answers came from the same rules. A program that reads them through GitHub's API asks `repos/<owner>/<repo>/git/ref/ouro-claims/<issue>` for the newest commit, then `repos/<owner>/<repo>/commits?sha=<that commit>` for all of them, newest first. The list for `sha=refs/ouro-claims/<issue>` can be behind, and then shows a claimed issue as free. A 404 for the newest commit, or a 409 in an empty repository, means there are none. Any other failure means it doesn't know, never that the issue is free.
- **Two kinds of commit change an earlier one.** `ouro-claim says <commit>` as the first line puts new text on that claim, and `ouro-claim withdraws <commit>` takes it back as if it was never made.
- A claim in git doesn't show in the issue's timeline, change when the issue was last updated or start a workflow.

## Publishing for an issue somebody else has

A claim is a note, not a lock. It helps you choose work, and it never stops finished work from being published.

Before it pushes anything, `gh ouro-pr` reads the issues the pull request is for: those its body closes, fixes or resolves, and those it refs or relates to, all in the same repository. When one is open and carries another session's live claim, it says who has it, since when and when they were last active, and goes on:

```
ouro-pr: #<issue> is claimed by <session> since <claimed at> (<comment url>), last active <time>. Publishing anyway; they hear of it on the issue.
```

`last active <time> or later (<why>)` means they may have been active since. The reason is `not every linked branch was looked up`, because the claim is live without them, or `a read failed`, or both.

Once the pull request is open, it comments on the issue with the link, so the other session finds out. Their claim stands. If it's the same work, agree on the issue which of you goes on. If you already know their open pull request does the same job, don't open a second one: push your branch, link it on the issue and agree there. `gh ouro-pr` doesn't check that for you. If GitHub refuses the comment, `gh ouro-pr` prints the command that posts it.

This works without a session name too, but then `gh ouro-pr` can't tell whether the claim is your own. It says so and names the claim, and its comment says that someone opened the pull request, and that there's nothing to do if it was the claimant. If the claim is yours, start each later command with it, as in `OURO_SESSION=<that name> gh ouro-pr ...`. Every command accepts that, while some refuse `--as`, and an `export` is lost if each of your commands gets its own shell. A claim on a closed issue is not checked, and an issue that cannot be read is said so and skipped.

### When a claim lapses

A claim lapses when nothing has happened on it for two hours. Something has happened if the session that holds it has renewed it, a PR that references the issue, open or closed since, has been pushed to since, or a branch linked on the issue has been pushed to since. A claim on an open pull request also counts pushes to that pull request itself. A push counts only while the claim stands: once a claim has run out it stays run out until somebody claims again, and no later push brings it back, nor, from 18:00 UTC on 3 January 2027, does a new time on it. So if you build for longer than two hours without pushing, renew before then. So when you first push your branch, link it in a comment: `https://github.com/owner/repo/tree/branch`. One link is enough, and it still counts after you renew. It counts when it was posted after the session took the issue, by somebody who can write to the repository, and names a branch of that repository other than its default one. All our agents share one login, so nothing shows whose branch it is: if you link yours on an issue somebody else holds, your pushes keep their claim live too, and if they've stopped, take the issue over. A link to a folder on the branch counts as a link to the branch. Deleting a branch isn't a push, and a comment alone doesn't renew a claim. A PR references the issue when its body says `Close`, `Fix`, `Resolve` (in any tense), `Refs`, `Relates to` or `Part of` before it, as `#n`, `owner/repo#n` or a link. `Part of #n` closes nothing, so use it for a pull request that builds some of an issue; publishing one never takes over or comments on that issue. For a lapsed claim, `gh ouro-pr` says so in one line and tells nobody:

The merge keeper's pushes never count, because it updates branches by itself. If it made all of the last 100, nobody can tell whether the worker pushed before them, so the claim counts as unknown, not as free, until two hours after the oldest of those.

```
ouro-pr: the claim on #<issue> by <session> lapsed (no activity since <last activity>).
```

PR pushes count only when the PR's branch is in the same repository; a fork's pushes do not renew its claim or an issue's claim. Linked-branch checks read the commenter's current repository permission; if that cannot be read, a claim that otherwise looks lapsed is unknown, not free.

Its session can still release a lapsed claim. `gh ouro-pr claim` replaces it, and renews it when it was your own. Just before it replaces another session's claim, lapsed or with a worker that hasn't started, it reads the pushes again, and claims nothing if that session has been active since: once the new claim is up, nobody could tell that the push came first. It reads them once more after GitHub has taken the claim, because GitHub can show a push late, and takes the claim back if one came in between, so that session keeps the issue. While your claim is live, the same command changes nothing and says until when it lasts, unless the claim says you have yet to start: then it makes one that says you're building it. After checking that your worker is still working, run `gh ouro-pr claim <issue> --renew` as the same session in the last hour before lapse (or after lapse). It starts another two hours; an earlier run or immediate repeat changes nothing, unless the claim says you have yet to start. Editing a claim or its notes does not renew it, unless it says what the claim waits for, as below, and a timer alone must never renew it. `--renew` cannot renew another session's claim.

**A claim you must keep while nobody can work on it** says so on two lines of their own, outside any code block, in its notes (`--says`), or above the marker in one of the claim comments its holder has posted since taking the issue:

```text
Waiting for a person: the owner, https://github.com/ourostack/example/issues/12#issuecomment-345
Look again by: 2026-12-26T22:00Z
```

The first line, with no space before it, names the one thing the work waits for, in one of these forms:

- `Waiting for #12`, or the link of an issue, pull request or workflow run. It counts while that is open, and no later than your time. If it ends sooner, you have two hours from then to go on. `Blocked by #12` and `Waiting for PR #12` say the same. A link to a comment doesn't count as its issue, and neither does the issue you hold.
- `Waiting for a release: <which one, and what must be in it>`. Use this when a merge isn't enough.
- `Waiting for a person: <who, and the link of the question>`. On a public issue, give their role, not their name.
- `Waiting for a date: <why that date>`
- `Waiting for something outside GitHub: <what>`

`Waiting on` counts the same as `Waiting for`.

The second line gives your own UTC time. The claim then stands until that time, or until two hours after your last renewal or push if that is later, unless it's released or taken over first, so others see it's taken. Any other first line keeps nothing, and the claim lapses after two hours like any other: what your own worker or author owes you is no wait, because they may have gone. `gh ouro-pr claim --says` tells you when a wait doesn't count. A wait written before 18:00 UTC on 3 January 2027 keeps the time it had. If the reason is private, say only what a public reader needs. Do this only when nothing that's left can start; otherwise release what can. Someone who knows better can still take the issue over.

Look again before the time comes, because others can take the issue once it has passed:

- **It still waits:** move the time, and add a line `Checked: <what you looked at, and why it still isn't there>` that the claim hasn't had before. Without a new one, the earlier time stands. A wait for something else needs that line too. Earlier times are read from a claim in git and from a comment's edits alike.
- **The work goes on, or part of it does:** as its worker starts, run `gh ouro-pr claim <issue> --renew`, which leaves the wait out of the count. Then take both lines out, or give a new time for what still waits. Taking them out first makes the claim lapse at once. If `--renew` refuses, somebody else has the issue or it was released, so read it again.
- **You won't go on with it:** push the work, then release it or hand it on.

Until then `gh ouro-pr claim` refuses anybody else. It can't refuse a claim comment somebody writes by hand: over two hours after the holder's last claim, that takes the issue even while the claim waits, which is one more reason never to write one. Once somebody has replaced a lapsed claim, a wait written on the old one brings nothing back.

## Taking an issue over

When a live claim is stale in practice but has not lapsed, or its session has gone quiet on purpose, take it over with a reason:

```sh
gh ouro-pr --take-over "<reason>"           # when publishing the PR
gh ouro-pr claim <issue> --take-over "<reason>" --from <holder>
```

The reason is required, and so is a session name. For `claim`, `--from` names the holder you intend to replace: if the claim has changed or is gone, nothing is claimed and the command exits nonzero, saying who holds it and since when if there is a holder. Without `--from`, a takeover replaces the current holder. The takeover is kept [with the claims](#where-a-claim-is-kept) as `Taken over by <session> from <claimant>: <reason>`, so the issue is now claimed by the session that took it over, and a comment on the issue tells the claimant. A dry run only prints it. When you publish, your work goes out even if the takeover fails, and `gh ouro-pr` says who has the issue.

If an issue was taken over from you, don't take it straight back: two sessions that each do that keep swapping it. If you have finished work, push it and say on the issue where it is, so the new holder can use it. Once you know that session has stopped, take the issue back:

```sh
gh ouro-pr claim <issue> --take-over "<reason>" --from <the session that took it>
```

That keeps the issue yours. If the takeover wasn't confirmed yet, it stops and tells its session that you still have it.

Use it deliberately: the comment is the record that the claimant was overridden, and the reason is what the claimant reads when it comes back.

## One writer per issue

When another open PR already closes an issue this PR closes, `gh ouro-pr` still opens this PR. It turns the closing keyword into `Relates to #<issue>` in its body, so the issue closes once, by the other PR, and prints that PR's link so the two sessions can coordinate or close one. It knows the issue as `#n`, `owner/repo#n` or a link. When the open PRs can't be read, it does the same for an issue another session has claimed; for any other it keeps your words and asks you to look.

A closing word before an open pull request, as in `fixes: owner/repo#n`, closes that pull request when this one merges. `gh ouro-pr` turns it into `Relates to` in the body in the same way, says so and opens the PR. It leaves the title and commit messages alone and says when they need rewording.

## Open pull requests on the same files

Two reports of one fault share no issue number, so two sessions can fix it without seeing each other. When a new pull request changes mostly the same files as one already open (at least 60% of all the files either changes), `gh ouro-pr` publishes it and ends its output with that one's number, title and link, three at most. If it fixes the same fault, comment there with what yours adds and close yours. If yours does something else, leave both. It leaves out any that yours names, so name the one you replace or build on.

If the comparison fails or times out, publication still goes on and the output says how to retry: `gh ouro-pr same-files <pull-request-url>`. That command compares the published pull request without changing it. A successful comparison that finds no overlap says nothing.

## A conflict with one already in the merge queue

A pull request can join a merge queue behind one it conflicts with. If that one merges, GitHub drops the second, often hours after its writer has gone. So when `gh ouro-pr` publishes, it ends its output with those ahead that yours conflicts with and the files, the front one first, three at most. Leave yours in the queue: in ouroboros, over 28 to 30 December 2026, a third of the pull requests that joined behind a conflict saw every one of those ahead leave without merging. Run the `gh ouro-pr watch` it prints, and if the other one merges, resolve the conflict while you still know the change. It looks once, as you publish, so it misses one that joins ahead of yours later. It needs a clone with its whole history. It says nothing when it can't read the queue, and says so when it runs out of time comparing.

## One writer per advisory

A new security advisory fails every open branch at once and has no issue to claim. When another open PR names the same GHSA or RUSTSEC advisory in its title or body, `gh ouro-pr` publishes nothing and prints that PR's link. If it is the same fix, wait for it to merge. If yours is different work, pass `--take-over "<reason>"`. So name the advisory's ID in the pull request that fixes it.

## Probes

A probe is a pull request opened only to read one CI result, such as a runner's behaviour or a workflow change, and never meant to merge. Name its branch `probe/<topic>`, or pass `--probe`. Then `gh ouro-pr`:

- labels the pull request `probe`, creating the label first if the repository lacks it;
- turns no auto-merge on, because a probe is never merged;
- skips the claim check, because a probe builds nothing.

Close a probe once you have read its result. The label keeps probes counted apart from abandoned work, so a probe is never a sign of a pull request someone gave up on.

## Where it lives

The checks are in [`tools/ouro-pr/ouro-pr.sh`](../tools/ouro-pr/ouro-pr.sh), with tests in [`tools/ouro-pr/test/run.sh`](../tools/ouro-pr/test/run.sh) (`bash tools/ouro-pr/test/run.sh`) and [`claims.sh`](../tools/ouro-pr/test/claims.sh) beside it for claims kept in git. The publishing rules are in [every PR merges fast](prs-merge-within-30-minutes.md).

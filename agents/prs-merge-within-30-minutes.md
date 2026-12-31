# Every PR merges fast: 30 minutes is a goal, never a deadline

Shared guidance for every agent and person working in ourostack, spoonjoy and arimendelow repositories. Each repository's AGENTS.md points here.

**A pull request open for more than 30 minutes is a problem.** Ari, 2026-11-07: "if any PR is open for more than 30 mins, it's a problem :) ... i don't like these backups in ourostack".

**30 minutes is a goal, never a deadline.** It is arbitrary. Every PR should be ready before it is opened and merge on green within minutes, and CI runs as fast as possible, with sub-minute checks wherever we can. Ari, 2026-11-10: "that 'within 30 minutes' thing - it's an arbitrary target, 'the pursuit of excellence requires no justification' :) generally, everything should be as svelte and fast as possibel! gave 30 mins cuz there were all these PRs sitting around for days at a time and i needed to push you agents." The clock exists to stop PRs sitting open for days. It never justifies discarding or abandoning work: a late PR gets finished and landed (the table below), not closed to beat the clock. On trunk-based work, the fix is a smaller PR next time. An open PR holds finished work away from main, goes stale against everyone else's changes, and turns into a pile of conflicts and reruns that someone has to untangle later. Small PRs that land fast keep main the one true picture of the work.

Merging is only part of the clock: the change must also be live for users within [single-digit minutes at most, and seconds wherever we can build it](changes-live-in-seconds.md).

## The flow: done first, then publish, and green means merged

Ari, 2026-11-07: "can we have auto merge on pass by default? and we keep it safe by having agents only publish prs once it passes all the reviews and non-ci validation etc".

1. **Finish the work on your branch.** Run the independent review, the taste review, the device run and anything else CI doesn't do, locally, before the PR exists. Fix what they find. The independent reviewer is somebody who didn't write the change, such as a fresh agent given the issue and the diff without your conclusions.
2. **Publish with auto-merge already on:** `gh ouro-pr` (below). Never open a draft to park work, and never open a PR you expect to change after review. To run the checks before you publish, push the branch and start each workflow that has `workflow_dispatch` on it: `gh workflow run <file>.yml --ref <branch>`. The pull request still runs its own.
3. **Green means merged.** Nobody, human or agent, has a step after that. If CI finds something, fix it on the branch; auto-merge stays on.

### `gh ouro-pr`: the one command

Install it once on any machine:

```sh
gh alias set --clobber ouro-pr '!f=$(mktemp) && gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$f" && bash "$f" "$@"'
```

On a machine that several agents share, also put [`gh-cache`](../tools/gh-cache/README.md) in front of `gh`, so that looking again at something unchanged doesn't use up the calls we all share:

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
```

Then, from a finished branch, run `gh ouro-pr`. It pushes the branch (never with force), opens the PR with a title and body taken from the commits (or your `--title` and `--body-file`; pipe the body in with `--body-file -`, because a file such as `/tmp/body.md` is one another session may be writing too), and turns on auto-merge, which joins the merge queue where the repository has one. Pass `--dry-run` to see what it would do. Flags of `gh pr create`, such as `--label bug`, are passed on; a word or flag nobody knows is refused before anything is pushed, and `gh ouro-pr help` lists the commands. Before you open a branch for an issue, [claim it](claim-before-building.md) with `gh ouro-pr claim <n>`: `gh ouro-pr` still publishes for an issue another session has claimed, and tells that session. A probe (a `probe/` branch or `--probe`) is labelled `probe` and never merged. It always runs the latest [`tools/ouro-pr/ouro-pr.sh`](../tools/ouro-pr/ouro-pr.sh) from this repository's main, so a change merged to that file runs on every agent's machine at its next publish: review it like any shared tool. A copy run from a clone runs main's too: it fetches main's copy first, and runs itself only when GitHub cannot be reached, with a warning that says how old it is. In a repository with no required checks, GitHub's auto-merge merges at once, before any check runs, so there `gh ouro-pr` waits for the PR's own checks and merges only if they all pass. If no checks appear, it waits the usual interval between empty check-rollup observations, confirms there are no required checks, and inspects the base workflows before deciding that their triggers exclude the PR. A push limited to other branches does not hold it; a push that can run on the head branch or a tag still does, and so does one in an older copy of the workflow on the head branch, because a push runs that copy. If the base moved, it checks the new base and proceeds only when the workflow files are unchanged. [GitHub documents](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons) a 3,000-file path-filter diff limit and says larger diffs can skip matching workflows; above that limit, or when the files or filters cannot be fully understood, it stops and prints a clean command to merge without waiting. It also declines this shortcut for a PR with more than 1,000 commits as an additional conservative check; GitHub documents that path-filtered workflows always run for a push with more than 1,000 commits, and also when diff generation times out. A diff timeout cannot be predicted from the changed-file list, so a timed-out comparison can still start a workflow after the final empty check observation. This conservative check needs Ruby. The PR head is pinned at merge time; `gh pr merge` has no base-OID match option, and its check-rollup and required-check reads cannot be atomic with the merge request, so the base or check state can still change after their final reads. Workflow inspection cannot prove that a third-party check will not register later; the checkless shortcut may merge before such a check appears. Give every active repository at least one required check, so green means merged without anyone waiting.

Put a `Desk-Task: <track>/<task>` line in a commit body or the PR body: the PR clock uses it to name the owner.

A pull request that fixes something says what would now notice the break before a person does, on a line of its own in the body: `Caught by: <the test or check, and where it runs>`, or `Caught by: none, <why no check can>`. `gh ouro-pr` counts a PR as a fix when its title starts with a fix word (`Fix`, `Fixes`, `Fixed`, `Fixing`, `Hotfix`, or a conventional `fix:`), its branch has a fix segment (`fix/…`, `…/fix-…`, `hotfix/…`) or its body fixes an issue (`Fixes #n`); `Closes` and `Resolves` alone don't count, since they close feature issues too. Without the line it refuses before pushing anything.

Every pull request also says who read it, on a line of its own: `Read by: <who, and what they found>`. Without the line `gh ouro-pr` adds `Read by: nobody but its writer.` and publishes all the same, so anyone can see which changes had a second reader. A small change needs one too, so when the line says nobody, it tells the writer how to hold the merge and get a reader. That's the writer's choice: nothing is refused.

Some repositories (ouro-ui, spoonjoy-v2) check the PR's title and body for unsourced claims, and the body `gh ouro-pr` builds from commit messages can trip them (a number, an "every", even a `Desk-Task` path). There, write the body yourself and pass `--body-file`; keep a `Desk-Task` line in it, or in the latest commit's message, which is the one the clock reads. In a repository whose `package.json` has a `claims:lint` script (ouro-ui), `gh ouro-pr` runs that lint on the title and body before it pushes or opens anything, and stops with the lint's findings when it fails, so open new pull requests there with `gh ouro-pr`, not a bare `gh pr create`.

Private repositories on a free plan have no auto-merge. There `gh ouro-pr` says so, and you merge the PR yourself the moment it is green.

### A REBASE queue removed a mergeable PR

`gh ouro-pr` and `gh ouro-pr merge` warn when a branch merged its target and the queue uses REBASE. The tip can be `MERGEABLE` while [replaying the commits](https://git-scm.com/docs/git-rebase#_rebasing_merges) skips the merge that resolved a conflict. The PR clock flags a recent `merge_conflict` on that head, even if the removal emptied the queue.

They also warn when a commit doesn't apply to the target by itself, and name it and the files. GitHub can call such a pull request mergeable when a later commit undoes the change that conflicts (#1115). The check needs a clone of the repository with its whole history. Once queued, `gh ouro-pr status` and `gh ouro-pr watch` say when GitHub calls the entry `UNMERGEABLE`. None of this stops anything from merging.

#### A conflict keeps its pull request

If the queue merges with `MERGE` or `SQUASH`, or there is no queue, merge the target into the branch and push normally. The rest of this is for a queue that uses REBASE.

**If you pushed the branch's last commit yourself, settle the conflict on that branch.** A new pull request starts again with another number, description and comments. (Half of the pull requests opened in ouroboros from 28 to 30 December 2026 replaced another one, and up to 70 of the last 170 could have been kept: ourostack/ouroboros#4394.)

"Yourself" means your own clone pushed it: the newest `update by push` in `git reflog show refs/remotes/origin/<branch>`, which `git reflog show <branch>` lists too. A commit you only fetched may be another agent's, even under our shared account's name.

1. Run `git fetch origin`. If the branch merged its target, or one commit undoes another, make it one commit first, which keeps the files as they are: `git reset --soft "$(git merge-base HEAD origin/<target>)" && git commit`.
2. Run `git rebase origin/<target>`, resolve the conflict and finish with `git rebase --continue`. Check `git diff origin/<target>...HEAD` against the intended change, and retest.
3. Once it's out of the queue, run `git push --force-with-lease=<branch>:<the commit you last pushed> origin <branch>`. If you settled it on another branch, push that one there: `origin <other>:<branch>`.
4. Run `gh ouro-pr status <pr>`. If nothing is set to merge it, run `gh ouro-pr merge <pr>`.

**Open a replacement only when** you didn't push the last commit, somebody else is still working on the branch, or the lease is refused as stale. Start a fresh branch from the latest target, run `git merge --squash <PR-head>` with the fetched PR head, resolve the conflict, check `git diff --cached`, make one commit, retest and publish with `gh ouro-pr --base <target>`. The original branch stays as it is.

**Link a replacement in its description, not in comments.** Write `Replaces #<old>` and the issues it's for. GitHub then shows it on the old pull request and on each issue, so close the old one without a comment and post none on the issues. (On 31 December 2026 GitHub stopped our shared account from posting for half an hour, and about a third of its comments in ouroboros just before that, claims aside, only said that one pull request replaced another.) A comment that says something the link can't, such as a warning or what is left to do, is still worth posting.

### If a doubt turns up once it's open

Somebody asks for one more test, or you see something CI doesn't cover. Say so on the pull request at once, or anyone may merge it when it goes green:

```bash
gh ouro-pr wait <pr> "<what>, because <why>"
```

It comments "Waiting on ...", turns auto-merge off and takes the pull request out of the merge queue if it's in one, after saying how many builds behind it that restarts. When its own queue build failed and your reason names a pull request queued behind it, it changes nothing until you say which is true:

- **The change is right as it is and may merge with any green build behind it,** such as when a test it doesn't touch failed: `gh ouro-pr wait <pr> "#12 to merge, because #12 fixes the test that failed here" --stay-for 12` leaves it in, so the fix's build carries on. If its own failure turns out to be real, take it out.
- **It's wrong, needs something merged first, or waits for anything else too:** `--take-out` takes it out.

Say who starts what it needs, with the command, and when somebody should look, as `Look again by: 2026-12-26T22:00Z`; without a time it's an hour from now. To change any of that, run it again with `--hold <the comment's link>`, which rewrites the wait instead of adding one. The wait stands through later pushes, `gh ouro-pr merge` refuses while it does, and the PR clock shows it as ⏳. Whoever asks for the extra proof makes sure it's there; an agreement between two sessions isn't on the pull request. When it's settled, whoever has the answer ends it, which also merges:

```bash
gh ouro-pr merge <pr> --done-waiting "<what came of it>"
```

A pull request can wait on several things. `gh ouro-pr merge <pr>` lists each one with the command that ends it (`--hold <comment>` says which), and it merges once all of them have ended. An end written by hand counts only while one hold stands.

Only wait for what can happen before this pull request merges, such as a test of a build of its branch, or another pull request. A wait for a release made after the merge can never end. Put that test on the issue, and start a sentence of the description with `Relates to #n`, not `Fixes #n`, so the issue doesn't close before anyone has tried the change. Then end the wait. In repositories that run [`see-it-working`](../tools/see-it-working/README.md), somebody is asked to try it once it's out. Elsewhere, say on the issue who will.

If a pull request says "Waiting on", don't merge it another way. If its owner is gone, find out what it waited for, then end it.

To see where a pull request stands, run `gh ouro-pr status <number-or-url>`. It says whether it is in the merge queue (with its position, when it joined, how long it has waited and how many are behind it), set to merge once green, waiting on a named hold, or has nothing set to merge it. It shows a named hold even when the pull request is also queued or set to merge. Do not infer that nothing will merge it from `autoMergeRequest` alone: GitHub clears that field when it enters the queue.

### If you have something to add once it's in a merge queue

GitHub refuses a push to a queued branch. Which way to go depends on the change that's queued:

- **It's wrong, or would hurt someone:** take it out with `gh ouro-pr wait <pr> "<the fix>, because <why>" --take-out`, push the fix, then end the wait.
- **It's right, and this is extra** (docs, a test, a next step): leave it queued and open a second pull request. Taken out, a finished change goes to the back and people wait hours longer for it. `gh ouro-pr status <pr>` says how long it has waited and how many are behind it.

Start the second one from the target as usual, and publish it straight away. If it needs the first one's change or touches the same lines, a merge queue throws it out with `merge_conflict` or lands the first change along with it. So push the branch now and open its pull request after the first has merged. Only the pull request waits; finished work is never left on one machine:

1. Make a branch from the first one's last commit, commit only the extra, run `git push -u origin HEAD`, and link the branch on the first pull request.
2. Run `gh ouro-pr watch <first pr>` in the background until it has merged.
3. Run `git fetch origin`, then `git rebase --onto origin/<target> <the first one's last commit>`, then `git push --force-with-lease` (the branch is yours alone), then `gh ouro-pr` with its own title and description.

This is only for adding to your own queued change. When somebody else's pull request touches the same lines but does a different job, publish yours without waiting and say so on both. Whoever merges second sorts out the clash. If theirs does the same job, push your branch, link it on the issue, open no pull request, and [agree there who goes on](claim-before-building.md#publishing-for-an-issue-somebody-else-has).

## Question every check that isn't in CI

Ari, 2026-11-07: "for all non ci validation, always question whether it can be made deterministic / put in ci etc ... keep things easy for agents :)". Every step you do by hand before publishing (a taste review, a run on a device, a screenshot compared by eye) costs every future change. For each one, ask: can a deterministic check do this, in CI? If yes, move it there. If not yet, file an issue in that repository saying what it would take, so the next agent doesn't have to rediscover it.

## When a PR passes 30 minutes

The [PR clock](#the-pr-clock) names every late PR and what is holding it. Whoever owns the PR, or whoever sees it first if the owner is gone, does one of these, now:

| What's holding it | Do this |
| --- | --- |
| ⏳ Waiting on something its owner named | Leave it to them. If the wait looks over or they're gone, find out, then [end it](#if-a-doubt-turns-up-once-its-open). |
| 🟢 Green, but not merged | Run `gh ouro-pr status <pr>` first. If it is queued, inspect the queue; if it is waiting, resolve the wait. Otherwise merge it, then ask why it had not merged and use `gh ouro-pr` next time. |
| 🔴 A red check | Find the cause and fix it on the branch. If it is a known flaky test, re-run it once and say so on the PR. If the cause is unclear, ask for help in one line with the run link. If `main` has fixed it since, [`main` gets merged in by itself](#failed-on-something-main-has-since-fixed). Never bypass a required check. |
| 🟡 Checks running for a long time, or waiting for a runner | The CI is too slow or the runners are too few for this rule. Note it on that repository's CI-speed issue; don't wait silently. |
| 🟠 Behind or conflicting with its base | Behind with auto-merge on, and no queue: nothing, `rearm-merges` updates it when its turn comes, unless it changes a workflow file or comes from a fork. Otherwise [settle it on the pull request's own branch](#a-conflict-keeps-its-pull-request). If a [REBASE queue removed a mergeable PR](#a-rebase-queue-removed-a-mergeable-pr), check where the conflict was resolved. If this is the change's second conflict, counting conflicts on the pull requests it replaces, split it: land the part other work needs first, then the rest. If it can't be split, say why on the pull request. Never force-push a branch somebody else is working on. |
| 🟣 In the merge queue for a long time | The queue is the bottleneck: look at the queue's checks, and at the repository's CI-speed issue. |
| 🔵 Waiting for a required review, or 🙋 waiting on Ari | Ask the reviewer it waits on, in one line with the PR link, where they read. A PR should rarely be here: decisions belong before publishing. |
| ⚪ A draft, or anything that isn't going anywhere | Finish it and publish it, then ask for help. Never close it or discard its work because of the clock. |

**A stalled merge queue** is its own finding (🟣 above the late PRs, and in the issue title): a queue holds entries but its default branch has merged nothing for longer than the queue's own `checkResponseTimeout` (60 minutes if unknown). Read the removal reasons the clock lists and fix the cause now: the flaky check that fails groups, the rule that refuses at the front of the queue (`branch_protection_failure`), the agents dequeuing (removing an entry that is being built cancels every group behind it, and none ahead). Never wait on it.

Draining someone else's late PR is fine when its owner is gone; read the PR and its linked task first, and don't push into a branch another agent is still working on: comment instead.

### A fix for the queue or a red main goes first

A pull request goes first when it turns a red main green, stops the merge queue failing or stalling (a known flaky test, a lost machine), or fixes something a person is hitting right now. [`queue-fixes-first`](../.github/workflows/queue-fixes-first.yml) moves it to the front just after the queue restarts because an entry failed, when almost no work is lost. If the queue hasn't restarted two to three hours after the fix joined it, the job moves it anyway, along with every other fix that's ready, unless it already moved one there in the last two hours. It finds the fix by itself in every repository with a queue:

- **A red main:** the pull request closes the open issue about it ("main is red" in the title, or labelled `fixes-main`). If it closes no such issue, label the pull request `fixes-main` as soon as its auto-merge is on.
- **The queue:** the pull request closes an open issue in its repository whose description links a failed run the merge queue started, so link that run when you report a flaky test. If it fails the queue again, a comment that links the new run is enough, as long as the issue or that comment names a Rust or Vitest test that failed in the run. Copy the name from the log, with the module or suite in front. For any other kind of failure, add the run's link to the description. If the run failed on something else, link that problem's issue in the comment too, in any repository, so the comment moves nothing. A link to another issue does that whatever it's there for. To mention one and still move the fix, name the test in this issue's title or description, or put the mention in a comment of its own. If that issue has to stay open until somebody has tried the fix, start a sentence of the description with `Relates to #n` instead, which counts too; the same words within a sentence, `Refs #n` and a bare `#n` don't. So write such a sentence only in a pull request that fixes at least part of that failure. If there is no such issue, or every build fails until this is in, label the pull request `fixes-the-queue` as soon as its auto-merge is on.
- **Something a person is hitting now:** the pull request closes an open issue in its repository labelled `priority`. Whoever files or picks up that issue adds the label as soon as they know somebody is hitting the problem, and the issue says what that person runs into, without naming them. A pull request that is only part of the fix, or whose issue stays open until somebody has tried it, starts a sentence of its description with `Relates to #n` instead, which counts too: the job then gives it the label, once it's queued. As above, write that sentence only in a pull request that fixes at least part of what the person runs into. **Waiting for a reply always counts:** whatever makes a person's message to an agent go unanswered, or get answered late, twice or with a false failure. An improvement nobody is waiting for doesn't get it: if everything has the label, it moves nothing.

A fix that edits, deletes or renames a file in `.github/workflows/` goes first too, unless the base branch has changed the same file since the fix branched off, or the fix's branch has a merge commit. The app may not write workflow files, so GitHub might not let it put such a fix back in the queue. The job checks that before it takes one out. If it can't go back, it keeps its place and the job says so on the pull request. To give it a chance to go first, rebase its branch on the base branch, push, and run `gh ouro-pr merge <pr>`. That costs it its place until its checks pass again, so rebase such a fix just before you first queue it. A fix whose changes can't be read in full keeps its place too.

If the repository doesn't have the label, make it with `gh label create <label> -R <repo>`. Never move a pull request to the front by hand: a jump restarts every build in progress.

**A fix whose checks have passed is moved about three hours after joining the queue at the latest.** From two hours on, the job takes the first moment when the builds it would restart are under 20 minutes old on average, and after three it goes whatever their age. Once one labelled `fixes-the-queue` is ready, it doesn't wait for such a moment, because the builds behind it may be failing on what it fixes. The job can start up to half an hour late. A move without a restart also waits until the job's last move in that queue is two hours old, and takes every fix that became ready meanwhile. A restart that comes from the job's own move doesn't count as the queue restarting. So a pull request that gets its label after hours in the queue doesn't restart it at once, and a fix that couldn't go with the last move waits up to three hours after it. A fix whose build fails starts a new wait when it's queued again. One that is already being built when its time is up doesn't cause a restart, because a jump would throw its own build away. One that conflicts doesn't either, and none does while another fix is first in the queue without having been moved, because that one is about to merge or drop out. A move without a restart costs the others the work of every build in progress: in ouroboros, the first merge after a restart took 77 minutes at the median. That's why the job waits first, why all the ready fixes go together and why such restarts are at least two hours apart ([the measurements](https://github.com/ourostack/.github/issues/1144)). Waiting up to an hour more for young builds would have lost a quarter less work there on 30 and 31 December 2026 ([those measurements](https://github.com/ourostack/.github/issues/1237)).

**A fix that conflicts with one staying ahead of it isn't moved,** because GitHub couldn't build it at the front, so the restart would gain nothing. The one ahead is a fix the job moved earlier, or one that goes in front of it in the same move. The job says so on the pull request, with what to do. If the one ahead leaves without merging, the fix can go to the front after all.

A fix labelled `fixes-the-queue` goes in front of the other fixes that haven't been moved yet, so their builds have it too. While it's on its way in, those others aren't moved. They wait up to three hours at each step: once its auto-merge is on, once it's queued, and once its build in the queue has failed, so that it can be queued again. Once one that could go by itself has been queued for three hours, all that are ready go at the job's next move there. They also stop waiting if its own checks fail, it conflicts, it's put on hold or somebody takes it out.

A moved fix whose build then fails or times out in the queue drops out, or, in ouroboros, the merge keeper takes it out once two builds on top fail on the same thing. Read the failure first. If it isn't the fix's own, such as somebody else's flaky test, queue the fix again with `gh ouro-pr merge <pr>`, and the job moves it to the front once more. The same goes for a moved fix that you take out with `gh ouro-pr wait <pr>` to wait for another pull request in its repository, such as the one that fixes the flaky test: name that one (`#n`) in the first sentence, before the word "because", and once it has merged, end the wait and queue the fix again with `gh ouro-pr merge <pr> --done-waiting "<what came of it>"`. A failed build and such a wait share the one second go, and no commit gets a third. A fix that left the queue for any other reason, such as a conflict, a wait for something else or somebody taking it out, gets no second one until it has new commits.

## The PR clock

A scheduled workflow here ([`.github/workflows/pr-clock.yml`](../.github/workflows/pr-clock.yml), every 10 minutes) keeps one pinned issue current: **PRs past 30 minutes**. One line per late PR: how long it has been open, what is holding it (worked out from its checks and merge state), its likely owner, and ⏸️ if it was published without auto-merge. When nothing is late, it says **All clear**. The issue title carries the count, so the pinned card reads at a glance. Age counts from when the PR was opened, so a draft marked ready after a day is already late: don't park work in drafts.

It also lists every **red main**: a repository where a workflow failed on a push to the default branch and hasn't passed on one since (a pull request's or a merge queue's run on the same commit doesn't count either way), with how long that commit has stood, its red checks and who has it. That comes from the repository's open issue about it, one titled "main is red" or labelled `fixes-main`: a live claim (`gh ouro-pr claim`) names who has it, and a `Look again by:` line says what it waits for, who looks and until when. Otherwise it says **Nobody has it**. A wait may be moved once while main stays red. If it needs longer, take out the change that broke main and wait with main green, or say on the issue "Taking the change out wouldn't turn main green" and why. A red main holds every PR behind it, so it shows above the late PRs, its count goes in the title, and the issue never says All clear while one stands. Like late PRs, a private repository's red main is counted, never named. The clock reads repositories with open issues or PRs, so a repository with neither isn't checked.

It also says when **finished work isn't landing**: a merge queue that would take more than four hours to clear at the pace of the last three. Then it opens one issue here for that repository, labelled `queue-pace` and `priority`, and keeps its numbers current. Whoever takes it has the whole wait, for every pull request in the queue, and looks for the biggest cause ([why](../tools/pr-clock/queue-pace.mjs)). A claim doesn't end it: the issue asks for help when six hours haven't made it better, and closes by itself when the queue is short.

Run it locally with `GH_TOKEN=$(gh auth token) node tools/pr-clock/pr-clock.mjs`. Tests: `node --test tools/pr-clock/*.test.mjs`.

It reads with the workflow's own token, which sees every public repository (today, every repository with PRs). Setting the `PR_CLOCK_APP_CLIENT_ID` variable and `PR_CLOCK_APP_PRIVATE_KEY` secret for a read-only GitHub App installed on `arimendelow` would let it count late PRs in arimendelow's private repositories too; this issue is public, so it counts them without naming them.

## Prior art

| Tool | What it does | Verdict |
| --- | --- | --- |
| [actions/stale](https://github.com/actions/stale) | Labels and closes PRs inactive for days | Ignore: day-scale, and it closes instead of diagnosing. |
| [github/issue-metrics](https://github.com/github/issue-metrics) | Writes time-to-first-response and time-to-close for a search into an issue | Borrow the idea of an issue as the dashboard; watch it for the CI-speed audit. It reports history, not what is blocking a PR now. |
| [Kestra stale-PR alert blueprint](https://kestra.io/blueprints/github-stale-pull-request-alert) | Lists open PRs past an idle SLA | Borrow the SLA framing. Needs Kestra, and doesn't read checks or merge state. |
| [babbel/stale-pr-reporter](https://github.com/babbel/stale-pr-reporter) | Posts stale Dependabot and Renovate PRs to Slack | Ignore: bots only, Slack only. |
| GitHub merge queue and auto-merge | Merges when green | Adopt: every repository has auto-merge on, and `gh ouro-pr` turns it on per PR. |

None of them reads a PR's checks and merge state to say *why* it is stuck at a 30-minute scale across three owners, so the clock is our own small script.

## Merge with an explicit message

Cloud sessions' commit signer forces a `Co-authored-by: copilot-swe-agent[bot]` trailer onto branch commits, and GitHub's squash merge copies it onto `main` (the repository's squash-message setting does not stop that). Copilot's cloud requires that one exact line, so [it stays](https://github.com/ourostack/.github/issues/749) in the commits, in any copy of them and in the squash message. Any other AI credit comes out, even when an app or prompt asks for it, such as the Copilot app's `Copilot App <223556219+Copilot@users.noreply.github.com>`. This is the only one allowed on `main`:

```
Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>
```

Every squash merge passes its own message. `gh ouro-pr` and `gh ouro-pr merge <pr>` use `--subject "<title> (#n)"` and a `--body` that is the description without AI and bot credit lines, plus that exact line once when a commit has it. Every repository takes that line at the push too. The four with a merge queue refuse other AI credit there, and `gh ouro-pr` then names the commits and pushes nothing. The [no-ai-trailer guard](../.github/workflows/no-ai-trailer.yml) fails `main`, and its sweep every ten minutes covers every repository.

### The one correct merge command

Since 2026-11-17 an organization ruleset ("No AI co-author credit", a negated `commit_message_pattern`) rejects any commit on a default branch whose message credits an AI tool or a bot. Since 2026-12-27 it accepts the cloud's exact line above ([the pattern](../tools/no-ai-trailer/ruleset-cloud-line.json)). GitHub's default squash message, and the default message of auto-merge, append the branch commits' co-author lines, so a PR from a cloud lane shows BLOCKED with every check green and nothing failing. The fix is always the same: pass the message yourself.

```
gh pr merge <pr> --auto --squash --subject "<PR title> (#<pr>)" --body "<PR body without AI credit lines, plus the cloud's exact line if a commit has it>"
```

Never run `gh pr merge --auto` or `gh pr merge --squash` without `--subject` and `--body`, never use the web button, never set `--admin`, and never merge with a direct API call (`gh api -X PUT repos/<repo>/pulls/<pr>/merge`): an admin account passes the required checks that way, which is how a red change reached `desk` main on 2026-11-17. Repository admins no longer bypass any default-branch ruleset; the one bypass left is the `desk` and `flow-review` release deploy key, which pushes the release commit. The ruleset stays as it is. [`rearm-merges`](../.github/workflows/rearm-merges.yml) runs every 10 minutes, finds open PRs whose auto-merge uses the default message, or lacks the cloud's line when a commit has it, and turns it on again with the right one (`node tools/rearm-merges/rearm-merges.mjs --dry-run` shows what it would do; `--merge-ready` also merges green PRs with no auto-merge). It may not write workflow files, so it leaves a PR as it is when the base has changed a file in `.github/workflows/` that the PR changes too, when the PR changes such a file and has a merge commit and its base has a queue, or when GitHub doesn't say. GitHub turns off auto-merge that `rearm-merges` turned on if the base makes such a change later, and `rearm-merges` then tells the owner on the PR to run `gh ouro-pr merge <pr>`. It also merges a green Dependabot PR labelled `merge-when-green`: a repository opts in by creating that label and naming it under `labels` in its `dependabot.yml`. Tests: `node --test tools/rearm-merges/rearm-merges.test.mjs`. It signs in as the Ouro Merge Keeper app, which has its own API allowance, and fails if the app can't sign in.

**A flake never holds main red:** an Ouro UI update changes only a pin file, yet flow-review and m365crawl main went red after v1.3.373 on a macOS timing test and a Go test that flaked in main-only jobs. [auto-revert](../tools/red-main/README.md) re-runs the failed jobs once on the first red of a default-branch push run, from a repository's own caller workflow (its `GITHUB_TOKEN` has actions write); a flake turns green, a break stays red and is reported. Every repository that wants the early re-run adds the caller from the README.

**Stale base:** [Up-to-date branch rules](../rulesets/README.md) make required checks run against the current base. `rearm-merges` updates an armed PR that falls behind if its base has no queue or the queue uses MERGE or SQUASH. Where the base has no queue it updates only the PR that lands next, because every merge puts the others behind again and their new checks would be thrown away: a fix for the queue or a red main first, then the oldest, with one last if a required check failed or hasn't ended in 3 hours, or it has a review to answer. Leave yours behind until its turn: updating it early only restarts its checks. `gh ouro-pr watch` says when it does need you. A [REBASE queue skips merge commits](#a-rebase-queue-removed-a-mergeable-pr). It takes a queued PR out when its required checks failed. On a MERGE or SQUASH queue, it also takes out an `UNMERGEABLE` one, updates its branch and re-arms it. It takes one out for a conflict only when `git merge-tree` and `git replay` both conflict with the current base, because GitHub mostly says `UNKNOWN` for queued PRs. (`git replay` can't move a merge commit, so on a MERGE or SQUASH queue the merge test decides for a branch that has one.) It works front first, with no limit on how many conflicts leave in a run. The time allowed for checking still applies, so an unchecked entry waits for the next run. It never takes out a PR that is already being built for a conflict: that restarts every build behind it. Taking out a waiting one restarts nothing. Leaving the queue turns a PR's auto-merge off. For each PR it took out for a conflict, failed checks or a stale base, `rearm-merges` turns it back on once the PR has no conflict, and GitHub queues it when its checks pass. Nobody's yes is needed, however often it has left. It can't do that for a PR that changes a workflow file its base has changed since, that changes a workflow file and has a merge commit or more than 100 commits, that changes more than 100 files, comes from a fork or has more than 100 comments, or on a queue that squashes. It tells those once to run `gh ouro-pr merge <pr>`. A PR it took out for failing its own tests is told the same. It leaves auto-merge off when the same commit has left twice, when the PR is on hold, and when somebody has changed its auto-merge or its place in the queue since. A fix that `queue-fixes-first` is moving to the front is left to that job.

<a id="failed-on-something-main-has-since-fixed"></a>**Failed on something `main` has since fixed:** running the old job again tests the old merge, so the pull request needs `main` merged in. Every ten minutes [`fixed-on-main`](../.github/workflows/fixed-on-main.yml) does that for one with auto-merge on once every required check it failed passes on a newer `main`, and says so on it, so pull before you push. It waits half an hour after the failure, in case you're already on it, and up to six hours for required checks that are still running. If the same check fails in the new run too, the next comes 3 hours later, then 12, then 48 and so on. That count starts again when the check passes or you push. The next run doesn't wait when `main` itself breaks and is fixed again after the last one. Look at the failure meanwhile, because a check that passes on `main` can still fail over your change. It looks at the last 200 commits on `main` for the fix. It leaves out drafts, forks, pull requests on hold, with a conflict or with more than 100 comments. When a change to a workflow file keeps it from merging `main` in, it asks you to do that and then run `gh ouro-pr merge <pr>`. Don't wait for it if you're there: `git fetch origin && git merge origin/main`, then push. (On a REBASE queue a merge without conflicts is fine; [one that settles a conflict isn't](#a-rebase-queue-removed-a-mergeable-pr).)

**Dropped over a conflict, and nobody on it:** an hour after the drop, `rearm-merges` offers the pull request to [a Dev Box](../tools/dev-box/README.md) with the `dev-box` label, in the repositories boxes work in. If you're settling the conflict and haven't pushed yet, claim the pull request so no box starts: `gh ouro-pr claim https://github.com/<owner>/<repo>/issues/<number>`. A push, a live claim on its issue, a comment in the last two hours, a pull request that says it replaces this one, a hold, or a `Look again by:` time still to come before that hour is up keeps it with you too. Once it has the label, claim the pull request ([the count behind it](https://github.com/ourostack/.github/issues/1155)).

**Queued behind one it conflicts with:** a pull request can be clean on `main` and still conflict with one ahead of it in the queue. GitHub only finds out near the front, where it marks it `UNMERGEABLE`, and drops it if that one merges. Every ten minutes `rearm-merges` tests every queued one against those ahead, wherever it stands, and says on the pull request which ones it conflicts with. It stays queued, because [the one ahead comes to nothing about one time in three](https://github.com/ourostack/.github/issues/1156). Settle it once the one ahead is being built; before that it's likely to be wasted work. The comment says how. If nobody is on it then, it's offered to [a Dev Box](../tools/dev-box/README.md), so claim the pull request if you're keeping it. An urgent one goes past the ordinary ones ahead of it, and those are redone instead. So it's offered early, but only over one that stays ahead of it.

**No longer compiling on `main`:** a pull request can merge into `main` without a conflict and still not compile there, because something it uses has changed while it waited. In the ouroboros queue, [`queue-compiles`](../.github/workflows/queue-compiles.yml) compiles every queued pull request on top of `main` once or twice an hour, wherever it stands, and takes out each one that doesn't compile there by itself. When one of the first 15 has to go, it goes at once and the next run reads the rest. Its comment names the error. Fix it, push, and queue it again with `gh ouro-pr merge <pr>`. One that fails only on top of another ahead of it stays, and the run's summary names it. It checks the code for Linux, macOS and Windows on one Linux machine. That covers code only one system compiles, but links and runs nothing.

**Failing its own tests in the queue:** in the ouroboros queue, `rearm-merges` also takes out a PR whose own change fails a queue job, so the PRs behind it stop failing with it. The job has to have passed in the build directly ahead (or on main, for the first PR), failed in the PR's own build, failed again on the same thing (the same test, or the same compile error in the same file) in at least two builds on top of it, and passed in none of them. A test takes nobody out while an open issue shows it fails by chance: [`queue-flakes`](../tools/queue-flakes/queue-flakes.mjs) saw the same code fail and pass, or a person's issue gives the test's whole name as the log prints it and links a failed run. So when you see a flaky test, file that issue straight away. If `queue-flakes` already put a record of it on an issue and calls it **not known**, say "fails by chance" in a comment there, with the test's whole name and a link to a failed run. There's one exception: a PR that ouroboros's own search on a Mac names in its required check is taken out even for a known flaky test, because nothing can merge while that check stays failed. A lived-in scenario's name is `scenario J`, and a compile or lint error is never chance. After taking one out it needs a newer pass of the job before it takes out another, so a job that starts failing for everybody costs one PR its place, not all of them. A comment on the PR names the job and what failed. Fix it, push, and queue it again with `gh ouro-pr merge <pr>`; if the failure isn't yours, the same command queues it again as it is. The rule is in [`own-tests.mjs`](../tools/rearm-merges/own-tests.mjs), and the count behind it is on [#954](https://github.com/ourostack/.github/issues/954).

**Failed by chance in the queue:** a required check that fails in a queue build and later passes, with nothing repaired, leaves its failed test and a link to the run on that test's open issue, or on a new one. [`queue-flakes`](../.github/workflows/queue-flakes.yml) does this every three hours, after the fact, in every public ourostack repository with a queue. It calls a failure **chance** when a rerun of the same run, or another queue build of an identical tree, passed the job. It calls it **not known** when a later build with the failed change in it passed the job, or the same pull request passed it when queued again with its own lines unchanged: other changes came with it, which could have repaired it, so the record lists their files. The jobs decide: a required check can fail before its workflow is cancelled, and its job can recover even when another job fails or the later workflow is cancelled. It records nothing when no later build passed the job, when the pull request's own change differs in the one that did, or when the log names no test (a compile or lint error, a lost machine). To read back further, or to write nothing: `gh workflow run queue-flakes.yml -R ourostack/.github -f since=2026-12-30T07:10:00Z` (add `-f dry-run=true`).

**Red main:** [`auto-revert`](../.github/workflows/auto-revert.yml) looks for the pull request that broke main. When it can tell which one it was, it reports it with an issue labelled `fixes-main` and a comment on the pull request. When it can't, and the failure failed again, it still opens one `fixes-main` issue for the workflow, saying the cause is unknown. Despite its name, it never reverts anything. [How it finds the culprit and what it reports](../tools/red-main/README.md#how-auto-revert-finds-the-culprit) is on its own page, and repositories opt in in `tools/red-main/auto-revert.json`.

### Cloud lanes: save as you go

A cloud host can stop at any time, and what isn't on GitHub goes with it. Push after your first commit and after each one that matters:

```
git push -u origin HEAD
```

It opens no pull request, needs no force, and takes the commits as the signer made them, credit line included. Then put the branch and `git rev-parse --short=12 HEAD` on your issue once, so another worker can carry on with `git fetch origin <branch> && git switch -c <branch> FETCH_HEAD`.

### Cloud lanes: the clean merge command

A Copilot cloud lane (and anything else that merges without `gh ouro-pr`) must not use the default message, the web button or a bare `gh pr merge`. Merge with:

```
gh pr merge <pr> --auto --squash --subject "<PR title> (#<pr>)" --body "<PR body without AI credit lines, plus the cloud's exact line if a commit has it>"
```

Never a direct PUT to the merge endpoint. The branch commits keep the line the signer adds, and the squash message carries it once.

### Layers that keep the trailer off `main`

1. **Organization ruleset** (owner action, needs the plan to support metadata restrictions): a commit-message pattern on default branches that rejects AI and bot credit, except the cloud's exact line. A GitHub App or personal token without organization administration cannot create it, so check `gh api orgs/ourostack/rulesets` first.
2. **PR check**: the [no-ai-trailer-pr](../.github/workflows/no-ai-trailer-pr.yml) reusable workflow fails a PR whose title or body carries a credit and warns when its commits do. Require it by ruleset.
3. **Push guard and sweep**: [no-ai-trailer](../.github/workflows/no-ai-trailer.yml) fails `main` on any new offender.
4. **Acknowledged history**: `main` is never rewritten, so offenders that landed before a layer existed are listed in [`tools/no-ai-trailer/acknowledged.txt`](../tools/no-ai-trailer/acknowledged.txt) (full SHA, repository, credit, reason, fix PR). The sweep skips exactly those SHAs; anything else is red. Never ack a new offender to get green: merge clean instead. Tests: `bash tools/no-ai-trailer/test/run.sh`.

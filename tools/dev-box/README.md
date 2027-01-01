# Where Dev Boxes may work

[`repositories.json`](repositories.json) lists the repositories, all in ourostack, whose issues and pull requests a Dev Box may pick up when they have the `dev-box` label. A Dev Box is a Windows machine in the cloud that agents work on.

Both sides read this one file, so adding a repository takes one change:

- whatever puts the `dev-box` label on, so nothing is offered that no box will take
- the pickup that starts a worker on a box, so a stray label anywhere else does nothing

**A pull request that a conflict keeps out of the merge queue gets the label by itself.** The merge keeper ([`rearm-merges`](../rearm-merges/rearm-merges.mjs)) adds it at its next run after the queue drops the pull request, or finds one with auto-merge on that conflicts, unless somebody shows a sign of being on it, such as a claim, or a push or comment in the last hour, and a drain's status note is no such sign. Dependabot and Ouro Current settle their own, so theirs get it only an hour after a drop. It comes with a comment for whoever takes it: where the queue rebases, as ouroboros's does, they rebase its branch and keep its number, with [a lease that names the commit it was at right after they claimed it](../../agents/prs-merge-within-30-minutes.md#a-conflict-keeps-its-pull-request), and elsewhere they merge the base branch in. Each run offers up to ten, urgent ones first, then those that have waited longest; the next run goes on from there. How many offers wait for a box is not limited. The keeper takes its label off again once the pull request is back in the queue and isn't stuck there behind one it conflicts with, or its conflict is settled before a box claimed it. It also pauses an offer while the linked issue has a live claim, or the latest Dev Box release says unfinished work depends on an open pull request; the offer can return when that claim releases or lapses, or the dependency closes, if the conflict still needs settling. A box that claims the pull request and stops without that dependency leaves the offer up for the next box. To keep one yourself, claim it: `gh ouro-pr claim https://github.com/<owner>/<repo>/issues/<number>`. If you take the label off, the keeper leaves it off until somebody pushes to the pull request or turns its auto-merge on, the queue drops it again, a new conflict comes after this one was gone, or it conflicts with another one ahead of it.

**A queued pull request that conflicts with one ahead of it gets the label once that one is being built, or GitHub can't build this one,** while it stays queued. An urgent one also gets it when it conflicts with one that stays ahead of it: another urgent one, or one already moved to the front. The keeper first names the other one in a comment, with how to get the settled version ready on a branch of its own. A box pushes that branch and stops. Whoever takes the pull request after the one ahead has merged finishes it. If GitHub builds the pull request after all, or nothing ahead conflicts with it any more, the keeper takes the label off.

**A blocker pause is recorded before its label is removed.** Only that recorded pause can undo an earlier offer for the same conflict; a queued offer ended because GitHub is building it does not return. A prerequisite can be an issue or a pull request, and a merged pull request clears it. To limit API use, each standing offer's blockers are checked once every six ten-minute slots, so a blocker may take about an hour to pause it. New offers are checked immediately. Standing offers share linked-issue claim and prerequisite reads within each keeper run, including failed reads, but a later run reads fresh state. Replacement checks remain part of selecting new offers, rather than being repeated for every standing offer.

**Add a repository once a worker on a box can get through its checks:** run them there, or push and read them on GitHub. Say in the pull request what you saw. To stop boxes working in a repository, take its name out; workers already running finish.

The list holds names only, in small letters, each once, 50 at most. If it can't be read, the pickup keeps using the last good copy.

## Let a box take ready issues by itself

[`start.mjs`](start.mjs) runs [Desk's `work`](https://github.com/ourostack/desk/blob/main/plugins/desk/docs/work.md) on a box. It opens an agent for every ready issue in the listed repositories, newest first, `dev-box` label or not, while the box has memory, processor and disk to spare. Each agent claims its issue with `gh ouro-pr claim` before it starts. It takes only issues written by our own accounts and bots, because agents act on what an issue says and a box holds sign-ins. Pull requests, and issues in `friends`, still go by the label.

The box needs Node 22.18 or newer, Git 2.54 or newer that can push to GitHub over HTTPS (`gh auth setup-git` sees to that), `gh` signed in with the `gh ouro-pr` alias, and Copilot CLI signed in. In PowerShell, as the user who is signed in to those:

```powershell
git clone --filter=blob:none --sparse https://github.com/ourostack/.github.git "$env:LOCALAPPDATA\dev-box-work\.github"
cd "$env:LOCALAPPDATA\dev-box-work\.github"; git sparse-checkout add agents tools
node tools/dev-box/start.mjs --ready   # what it could take now; starts nothing
powershell -ExecutionPolicy Bypass -File tools/dev-box/install.ps1   # starts it, and keeps it running while that user is signed in
```

It updates Desk and this repository by itself. In `%LOCALAPPDATA%\dev-box-work`, `serve.log` says what it opened and how each one ended. A `box.json` there replaces any key of that box's config, such as `agent` for another model or `room` for another check.

To keep one box to some of the listed repositories, write `{ "repositories": ["desk"] }` in its `box.json`. It still takes only issues by our own accounts, and nothing with a label that holds work back. Names are written as in `repositories.json`, and `serve.log` says when one isn't there. Don't write `issues` for this, not beside `repositories` either: that replaces the whole search. Then an issue by a stranger could start an agent on the box, labels hold nothing back, and emptying the shared list doesn't stop it.

- **Stop one box:** `Unregister-ScheduledTask dev-box-work -Confirm:$false`, then end the `node` process that runs `work serve`. Running agents finish.
- **Stop every box:** empty the list in `repositories.json`. They stop opening agents within about ten minutes.

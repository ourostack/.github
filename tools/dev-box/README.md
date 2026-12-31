# Where Dev Boxes may work

[`repositories.json`](repositories.json) lists the repositories, all in ourostack, whose issues and pull requests a Dev Box may pick up when they have the `dev-box` label. A Dev Box is a Windows machine in the cloud that agents work on.

Both sides read this one file, so adding a repository takes one change:

- whatever puts the `dev-box` label on, so nothing is offered that no box will take
- the pickup that starts a worker on a box, so a stray label anywhere else does nothing

**A pull request the merge queue drops over a conflict gets the label by itself.** The merge keeper ([`rearm-merges`](../rearm-merges/rearm-merges.mjs)) adds it once the pull request has been out for an hour and nobody shows a sign of being on it, with a comment for whoever takes it: where the queue rebases, as ouroboros's does, they open one replacement and close the original, unless they pushed its last commit themselves, and elsewhere they merge the base branch in. At most five of these wait for a box at once, urgent ones first, then up to two that have waited longest, if that is six hours or more, then the newest, and an urgent one waits only for other urgent ones; one no box has claimed in two hours stays offered but no longer counts. The keeper takes its label off again once the pull request is back in the queue and isn't stuck there behind one it conflicts with, or its conflict is settled before a box claimed it. It also pauses an offer while the linked issue has a live claim, or the latest Dev Box release says unfinished work depends on an open pull request; the offer can return when that claim releases or lapses, or the dependency closes, if the conflict still needs settling. A box that claims the pull request and stops without that dependency leaves the offer up for the next box. To keep one yourself, claim it: `gh ouro-pr claim https://github.com/<owner>/<repo>/issues/<number>`. If you take the label off, the keeper leaves it off until the queue drops the pull request again, or it conflicts with another one ahead of it.

**A queued pull request that conflicts with one ahead of it gets the label once that one is being built, or GitHub can't build this one,** while it stays queued. An urgent one also gets it when it conflicts with one that stays ahead of it: another urgent one, or one already moved to the front. At most five of these wait at once too. The keeper first names the other one in a comment, with how to get the settled version ready on a branch of its own. A box pushes that branch and stops. Whoever takes the pull request after the one ahead has merged finishes it. If GitHub builds the pull request after all, or nothing ahead conflicts with it any more, the keeper takes the label off.

**Add a repository once a worker on a box can get through its checks:** run them there, or push and read them on GitHub. Say in the pull request what you saw. To stop boxes working in a repository, take its name out; workers already running finish.

The list holds names only, in small letters, each once, 50 at most. If it can't be read, the pickup keeps using the last good copy.

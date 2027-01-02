#!/usr/bin/env bash
# Tests for what gh ouro-pr wait does to a pull request that's in a merge queue (#1176). stub-gh.sh answers for gh, so nothing reaches
# GitHub. They run on a Mac too: its bash 3.2 reads a line differently, and there a wait that named two pull requests was taken out.
# shellcheck disable=SC2329 # the helpers below are called as arguments to expect, which shellcheck cannot follow
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script="$here/../ouro-pr.sh"
work="$here/.scratch-$$"
rm -rf "$work"; mkdir -p "$work/bin" "$work/stub"
trap 'rm -rf "$work"' EXIT
ln -s "$here/stub-gh.sh" "$work/bin/gh"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; if [ -n "${2:-}" ]; then sed 's/^/     /' "$2"; fi; fails=1; }
expect() { # expect <exit> <name> <command...>: the command's output lands in $work/out
  local want=$1 name=$2; shift 2
  "$@" >"$work/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then ok "$name"; else bad "$name (exit $got, wanted $want)" "$work/out"; fi
}
check() { local name=$1; shift; if "$@"; then ok "$name"; else bad "$name" "$work/out"; fi; }
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$3', wanted '$2'"; fi; }
logged() { grep -qF -- "$1" "$work/stub/log"; }
lacks() { ! grep -qF -- "$1" "$work/stub/log"; }
outputs() { grep -qF -- "$1" "$work/out"; }
lacks_out() { ! grep -qF -- "$1" "$work/out"; }
NOW=1800000000 # 2027-01-15T08:00:00Z
stub() { rm -rf "$work/stub"; mkdir "$work/stub"; : >"$work/stub/log"; : >"$work/stub/events"; echo open >"$work/stub/state"; }
said() { jq -cn '$ARGS.positional | to_entries | map((.value | split("|")) as $c | {id: "IC_\(.key + 101)", authorAssociation: $c[0], body: $c[1], author: {login: "alice"}, url: "https://github.com/ourostack/example/pull/5#issuecomment-\(.key + 101)"})' --args "$@"; }
# waiting_pr [<association>|<comment>]...: pull request 5, with those comments, numbered from 101.
waiting_pr() { jq -n --argjson comments "$(said "$@")" '{number: 5, state: "OPEN", url: "https://github.com/ourostack/example/pull/5", baseRefName: "main", baseRefOid: "base1", headRefName: "feature", headRefOid: "head1", title: "A change", body: "What it does", comments: $comments}' >"$work/stub/pr"; }
entry() { echo "{\"data\":{\"resource\":{\"state\":\"$1\",\"isInMergeQueue\":$2,\"autoMergeRequest\":null,\"id\":\"PR_5\"}}}"; }
gh_ouro() { (cd "$work" && env -u GH_REPO OURO_SESSION=s OURO_PR_NOW="$NOW" OURO_PR_REREAD_SECONDS=0 OURO_PR_MAIN=1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash "$script" "$@"); }

# A queued pull request can wait for one queued behind it without leaving, because that one's build includes it (#1176).
# The tool's own sentence in a wait that stays.
# shellcheck disable=SC2016 # the backticks are Markdown
stays='It was left in the merge queue, where any green build behind it merges it, because the change is right as it is and its own build failed on something else. If it turns out to be wrong, take it out: `gh ouro-pr wait https://github.com/ourostack/example/pull/5 "<the fix>, because <why>" --take-out` <!-- ouro-stays -->'
# in_queue [<its own required check> [<#12's position> <state> <queue> [<merging strategy>]]]: it is 2nd, and the 3rd and 4th have builds.
# An optional check of its own always fails there, which stops nothing.
in_queue() {
  stub ""; waiting_pr; entry OPEN true >"$work/stub/merge-status"; entry OPEN false >"$work/stub/after-dequeue"
  jq -n --arg own "${1:-FAILURE}" --argjson position "${2:-3}" --arg entry "${3:-AWAITING_CHECKS}" --arg queue "${4:-MQ_1}" --arg strategy "${5:-HEADGREEN}" '
    {mergeQueueEntry: {position: $position, state: $entry, headCommit: {oid: "c"}, mergeQueue: {id: $queue}}} as $it | {data: {
      resource: {mergeQueueEntry: {position: 2, headCommit: {statusCheckRollup: {contexts: {nodes: [{conclusion: "FAILURE", isRequired: false}, {state: "SUCCESS", isRequired: true}, {conclusion: (if $own == "PENDING" then null else $own end), isRequired: true}]}}},
        mergeQueue: {id: "MQ_1", configuration: {mergingStrategy: $strategy},
        entries: {nodes: [{position: 1, headCommit: {oid: "a"}}, {position: 2, headCommit: {oid: "b"}}, {position: 3, headCommit: {oid: "c"}}, {position: 4, headCommit: {oid: "d"}}, {position: 5, headCommit: null}]}}}},
      repository: {nameWithOwner: "ourostack/example", p12: $it, p13: $it}}}' >"$work/stub/queue-place"
}
wait5() { gh_ouro wait 5 "$@"; }
flaky="#12 to merge, because #12 fixes the test that failed here"
the_real_wait="the existing imsg-only correction #12 to merge, because protected queue run 52750433396 failed in unchanged an_update_cut_short with operation would block. Its owner is already shipping the independently proven fix under #20."
# Whether the change is right can't be read from its words, so it asks, and changes nothing meanwhile.
for words in "$the_real_wait" "$flaky" "a fix to this after #12, because it deletes the wrong folder" "ourostack/example#12, because it failed" \
  "https://github.com/ourostack/example/pull/12 to land, because it failed" "the fix that is behind it, because #12 has it" \
  "PRs 11 and 12, because one failed" "PRs 11, 12, because one failed" "#11 and 12 to merge, because one failed" "PRs #11, 9 and 12 to land, because one failed" "either of #11 or 12, because one failed" \
  "PR 12 to merge, because it failed" "PR#12 to merge, because it failed" "pull request 12, because it failed" "#11/#12, because one failed" \
  "#0012 to merge, because agent #007 says so" "#12 and #20 to merge, because #7 needs both"; do
  in_queue
  expect 2 "a wait that names one queued behind it asks ($words)" wait5 "$words"
  check "restarts nothing" lacks "dequeuePullRequest"
  check "writes no wait" lacks "pr comment"
  check "says it can still merge" outputs "NOT WAITING YET: https://github.com/ourostack/example/pull/5 is STILL IN THE MERGE QUEUE"
  check "gives the way to leave it in" outputs "add --stay-for 12"
  check "and the way out, with its cost" outputs "add --take-out. That restarts the 2 builds behind it."
done
in_queue
expect 0 "one that is right as it is stays" wait5 "$flaky" --stay-for 12
check "so the fix's build carries on" lacks "dequeuePullRequest"
check "and says what merges it" outputs "any green build behind it merges it. Taking it out restarts the 2 builds behind it."
check "and the wait is written" logged "Waiting for #12 to merge"
check "with how to take it out" logged '"<the fix>, because <why>" --take-out'
check "and how to rewrite it so that it still stays" logged "--which <the link of this comment> --stay-for 12"
in_queue; expect 0 "one that stays and waits for an answer" wait5 "a person: the owner's answer on #12, because #12 fixes the test that failed here" --stay-for 12
check "its question says it can still merge" grep -qF "it is still in the merge queue and can merge at any time: " "$work/out"
check "and a no takes it out of the queue" grep -qF "If you write it again, put --take-out at the end of that command." "$work/out"
for them in "12,13" "#12" "https://github.com/ourostack/example/pull/12"; do
  in_queue; expect 0 "one that stays for $them" wait5 "$flaky" --stay-for "$them"; check "stays" lacks "dequeuePullRequest"
done
in_queue
expect 0 "one that is wrong comes out, whatever its reason names" wait5 "$flaky" --take-out
check "it leaves the queue" logged "dequeuePullRequest"
check "and says first how many builds that restarts" outputs "Taking it out of the merge queue restarts the 2 builds behind it."
for words in "a fix, because it deletes the wrong folder" "a reader, because other/repo#12 has one" "a reader, because of #14" "a reader, because other/repo/pull/12 has one" \
  "#11 and 12 builds, because it failed" "#11, 12 minutes from now, because it failed" "#11 and 12:30, because it failed" "a reader, because other/repo#11 and 12 have one" "a reader, because agent 12 asked"; do
  in_queue; expect 0 "a wait that names nothing behind it ($words)" wait5 "$words"; check "comes out" logged "dequeuePullRequest"
done
# comes_out <reason> <what>: asked to stay where it can't, and without being asked, it comes out. Run in_queue first.
comes_out() {
  cp "$work/stub/merge-status" "$work/stub/was"; cp "$work/stub/after-dequeue" "$work/stub/was-after"
  expect 0 "$2 comes out" wait5 "$flaky" --stay-for 12
  check "it leaves the queue" logged "dequeuePullRequest"
  check "and says why" outputs "It can't be left in the merge queue: $1"
  mv "$work/stub/was" "$work/stub/merge-status"; mv "$work/stub/was-after" "$work/stub/after-dequeue"; : >"$work/stub/log"
  expect 0 "$2 needs no answer first" wait5 "$flaky"
  check "it leaves the queue too" logged "dequeuePullRequest"
}
for own in PENDING CANCELLED SUCCESS; do
  in_queue "$own"; comes_out "no required check is known to have failed on its own build" "one whose own required check is $own"
done
in_queue FAILURE 1; comes_out "#12 isn't behind it in the queue" "one that waits for a pull request ahead of it"
conflicts() { jq '.data.repository[].mergeQueueEntry?.headCommit = null' "$work/stub/queue-place" >"$work/stub/place"; mv "$work/stub/place" "$work/stub/queue-place"; }
in_queue FAILURE 3 UNMERGEABLE; conflicts; comes_out "#12 isn't behind it in the queue, or can't merge there" "one that waits for a pull request the queue can't merge"
# One whose own build failed there can still land with a green one behind it, as gh ouro-pr status says.
in_queue FAILURE 3 UNMERGEABLE
expect 0 "one that waits for a pull request whose own build failed" wait5 "$flaky" --stay-for 12
check "stays" lacks "dequeuePullRequest"
in_queue FAILURE 3 UNMERGEABLE
expect 2 "and it asks when nothing says which" wait5 "$flaky"
check "and restarts nothing" lacks "dequeuePullRequest"
in_queue FAILURE 3 AWAITING_CHECKS MQ_2; comes_out "#12 isn't behind it in the queue" "one that waits for a pull request in another queue"
in_queue FAILURE 3 AWAITING_CHECKS MQ_1 ALLGREEN; comes_out "its queue needs every build to pass" "one in a queue where each build has to pass"
in_queue; jq '.data.repository.p12.mergeQueueEntry = null' "$work/stub/queue-place" >"$work/stub/place"; mv "$work/stub/place" "$work/stub/queue-place"
comes_out "#12 isn't behind it in the queue" "one that waits for a pull request in no queue"
in_queue; waiting_pr "OWNER|Waiting on a reader, because nobody read it"; comes_out "something else holds it too: https://github.com/ourostack/example/pull/5#issuecomment-101" "one that something else holds as well"
in_queue; rm "$work/stub/queue-place"; comes_out "its queue couldn't be read" "one whose queue can't be read"
check "and says it doesn't know how many builds that restarts" outputs "GitHub didn't say how many"
in_queue; jq 'del(.data.repository.p13)' "$work/stub/queue-place" >"$work/stub/place"; mv "$work/stub/place" "$work/stub/queue-place"
expect 0 "one that waits for two, with one of them elsewhere," wait5 "$flaky" --stay-for 12,13
check "comes out" outputs "It can't be left in the merge queue: #13 isn't behind it"
in_queue; waiting_pr "OWNER|Waiting on #13 to merge, because it failed there <!-- ouro-stays -->"
expect 0 "a second wait that stays" wait5 "$flaky" --stay-for 12
check "takes nothing out" lacks "dequeuePullRequest"
# Its own first line, time and closing lines come back when it is written again from its comment.
in_queue; waiting_pr "OWNER|Waiting on $flaky <!-- ouro-stays -->"
again=$'Waiting on '"$flaky"$'\n\nLook again by: 2027-01-16T08:00Z\nWhat ends the wait: #12 to merge\nWho looks: anyone who finds it due\n\n'"$stays"$'\n\nOnce that has happened, or if nobody is on it any more, anyone can end the wait: `gh ouro-pr merge 5`'
expect 0 "a wait that keeps it queued is written again" wait5 "$again" --hold 101 --stay-for 12
check "and it still stays" lacks "dequeuePullRequest"
same "and says so once" 1 "$(grep -o 'It was left in the merge queue' "$work/stub/log" | wc -l | tr -d ' ')"
in_queue; waiting_pr "OWNER|Waiting on $flaky <!-- ouro-stays -->"
expect 0 "and once it's wrong, the same wait takes it out" wait5 "$again" --hold 101 --take-out
check "it leaves the queue" logged "dequeuePullRequest"
check "and no longer says it stays" lacks "It was left in the merge queue"
in_queue
expect 2 "staying and coming out can't both be asked for" wait5 "$flaky" --stay-for 12 --take-out
expect 2 "--stay-for needs a pull request" wait5 "$flaky" --stay-for soon
expect 2 "in the same repository" wait5 "$flaky" --stay-for https://github.com/other/repo/pull/12
check "and nothing was changed by either" lacks "dequeuePullRequest"
stub ""; waiting_pr; entry OPEN false >"$work/stub/merge-status"
expect 0 "--stay-for outside a queue" wait5 "$flaky" --stay-for 12
check "is only a wait" outputs "It isn't in a merge queue, so --stay-for changes nothing."

# On a Mac, whatever it reads in between, a list of two numbers and a list of comments are still lists.
in_queue
expect 0 "one that stays for two" wait5 "$flaky" --stay-for 12,13
check "stays" lacks "dequeuePullRequest"
check "and was looked up as two" logged "p12:pullRequest(number:12)"
in_queue; jq '.data.repository.p20 = .data.repository.p12' "$work/stub/queue-place" >"$work/stub/place"; mv "$work/stub/place" "$work/stub/queue-place"
expect 2 "a wait that names two behind it asks" wait5 "#12 and #20 to merge, because it needs both"
check "and gives both" outputs "add --stay-for 12,20"
in_queue
expect 0 "a link in other capitals is the same repository" wait5 "$flaky" --stay-for https://github.com/OuroStack/Example/pull/12
check "so it stays" lacks "dequeuePullRequest"
in_queue
expect 0 "zeros before a number change nothing" wait5 "$flaky" --stay-for "#0012"
check "so it stays" lacks "dequeuePullRequest"

# Writing a staying wait again takes nothing out because the queue moved on.
left=$'Waiting on '"$flaky"$'\n\nWhat ends the wait: #12 to merge\n\n'"$stays"$'\n\nTo set a new time or change what it says: `gh ouro-pr wait 5 "<all of it again>" --hold <the link of this comment> --stay-for 12`'
for moved in "PENDING 3" "SUCCESS 3" "FAILURE 1"; do
  # shellcheck disable=SC2086 # two words
  in_queue $moved; waiting_pr "OWNER|$left"
  expect 0 "one that stays is written again ($moved)" wait5 "$left" --hold 101 --stay-for 12
  check "and stays" lacks "dequeuePullRequest"
  check "it says what changed" outputs "The queue has moved on: "
  check "and the wait still says it's there" logged "It was left in the merge queue, where it can merge at any time"
  same "once" 1 "$(grep -o 'It was left in the merge queue' "$work/stub/log" | wc -l | tr -d ' ')"
  check "without calling its own build failed" lacks "its own build failed"
  check "or promising that one behind it merges it" lacks "any green build behind it"
  check "in what it prints too" lacks_out "any green build behind it"
  expect 2 "without saying which is true, it asks" wait5 "$left" --hold 101
  check "and changes nothing" outputs "NOTHING WAS CHANGED"
  check "in the queue" lacks "dequeuePullRequest"
  expect 0 "it comes out when it's wrong" wait5 "$left" --hold 101 --take-out
  check "at once" logged "dequeuePullRequest"
done
in_queue PENDING; waiting_pr "OWNER|$left"
expect 0 "a new wait that can't stay takes it out" wait5 "a reader, because nobody read it"
check "at once" logged "dequeuePullRequest"


# Another wait that doesn't let it stay is named, and nothing passes as fine meanwhile.
other="OWNER|Waiting on a reader, because nobody read it"
for how in "--stay-for 12" ""; do
  in_queue; waiting_pr "OWNER|$left" "$other"
  # shellcheck disable=SC2086 # two words, or none
  expect 2 "a staying wait isn't written again beside another wait ($how)" wait5 "$left" --hold 101 $how
  check "it names that one" outputs "it can merge before that ends: https://github.com/ourostack/example/pull/5#issuecomment-102"
  check "and changes nothing" lacks "--method PATCH"
  check "in the queue" lacks "dequeuePullRequest"
done
for fine in $'OWNER|No longer waiting: read.\n\n<!-- ouro-hold-ended: 102 -->' stays; do
  in_queue
  if [ "$fine" = stays ]; then waiting_pr "OWNER|$left" "$other $stays"; else waiting_pr "OWNER|$left" "$other" "$fine"; fi
  expect 0 "it is once that has ended or stays too" wait5 "$left" --hold 101 --stay-for 12
  check "and it stays" lacks "dequeuePullRequest"
done

# When its comments can't be read, a staying wait stays as it is.
in_queue; waiting_pr "OWNER|$left"; echo 'json comments|issues/5/comments' >"$work/stub/refuse"
expect 1 "a staying wait nobody can read isn't written again" wait5 "$left" --hold 101 --stay-for 12
check "and says so" outputs "So nothing was changed."
check "nothing leaves the queue" lacks "dequeuePullRequest"
check "nothing is written" lacks "--method PATCH"
expect 1 "nor to take it out" wait5 "$left" --hold 101 --take-out
check "but it says how" outputs "To take it out now, run this without --which."
in_queue; echo 'json comments|issues/5/comments' >"$work/stub/refuse"
expect 0 "a new wait comes out when the comments can't be read" wait5 "$flaky" --stay-for 12
check "at once" logged "dequeuePullRequest"

# Only the tool's own sentences go when a wait is written again.
theirs="It was left in the merge queue by mistake, because #12 was late."
in_queue; waiting_pr "OWNER|$left"
expect 0 "a wait with a line that begins the same way" wait5 "$left"$'\n\n'"$theirs"$'\nIt left the merge queue twice before.' --hold 101 --stay-for 12
check "keeps it" logged "$theirs"
check "and the next" logged "It left the merge queue twice before."
in_queue
expect 0 "a wait whose reason is in such a line" wait5 $'#12 to merge\n'"$theirs" --stay-for 12
check "keeps its reason" logged "$theirs"
in_queue
expect 0 "the tool's sentence is no reason" wait5 $'#12 to merge\n\n'"$stays" --stay-for 12
check "so the writer is asked for one" outputs "Say why it waits"
in_queue; waiting_pr "OWNER|Waiting on $flaky"$'\n\nIt left the merge queue after this was written.'
expect 0 "a corrected wait that is written again" wait5 "$flaky"$'\n\nIt left the merge queue after this was written.' --hold 101 --stay-for 12
check "doesn't say it left" lacks "It left the merge queue"

# A staying wait ends in its own comment too, and doesn't say there that it's queued.
in_queue; waiting_pr; expect 0 "a wait that stays" wait5 "$flaky" --stay-for 12
body=$(jq -r '.comments[-1].body' "$work/stub/pr")
stub ""; waiting_pr "OWNER|$body"; entry OPEN false >"$work/stub/merge-status"
expect 0 "it ends" gh_ouro merge 5 --hold 101 --done-waiting "it merged"
check "in its own comment" logged "--method PATCH repos/ourostack/example/issues/comments/101"
check "which no longer says it's queued" lacks "It was left in the merge queue"

# Out of the queue, no standing wait says it's in one.
in_queue; waiting_pr "OWNER|$left" "OWNER|Waiting on a reader, because nobody read it" "OWNER|Waiting on $flaky <!-- ouro-stays -->" $'OWNER|No longer waiting: it merged.\n\n<!-- ouro-hold-ended: 103 -->'
expect 0 "the printed way out takes it out" wait5 "a fix, because it deletes the wrong folder" --take-out
check "and the earlier wait is corrected" logged "--method PATCH repos/ourostack/example/issues/comments/101"
check "it says it left" logged "It left the merge queue after this was written."
check "it still says what it waits on" logged "What ends the wait: #12 to merge"
check "nothing written says it's queued" lacks "It was left in the merge queue"
check "or stays when written again" lacks "--stay-for"
check "another wait is left alone" lacks "issues/comments/102"
check "and so is one that ended" lacks "issues/comments/103"
in_queue; waiting_pr "OWNER|$left"; echo '--method PATCH' >"$work/stub/refuse"
expect 0 "a correction GitHub refuses doesn't stop the wait" wait5 "a fix, because it deletes the wrong folder" --take-out
check "and is said" outputs "Comment 101 still says it was left in the merge queue"

# gh ouro-pr merge doesn't call a queued one safe.
in_queue; waiting_pr "OWNER|$left"
expect 1 "merge refuses one that waits" gh_ouro merge 5
check "and says it can still merge" outputs "STILL IN THE MERGE QUEUE, so it can merge before that"
check "with what it waits on" outputs "- Waiting on #12 to merge"
in_queue; waiting_pr "OWNER|$left"; entry OPEN false >"$work/stub/merge-status"
expect 1 "outside a queue it refuses too" gh_ouro merge 5
check "in the usual words" outputs "It merges once everything it waits on has ended:"

# A dry run says what the real one would do.
in_queue; expect 2 "a dry run asks" wait5 "$flaky" --dry-run; check "in the same words" outputs "NOT WAITING YET"
in_queue; expect 0 "a dry run of one that stays" wait5 "$flaky" --stay-for 12 --dry-run
check "says it stays" outputs "It stays in the merge queue"
check "and shows that wait" outputs "It was left in the merge queue"
in_queue; expect 0 "a dry run of one that comes out" wait5 "$flaky" --take-out --dry-run
check "says what that restarts" outputs "This would take it out of the merge queue, which restarts the 2 builds behind it."
check "and shows a wait that doesn't say it stays" lacks_out "It was left in the merge queue"
in_queue PENDING; expect 0 "a dry run of one that can't stay" wait5 "$flaky" --stay-for 12 --dry-run
check "says why" outputs "It can't be left in the merge queue: no required check"
check "none of it takes anything out" lacks "dequeuePullRequest"
check "or writes anything" lacks "pr comment"

[ "$fails" = 0 ] && echo "all passed"
exit "$fails"

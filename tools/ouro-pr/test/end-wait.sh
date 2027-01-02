#!/usr/bin/env bash
# gh ouro-pr end-wait ends a wait on a pull request or an issue and merges nothing (#1526). The gh here keeps the comments in a file, so what a run
# wrote can be read again, and fails on anything that merges.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); script=$here/../ouro-pr.sh
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT; mkdir "$work/bin"
cat >"$work/bin/gh" <<'GH'
#!/bin/bash
# $S/comments: [{id, on, body, login, texts: [{diff, login}], association}], newest text first in texts. $S/refuse: a pattern GitHub refuses.
echo "$*" | tr '\n' ' ' >>"$S/log"; echo >>"$S/log"
[ ! -s "$S/refuse" ] || ! grep -qE -f "$S/refuse" <<<"$*" || { echo "gh: refused (HTTP 403)" >&2; exit 1; }
last=${*: -1}; save() { jq "$@" "$S/comments" >"$S/new" && mv "$S/new" "$S/comments"; }
field() { local a; for a; do case $a in body=*) printf '%s' "${a#body=}"; return ;; esac; done; }
change() { save --argjson id "$1" --arg body "$2" --arg who "$3" 'map(if .id == $id then .texts = [{diff: $body, login: $who}] + (if .texts == [] then [{diff: .body, login}] else .texts end) | .body = $body else . end)'; }
case "$*" in
  "pr view "*"--json url --jq .url") n=$(sed -E 's#.*/pull/([0-9]+).*#\1#; s#.*/##' <<<"$3"); [ "$n" = 7 ] && { echo "no pull request" >&2; exit 1; }; echo "https://github.com/o/r/pull/$n" ;;
  "api -i repos/ourostack/.github") echo '{}' ;;
  "api user --jq .login") echo agents ;;
  "api repos/"[oO]/[rR]"/issues/"[78]" --jq "*) n=${2##*/}; jq -nr --arg n "$n" '{state: "open", html_url: "https://github.com/o/r/issues/\($n)"} | '"$last" ;;
  "api repos/"[oO]/[rR]"/issues/5 --jq "*) jq -nr '{state: "open", pull_request: {}, html_url: "https://github.com/o/r/pull/5"} | '"$last" ;;
  "pr view https://github.com/o/r/pull/5 --json comments --jq "*)
    jq '{comments: [.[] | select(.on == 5) | {id: "N\(.id)", url: "https://github.com/o/r/pull/5#issuecomment-\(.id)", body, authorAssociation: (.association // "MEMBER"), author: {login}}]}' "$S/comments" | jq -r "$last" ;;
  "api repos/o/r/issues/comments/"*" --jq "*)
    jq -e --arg id "$(sed -E 's#.*comments/([0-9]+).*#\1#' <<<"$*")" '.[] | select("\(.id)" == $id) | {id, node_id: "N\(.id)", body, user: {login}, author_association: (.association // "MEMBER"), issue_url: "https://api.github.com/repos/o/r/issues/\(.on)"}' "$S/comments" | jq -r "$last" ;;
  "api --method PATCH repos/o/r/issues/comments/"*)
    id=$(sed -E 's#.*comments/([0-9]+).*#\1#' <<<"$*" | head -1)
    [ ! -s "$S/meanwhile" ] || { change "$id" "$(cat "$S/meanwhile")" somebody; rm "$S/meanwhile"; }
    change "$id" "$(field "$@")" agents; echo "https://github.com/o/r/issues/7#issuecomment-$id" ;;
  "api graphql -f id=N"*)
    jq -e --arg id "$(sed -E 's/.*id=N([0-9]+) .*/\1/' <<<"$*" | head -1)" '.[] | select("\(.id)" == $id) | {data: {viewer: {login: "agents"}, node: {databaseId: .id, body, viewerDidAuthor: (.login == "agents"), userContentEdits: {nodes: [.texts[] | {diff, editor: {login}}]}}}}' "$S/comments" | jq -r "$last" ;;
  "api graphql "*isInMergeQueue\}*) echo false ;;
  "api graphql "*) echo off ;;
  "pr comment https://github.com/o/r/pull/5 --body "*) save --arg body "$last" '. + [{id: 90, on: 5, body: $body, login: "agents", texts: []}]'; echo "https://github.com/o/r/pull/5#issuecomment-90" ;;
  "pr merge --disable-auto "*) ;;
  *) echo "unexpected gh call: $*" >&2; echo "$*" >>"$S/unexpected"; exit 1 ;;
esac
GH
chmod +x "$work/bin/gh"; export S=$work/s; fails=0
world() { # world <on> <login> <body> ...: these comments, numbered from 101
  rm -rf "$S"; mkdir "$S"; : >"$S/log"; echo '[]' >"$S/comments"; local id=101
  while [ $# -gt 0 ]; do jq --argjson id "$id" --argjson on "$1" --arg who "$2" --arg body "$3" '. + [{id: $id, on: $on, login: $who, body: $body, texts: []}]' "$S/comments" >"$S/new"; mv "$S/new" "$S/comments"; id=$((id + 1)); shift 3; done
}
ouro() { OURO_PR_MAIN=1 OURO_PR_NOW=1800000000 OURO_PR_REREAD_SECONDS=0 PATH="$work/bin:$PATH" /bin/bash "$script" "$@" >"$work/out" 2>&1; }
ok() { echo "ok   $1"; }
bad() { fails=1; echo "FAIL $1"; sed 's/^/       /' "${2:-$work/out}" | head -20; }
expect() { local want=$1 name=$2 code=0; shift 2; ouro "$@" || code=$?; if [ "$code" = "$want" ]; then ok "$name"; else bad "$name: exit $code, not $want"; fi; }
says() { if grep -qF -- "$2" "$work/out"; then ok "$1"; else bad "$1"; fi; }
never_says() { if grep -qF -- "$2" "$work/out"; then bad "$1"; else ok "$1"; fi; }
body() { jq -r --argjson id "$1" '.[] | select(.id == $id) | .body' "$S/comments"; }
same() { if [ "$2" = "$3" ]; then ok "$1"; else printf 'got:\n%s\nwanted:\n%s\n' "$3" "$2" >"$work/diff"; bad "$1" "$work/diff"; fi; }
merges_nothing() { if grep -E "^(pr merge|api .*(pulls/[0-9]+/merge|mutation))" "$S/log" | grep -qv -- --disable-auto; then bad "$1" "$S/log"; else ok "$1"; fi; }
held() { OURO_PR_LIB=1 OURO_PR_MAIN=1 PATH="$work/bin:$PATH" /bin/bash -c 'source "$1"; holds https://github.com/o/r/pull/5' _ "$script" | sed -n 's/^on \([0-9]*\) .*/\1/p' | paste -sd' ' -; }
code() { sed -n 's/.*--read \([0-9a-f]\{10\}\).*/\1/p' "$work/out" | head -1; }
ends() { # ends <exit> <name> <command ...>: the first run shows the comment and ends nothing, and the second has its code. Both outputs are kept.
  local want=$1 name=$2 first=0; shift 2; cp "$S/comments" "$S/before"; ouro "$@" || first=$?; cp "$work/out" "$work/shown"
  if [ "$first" = 1 ] && [ -n "$(code)" ] && cmp -s "$S/before" "$S/comments"; then ok "$name: read first"; else bad "$name: read first (exit $first)"; fi
  expect "$want" "$name" "$@" --read "$(code)"; cat "$work/out" >>"$work/shown"; mv "$work/shown" "$work/out"
}
PULL=https://github.com/o/r/pull/5 ISSUE=https://github.com/o/r/issues/7 TIME="Look again by: 2027-01-16T08:00Z"

# On a pull request.
world 5 agents "nothing"
ouro wait 5 "a person: a reader, because nobody has read it. $TIME"
same "a wait says how to end it without merging" 1 "$(body 90 | grep -cF "to merge nothing, \`gh ouro-pr end-wait $PULL \"<what came of it>\"\`")"
same "the wait stands" 90 "$(held)"
ends 0 "it ends by the pull request's number" end-wait 5 "read, nothing found"
same "nothing holds it now" "" "$(held)"
same "in its own comment" "No longer waiting: read, nothing found" "$(body 90 | head -1)"
merges_nothing "and nothing merges"
says "it says what merges it" "gh ouro-pr merge $PULL"
expect 0 "ending it twice is no fault" end-wait 5 "read" --which 90
says "and says so" "ended already"
# One that main wrote before this, whose last lines name only merge.
world 5 agents $'Waiting for #9 to merge, because this needs it\n\n'"$TIME"$'\nWho looks: anyone who finds it due\n\nOnce that has happened, or if nobody is on it any more, anyone can end the wait: `gh ouro-pr merge '"$PULL"$' --done-waiting "<what came of it>"`\nTo set a new time or change what it says: `gh ouro-pr wait '"$PULL"$' "<all of it again>" --which <the link of this comment>`'
ends 0 "an older wait ends by its comment's link" end-wait "$PULL#issuecomment-101" "#9 merged"
same "in its own comment too" "No longer waiting: #9 merged" "$(body 101 | head -1)"
same "with no second comment" 1 "$(jq length "$S/comments")"
# One that somebody typed is ended by a new comment, as merge --done-waiting does.
world 5 somebody "Waiting on ten runs, because it failed once"
ends 0 "one that somebody typed" end-wait "$PULL" "ten of ten passed"
same "keeps its words" "Waiting on ten runs, because it failed once" "$(body 101)"
same "and has ended" "" "$(held)"
# Several.
world 5 somebody "Waiting on ten runs" 5 somebody "Waiting on a look"
expect 1 "of two waits it asks which" end-wait 5 "done"
says "and shows both" "- Waiting on a look"
never_says "without calling it unmerged" "not merged"
same "and ends neither" "101 102" "$(held)"
ends 0 "one of two, by its link alone" end-wait "$PULL#issuecomment-102" "looked"
same "ends that one" 101 "$(held)"
says "and says what still holds it" "- Waiting on ten runs"
merges_nothing "and nothing merges then either"
world 5 agents "Pushed."
expect 1 "with no wait on it" end-wait 5 "done"
says "it says so" "no wait stands on"
# Somebody changes it in the same moment.
world 5 agents "nothing"; ouro wait 5 "a person: a reader, because nobody has read it"
echo "Waiting for a person: two readers" >"$S/meanwhile"
ends 1 "a wait changed in the same moment isn't ended" end-wait 5 "read"
same "and has the other's words" "Waiting for a person: two readers" "$(body 90)"
says "it says to read that first" "Read it, then run the same command again"

# wait --which changes a wait's first line and its time where they stand, and nothing else. Writing the whole comment anew lost stops in three ways.
again() { local cmd; cmd=$(sed -n '/^gh ouro-pr wait /,/ --which [0-9]*$/p' "$work/out"); gh() { shift; ouro "$@"; }; if [ -n "$cmd" ]; then eval "$cmd"; else bad "it suggests a command"; fi; unset -f gh; }
rest_of() { body "$1" | sed 1d | grep -v '^Look again by:'; }
LATER="Look again by: 2027-01-17T08:00Z"
for more in "Do not merge before Ari has looked at it." "It also needs #4 first." "Hold: h1:publish" "It's Ari's \$HOME \`look\` \"first\" \\ !"; do
  world 5 agents "nothing"; ouro wait 5 "#9 to merge, because this needs it. $TIME"$'\n'"$more"; was=$(body 90)
  expect 1 "one with more in it: $more" end-wait 5 "#9 merged"
  says "shows that" "$more"; same "and holds" 90 "$(held)"; again
  same "the command it suggests, run as it is, changes nothing" "$was" "$(body 90)"
  ouro wait 5 "#4 to merge, because #9 needs it. $LATER" --which 90
  same "a new first line" "Waiting for #4 to merge, because #9 needs it." "$(body 90 | head -1)"
  same "and a new time" 1 "$(body 90 | grep -cxF "$LATER")"; same "in place of the old one" 0 "$(body 90 | grep -cxF "$TIME")"
  same "leave that, word for word" 1 "$(body 90 | grep -cxF -- "$more")"; same "and the tool's own lines" 1 "$(body 90 | grep -c '^Once that has happened')"
  same "and it holds still" 90 "$(held)"; same "in the same comment" 2 "$(jq length "$S/comments")"
done
same "what ends it follows the first line" 1 "$(body 90 | grep -c '^What ends the wait: #4 closing')"
world 5 agents $'Waiting on #3 DO NOT MERGE THIS\n\n'"$TIME"; was=$(body 101); ouro end-wait 5 "#3 merged"; again
same "a stop in the first line is kept too" "$was" "$(body 101)"
ouro wait 5 "#4 to merge" --which 101; says "and shown when it is replaced" "#3 DO NOT MERGE THIS"
# A claim's marker below a typed wait: "Waiting for" above it is a claim's wait, which holds no merge.
world 5 somebody $'Waiting on #3\n'"$TIME"$'\n\n<!-- ouro-claim: s -->'
ouro wait 5 "#4 to merge, because #3 needs it. $LATER" --which 101
same "a wait above a claim's marker holds still" 101 "$(held)"; same "with its marker" 1 "$(body 101 | grep -cxF '<!-- ouro-claim: s -->')"
# A Hold: that stands apart counts by itself, and mustn't end up right below a time.
for apart in $'Waiting on #3\n\nHold: h1:build\n\n'"$TIME" $'Waiting on #3\nHold: h1:build' $'Waiting on #3, as planned. '"$TIME"$'\nHold: h1:build' $'Waiting on #3\n'"$TIME"$'\n\nHold: h1:build'; do
  world 5 agents "$apart"; ouro wait 5 "#4 to merge, because #3 needs it. $LATER" --which 101
  same "a hold that stood apart stands apart: ${apart//$'\n'/ / }" 0 "$(body 101 | grep -A1 '^Look again by:' | grep -c '^Hold:')"
  same "once" 1 "$(body 101 | grep -c '^Hold: h1:build$')"; same "with one time" 1 "$(body 101 | grep -ci 'look again by:')"
  ouro end-wait 5 "#4 merged"; same "so it gets no code" "" "$(code)"
done
# One right below the wait's time belongs to the wait, stays there, and ends with it.
world 5 agents $'Waiting on #3, as planned.\n\n'"$TIME"$'\nHold: h1:build'
ouro wait 5 "#4 to merge, because #3 needs it"$'\n'"$LATER" --which 101
same "a wait's own hold stays below its time" "Hold: h1:build" "$(body 101 | grep -A1 "^$LATER\$" | tail -1)"
same "once, too" 1 "$(body 101 | grep -c '^Hold:')"
ends 0 "and ends with it" end-wait 5 "#4 merged"
# Words behind the tool's own last lines are somebody's.
for line in "Once that has happened" "To set a new time"; do
  world 5 agents "nothing"; ouro wait 5 "#9 to merge, because this needs it. $TIME"
  jq --arg line "$line" '(.[] | select(.id == 90) | .body) |= (split("\n") | map(if startswith($line) then . + " Do not merge before Ari has looked." else . end) | join("\n"))' "$S/comments" >"$S/new"; mv "$S/new" "$S/comments"
  ouro end-wait 5 "#9 merged"; says "words behind \"$line\" are shown" "Do not merge before Ari has looked."; again
  ouro wait 5 "#4 to merge, because #9 needs it. $LATER" --which 90
  same "and stay" 1 "$(body 90 | grep -c 'Do not merge before Ari has looked[.]')"
done
# What is new is added, once, and everything typed stays.
typed=$'**Waiting on** #3, as planned.\n'"$TIME"$'\n\nSome words.\n\n```\nmake test\n```\n- a list'
world 5 agents "$typed"; was=$(rest_of 101)
expect 0 "a typed wait gets a new first line and time" wait 5 "#4 to merge, because #3 needs it. $LATER" --which 101
same "and keeps every other line, and no more" "$was" "$(rest_of 101)"
same "opening with the word it had" "Waiting on #4 to merge, because #3 needs it." "$(body 101 | head -1)"
ouro wait 5 "#4 to merge, because #3 needs it. $TIME"$'\nChecked: #4 is red.\n\n```\nmake test\n```\n\n```\nmake other\n```' --which 101
same "a new line is added" 1 "$(body 101 | grep -cxF 'Checked: #4 is red.')"
same "code that is there isn't added again" 1 "$(body 101 | grep -cxF 'make test')"; same "and new code is whole" $'```\nmake other\n```' "$(body 101 | grep -B1 -A1 '^make other$')"
was=$(body 101); ouro wait 5 "$(body 101 | sed '1s/^Waiting on //')" --which 101; same "all of it written again changes nothing" "$was" "$(body 101)"
ouro wait 5 "#6 to merge, because #3 needs it" --which 101; same "without a new time it keeps the one it has" 1 "$(body 101 | grep -cxF "$TIME")"
says "it says that the rest still stands" "Everything else in it stands"
world 5 agents $'Waiting on #3\nLook again by: 2027-01-14T08:00Z'; ouro wait 5 "#4 to merge, because #3 needs it" --which 101
same "but not one that has passed" 0 "$(body 101 | grep -c '2027-01-14')"; same "and has one" 1 "$(body 101 | grep -c '^Look again by: 2027-01-15T')"
# Lines that count by themselves, in more ways to write them.
for own in "Hold: h1:publish." "Hold: h1:publish (Ari)" "## Blocked on the owner" "2. Waiting for the owner" "- [ ] Waiting for the owner" "> - **Blocked by** #4"; do
  for where in "$TIME"$'\n'"$own" "$TIME"$'\n\n'"$own"; do
    world 5 agents $'Waiting on #3, as planned.\n'"$where"; ouro end-wait 5 "#3 merged"; same "no code for a wait with its own line: ${where//$'\n'/ / }" "" "$(code)"; says "and it says why" "count by themselves"
  done
done
for plain in "#9 to merge, because this needs it" "a date: the offer opens then. Look again by: 2027-01-16T08:00Z" $'a reader, because nobody else has read it\nWho starts: the writer' \
  $'https://github.com/o/r/actions/runs/7 to pass, because it failed once\nChecked: it still runs'; do
  world 5 agents "nothing"; ouro wait 5 "$plain"
  ends 0 "a wait as the tool writes it: ${plain%%$'\n'*}" end-wait 5 "done"
  same "ends" "" "$(held)"
done
# An old link can lead to a wait that was rewritten since, so what it says now is shown.
world 5 agents "nothing"; ouro wait 5 "#9 to merge, because this needs it"; ouro wait 5 "a person: the owner, because only they know" --which 90
ends 0 "a wait that was rewritten since" end-wait "$PULL#issuecomment-90" "the owner answered"
says "is shown as it is now" "Waiting for a person: the owner, because only they know"
never_says "not as it was" "#9 to merge"
# An outcome nobody filled in.
for empty in "<what came of it>" "what came of it" " <What came of it> "; do
  world 5 somebody "Waiting on ten runs" 7 agents "Blocked by: #3"
  expect 2 "an outcome that was never filled in: $empty" end-wait 5 "$empty"
  expect 2 "nor on an issue" end-wait "$ISSUE#issuecomment-102" "$empty"
  expect 2 "nor with the one that merges" merge 5 --done-waiting "$empty"
  same "so nothing is asked of GitHub" "" "$(grep -v "^api -i" "$S/log")"
done
world 5 somebody "Waiting on ten runs"
ends 0 "an outcome that has those words among others" end-wait 5 "nobody knows what came of it"

# The code is of one comment and what it says, so it ends nothing that was written since, and no other.
long=$(awk 'BEGIN { for (i = 1; i <= 30; i++) printf "Line %d explains it with some_file_name and more.\n", i }')
for on in 5 7; do
  target=$PULL; [ "$on" = 5 ] || target=$ISSUE
  says_all="Waiting on ten runs, which began at noon. Ari has read it."$'\n'"$long"
  world "$on" agents "$says_all"
  expect 1 "first it shows the comment (#$on)" end-wait "$target#issuecomment-101" "ten of ten passed"
  same "all of it, as it was written" 31 "$(grep -cE '^  (Waiting on ten runs, which began at noon. Ari has read it.|Line [0-9]+ explains it with some_file_name)' "$work/out")"
  same "with the code before it, so the end of it alone doesn't give that" 1 "$(grep -nE -- '--read [0-9a-f]{10}|Line 1 explains' "$work/out" | head -1 | grep -c -- '--read')"
  says "harmless words need no edit by hand" "nobody has to edit the comment by hand"
  if [ "$on" = 7 ]; then
    says "for what still counts, an issue's comment keeps its opening, word for word" 'starts with "Waiting for <what still counts>"'
    says "and its time" 'keep its "Look again by:" line with a time'
    says "and loses only what is over" "take out only what is over"
  fi
  same "and nothing ends" "$says_all" "$(body 101)"; seen=$(code)
  expect 1 "another code ends nothing" end-wait "$target#issuecomment-101" "ten of ten passed" --read 0123456789
  says "and shows it again" "Line 30 explains"
  same "nor does it write" 1 "$(jq length "$S/comments")"
  jq '.[0].body += "\nDo not start before Ari has looked."' "$S/comments" >"$S/new"; mv "$S/new" "$S/comments"
  expect 1 "nor the code of what it said before" end-wait "$target#issuecomment-101" "ten of ten passed" --read "$seen"
  says "it says that it has changed" "changed since"
  says "and shows what is new" "Do not start before Ari has looked."
  expect 0 "the code of what it says now does" end-wait "$target#issuecomment-101" "ten of ten passed" --read "$(code)"
  if [ "$on" = 5 ]; then same "the wait has ended" "" "$(held)"; merges_nothing "and nothing merges"
  else same "the wait has ended" "No longer waiting: ten of ten passed" "$(body 101 | head -1)"; same "with all of it as a quote" 1 "$(body 101 | grep -c '^> Do not start before Ari has looked.')"; fi
done
world 5 somebody "Waiting on ten runs. See the log." 5 somebody "Waiting on ten runs. See the log."
ouro end-wait "$PULL#issuecomment-101" "passed"; seen=$(code)
expect 1 "the code of one comment doesn't end another with the same words" end-wait "$PULL#issuecomment-102" "passed" --read "$seen"
world 5 somebody "Waiting on ten runs. See the log."; ouro end-wait 5 "passed"; seen=$(code)
jq '.[0].body = "Waiting on the owner"' "$S/comments" >"$S/new"; mv "$S/new" "$S/comments"
expect 1 "nor does it end another wait that took its place" end-wait 5 "passed" --read "$seen"
same "which still holds" 101 "$(held)"
expect 2 "--read needs a code" end-wait 5 "passed" --read
expect 2 "and not something else" end-wait 5 "passed" --read yes
# Some lines hold, stop or release something by themselves. No --read ends those with the wait.
for own in "Hold: h1:publish" "Do not publish." "<!-- ouro-claim-release: s -->" "Blocked on the owner: the price." "- **Waiting for** the owner" "$TIME"; do
  world 7 agents $'Blocked on #3, as planned.\n'"$TIME"$'\n\n'"$own" 5 agents $'Waiting on #3, as planned.\n'"$TIME"$'\n\n'"$own"
  ouro end-wait "$ISSUE#issuecomment-101" "#3 merged"; same "a line that counts by itself gives no code: $own" "" "$(code)"
  says "it says why" "count by themselves"; never_says "and offers no code" "--read"
  expect 1 "nor does a code end it: $own" end-wait "$ISSUE#issuecomment-101" "#3 merged" --read "$(printf '%s\n%s\n' 101 "$(jq '.[0].body' "$S/comments")" | git hash-object --stdin | cut -c1-10)"
  ouro end-wait "$PULL#issuecomment-102" "#3 merged"; same "nor on a pull request" "" "$(code)"
  same "and both stay" "$(printf '%s' $'Blocked on #3, as planned.\n'"$TIME"$'\n\n'"$own")" "$(body 101)"
done
# An example of a ready line in code isn't work that is ready, and a wait that was read through can have one.
world 7 agents $'Waiting for #9, as planned.\n'"$TIME"$'\n\n```\nReady for review: https://github.com/o/r/commit/ffffffffffffffffffffffffffffffffffffffff\n```'
ouro end-wait "$ISSUE#issuecomment-101" "#9 merged"; ouro end-wait "$ISSUE#issuecomment-101" "#9 merged" --read "$(code)"
same "a ready line in code stays a quote" 0 "$(body 101 | grep -c '^Ready for review')"

# On an issue.
blocked=$'Blocked on protected delivery for #6038.\n\n'"$TIME"$'\nHold: h1:build'
for opens in "$blocked" $'**Waiting for #9** to merge\n\n'"$TIME" "Waiting on the owner's answer" "Blocked by: #3" "Waiting for #9 to merge, because this needs its table." \
  $'Waiting for a person: the owner, https://github.com/o/r/issues/5\n\n'"$TIME"$'\nChecked: nobody has answered yet.\n\nFrom Slugger, an agent.\n<!-- ouro-drain-status: desk-issue-drain -->'; do
  world 7 agents "$opens" 7 agents "Pushed."
  ends 0 "an issue's wait: ${opens%%$'\n'*}" end-wait "$ISSUE#issuecomment-101" "answered on #5691"
  same "its comment says that it's over" "No longer waiting: answered on #5691" "$(body 101 | head -1)"
  same "and every word it said is in it as a quote" "$opens" "$(body 101 | sed -n 's/^> \{0,1\}//p')"
  for line in "${opens%%$'\n'*}" "$(tail -1 <<<"$opens")"; do says "what it said is shown" "$line"; done
  same "nothing else was written" "Pushed." "$(body 102)"
  expect 0 "and again is no fault" end-wait "$ISSUE#issuecomment-101" "answered"
done
for stop in "Stop. I want to look first." "Please wait with this." "Hold: h1:publish" "I'm waiting for a reader."; do
  world 7 agents "$stop"
  expect 1 "not a wait: $stop" end-wait "$ISSUE#issuecomment-101" "done"
  same "so it's as it was" "$stop" "$(body 101)"
done
world 7 somebody "$blocked"
expect 1 "another account's words" end-wait "$ISSUE#issuecomment-101" "done"
same "are left to them" "$blocked" "$(body 101)"
says "and it says who can" "@somebody"
claim=$'Claimed by s: building this now.\n\n<!-- ouro-claim: s -->\n\nWaiting for #9\n'"$TIME"
world 7 agents "$claim" 7 agents $'Waiting for #9\n'"$TIME"$'\n\n<!-- ouro-claim: s -->'
for id in 101 102; do
  expect 1 "a claim's own wait ($id)" end-wait "$ISSUE#issuecomment-$id" "done"
  says "is its holder's" "gh ouro-pr claim $ISSUE --says"
done
same "and stays" "$claim" "$(body 101)"
world 7 agents "$blocked"; echo "Blocked on something worse." >"$S/meanwhile"
ends 1 "one changed in the same moment" end-wait "$ISSUE#issuecomment-101" "done"
same "has the other's words" "Blocked on something worse." "$(body 101)"
world 7 agents "$blocked"; echo "method PATCH" >"$S/refuse"
ends 1 "when GitHub refuses the edit" end-wait "$ISSUE#issuecomment-101" "done"
says "it says that the wait still stands" "still stands"
same "and writes no comment, which would end nothing on an issue" 1 "$(jq length "$S/comments")"
world 7 agents "$blocked"
expect 2 "an issue without the comment's link" end-wait "$ISSUE" "done"
says "asks for that link" "the link of the waiting comment"
expect 1 "a comment of another issue" end-wait "https://github.com/o/r/issues/8#issuecomment-101" "done"
same "is left alone" "$blocked" "$(body 101)"
# A pull request's comment has an issue's link in GitHub's API and mails.
world 5 somebody "Waiting on ten runs"
ends 0 "a pull request's comment under its issue link" end-wait "https://github.com/o/r/issues/5#issuecomment-101" "passed"
same "is ended as a pull request's" "" "$(held)"

# Nothing tells a stop from a wait by its words: three readers in turn found stops that were missed. So all of it is shown, always.
refuses() { # refuses <what is left over> <the comment>
  world 7 agents "$2"
  expect 1 "ends nothing in one run: ${1:0:60}" end-wait "$ISSUE#issuecomment-101" "#9 merged"
  same "so it's left as it is" "$2" "$(body 101)"
  says "and that is shown" "$1"
}
refuses "Do not start this before Ari has looked at it himself." "Blocked on #3. Do not start this before Ari has looked at it himself."
# The stop is in the first line here, so nobody may be told to take that line out.
never_says "and nobody is told to take out a line that holds it" "its first line"
says "but to keep it a wait for what still counts" 'starts with "Waiting for <what still counts>"'
refuses "Blocked on #3 DO NOT MERGE THIS" "Blocked on #3 DO NOT MERGE THIS"
refuses "Waiting for #9" "Waiting for #9"
refuses "It also needs #4 first." $'Blocked on #3.\nIt also needs #4 first.'
refuses "Ari looks at it himself first" $'Blocked on #3\n'"$TIME"$'\n\n- Ari looks at it himself first'
refuses "and on Ari" "Blocked on #3 and on Ari's own look"
refuses "then Ari looks" "Blocked on #3, then Ari looks"
refuses "#4" "Blocked on #3 #4"
refuses "Ari has to see it" "Blocked on #3, because it needs the table. Ari has to see it"
refuses "nobody starts" $'Blocked on #3\n'"$TIME"$'\nChecked: #3 is open. Until Ari looks nobody starts'
refuses "Look again by: 2027-01-17T08:00Z" $'Blocked on two things.\n\n'"$TIME"$'\nHold: h1:build\nLook again by: 2027-01-17T08:00Z\nHold: h2:rollout'
refuses "Hold: h1:publish" $'Blocked on #3\n'"$TIME"$'\nHold: h1:publish'
refuses "Hold: h1:build" $'Blocked on #3\n\nHold: h1:build'
refuses "Look again by: when Ari says so" $'Blocked on #3\nLook again by: when Ari says so'
refuses "ouro-claim-release: s" $'Waiting for #9\n\n<!-- ouro-claim-release: s -->'
refuses "nobody builds this" $'Blocked on #3\n\n<!-- nobody builds this -->'
refuses "make test" $'Blocked on #3\n\n```\nmake test\n```'
refuses "Ready for review: when Ari has looked" $'Blocked on #3\n\nReady for review: when Ari has looked'
# A long comment: grep -q stops at the first stop it finds, and under pipefail what was still writing to it then made that look like no stop at all.
refuses "Stop. Nobody builds this yet." $'Blocked on #3.\nStop. Nobody builds this yet.\n'"$(awk 'BEGIN { for (i = 0; i < 55; i++) { for (k = 0; k < 999; k++) printf "\303\251"; print "" } }')"
events() { OURO_PR_LIB=1 OURO_PR_MAIN=1 /bin/bash -c 'source "$1"; jq "[.[] | {body, created_at: \"2027-01-15T01:00:00Z\", updated_at: \"2027-01-15T01:00:00Z\", author_association: \"MEMBER\", user: {login}, html_url: \"u\"}]" "$S/comments" | jq -r "$comment_jq"' _ "$script"; }
ready="Ready for review: https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567"
world 7 agents $'Waiting for #9\n'"$TIME"$'\n\n'"$ready"
same "work that is ready waits" 1 "$(events | grep -c '^ready|.*held')"
ends 0 "and once the wait ends" end-wait "$ISSUE#issuecomment-101" "#9 merged"
same "it's ready" "1 0" "$(events | grep -c '^ready|') $(events | grep -c '^ready|.*held')"
world 7 agents $'Waiting for #9\n'"$TIME"$'\n\n  '"$ready"
ends 0 "a ready line that is indented" end-wait "$ISSUE#issuecomment-101" "#9 merged"
same "is still found" "0123456789abcdef0123456789abcdef01234567" "$(events | sed -n 's/^ready|[^|]*|[^|]*|[^|]*|\([0-9a-f]*\).*/\1/p')"
world 7 agents "Blocked on $(printf '%064950d' 0)"
ends 1 "one too long for GitHub once it's quoted" end-wait "$ISSUE#issuecomment-101" "done"
says "says so, because later won't help" "too long"

# What it's given. Without a target it once went on to publish the branch it stood on.
for none in "" " "; do
  world 5 somebody "Waiting on ten runs"
  expect 2 "an empty target ('$none')" end-wait "$none" "read"
  same "asks GitHub for nothing" "" "$(grep -v "^api -i" "$S/log")"
done
for other in "$PULL/#issuecomment-999" "$PULL/commits/abc123#discussion_r55" "$PULL/files/a1..b2#issuecomment-999" "http://github.com/o/r/pull/5#issuecomment-999" "https://www.github.com/o/r/pull/5#issuecomment-999" \
  "https://GitHub.com/o/r/pull/5#issuecomment-999" "o/r#5#issuecomment-999" "$PULL?x=1#issuecomment-999" "$PULL/files#issuecomment-999" "$PULL#discussion_r55" "$PULL#pullrequestreview-9" "$PULL#issuecomment-999"; do
  world 5 somebody "Waiting on ten runs"
  ouro end-wait "$other" "read"; same "a link to something else ends nothing: ${other#"$PULL"}" 101 "$(held)"
done
world 5 somebody "Waiting on ten runs"
for own in "$PULL/files?x=1#issuecomment-101" "$PULL/#issuecomment-101" "https://GitHub.com/o/r/pull/5#issuecomment-101"; do
  world 5 somebody "Waiting on ten runs"
  ends 0 "its own link in another form: $own" end-wait "$own" "passed"
  same "ends it" "" "$(held)"
done
world 5 somebody "Waiting on ten runs"
expect 2 "-R beside a link" end-wait "http://github.com/o/r/pull/5" "passed" -R z/z
same "ends nothing" 101 "$(held)"
world 5 agents "nothing"; ouro wait 5 "a person: a reader, because nobody has read it"
ends 0 "a link in other capitals" end-wait "https://github.com/O/R/pull/5#issuecomment-90" "read"
same "ends a wait in its own comment all the same" 2 "$(jq length "$S/comments")"
world 7 agents "$blocked"
expect 2 "nothing said" end-wait "$ISSUE#issuecomment-101"
expect 2 "only spaces said" end-wait "$ISSUE#issuecomment-101" "  "
expect 2 "two comments named" end-wait "$ISSUE#issuecomment-101" "done" --which 102
ends 0 "a dry run" end-wait "$ISSUE#issuecomment-101" "done" --dry-run
same "writes nothing" "$blocked" "$(body 101)"
ends 0 "another wait's marker in what came of it" end-wait "$ISSUE#issuecomment-101" $'see <!-- ouro-hold-ended: 55 -->\n```\ncode'
same "can't be taken for this one's" 1 "$(body 101 | grep -c '<!-- ouro-hold-ended: ')"
world 7 agents "$blocked"
ends 0 "what came of it, in lines that would hold it again" end-wait "$ISSUE#issuecomment-101" $'answered\n'"$TIME"$'\nBlocked on nothing'
same "leaves no such line bare" 0 "$(body 101 | grep -cE '^(Look again by|Blocked|Hold|Waiting)')"
expect 0 "its help" help end-wait
says "says that it merges nothing" "merges nothing"
says "says what to do with an answer that changes nothing" "If the answer is no, or something else is in the way now, don't end it"
says "with the command for a pull request" 'gh ouro-pr wait <pr-or-url> "<what is in the way now>, because <why>" --which <comment>'
[ ! -e "$S/unexpected" ] || bad "every call was one this gh knows" "$S/unexpected"
exit "$fails"

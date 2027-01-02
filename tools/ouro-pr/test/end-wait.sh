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
PULL=https://github.com/o/r/pull/5 ISSUE=https://github.com/o/r/issues/7 TIME="Look again by: 2027-01-16T08:00Z"

# On a pull request.
world 5 agents "nothing"
ouro wait 5 "a person: a reader, because nobody has read it. $TIME"
same "a wait says how to end it without merging" 1 "$(body 90 | grep -cF "to merge nothing, \`gh ouro-pr end-wait $PULL \"<what came of it>\"\`")"
same "the wait stands" 90 "$(held)"
expect 0 "it ends by the pull request's number" end-wait 5 "read, nothing found"
same "nothing holds it now" "" "$(held)"
same "in its own comment" "No longer waiting: read, nothing found" "$(body 90 | head -1)"
merges_nothing "and nothing merges"
says "it says what merges it" "gh ouro-pr merge $PULL"
expect 0 "ending it twice is no fault" end-wait 5 "read" --which 90
says "and says so" "ended already"
# One that main wrote before this, whose last lines name only merge.
world 5 agents $'Waiting for #9 to merge, because this needs it\n\n'"$TIME"$'\nWho looks: anyone who finds it due\n\nOnce that has happened, or if nobody is on it any more, anyone can end the wait: `gh ouro-pr merge '"$PULL"$' --done-waiting "<what came of it>"`\nTo set a new time or change what it says: `gh ouro-pr wait '"$PULL"$' "<all of it again>" --which <the link of this comment>`'
expect 0 "an older wait ends by its comment's link" end-wait "$PULL#issuecomment-101" "#9 merged"
same "in its own comment too" "No longer waiting: #9 merged" "$(body 101 | head -1)"
same "with no second comment" 1 "$(jq length "$S/comments")"
# One that somebody typed is ended by a new comment, as merge --done-waiting does.
world 5 somebody "Waiting on ten runs, because it failed once"
expect 0 "one that somebody typed" end-wait "$PULL" "ten of ten passed"
same "keeps its words" "Waiting on ten runs, because it failed once" "$(body 101)"
same "and has ended" "" "$(held)"
# Several.
world 5 somebody "Waiting on ten runs" 5 somebody "Waiting on a look"
expect 1 "of two waits it asks which" end-wait 5 "done"
says "and shows both" "- Waiting on a look"
never_says "without calling it unmerged" "not merged"
same "and ends neither" "101 102" "$(held)"
expect 0 "one of two, by its link alone" end-wait "$PULL#issuecomment-102" "looked"
same "ends that one" 101 "$(held)"
says "and says what still holds it" "- Waiting on ten runs"
merges_nothing "and nothing merges then either"
world 5 agents "Pushed."
expect 1 "with no wait on it" end-wait 5 "done"
says "it says so" "no wait stands on"
# Somebody changes it in the same moment.
world 5 agents "nothing"; ouro wait 5 "a person: a reader, because nobody has read it"
echo "Waiting for a person: two readers" >"$S/meanwhile"
expect 1 "a wait changed in the same moment isn't ended" end-wait 5 "read"
same "and has the other's words" "Waiting for a person: two readers" "$(body 90)"
says "it says so" "not ended"

# On an issue.
blocked=$'Blocked on protected delivery for #6038.\n\n```\nmake test\n```\n'"$TIME"$'\nHold: h1:build'
for opens in "$blocked" $'**Waiting for #9** to merge\n\n'"$TIME" "Waiting on the owner's answer" "Blocked by: #3"; do
  world 7 agents "$opens" 7 agents "Pushed."
  expect 0 "an issue's wait: ${opens%%$'\n'*}" end-wait "$ISSUE#issuecomment-101" "answered on #5691"
  same "its comment says that it's over" "No longer waiting: answered on #5691" "$(body 101 | head -1)"
  same "and every word it said is in it as a quote" "$opens" "$(body 101 | sed -n 's/^> \{0,1\}//p')"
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
expect 1 "one changed in the same moment" end-wait "$ISSUE#issuecomment-101" "done"
same "has the other's words" "Blocked on something worse." "$(body 101)"
world 7 agents "$blocked"; echo "method PATCH" >"$S/refuse"
expect 1 "when GitHub refuses the edit" end-wait "$ISSUE#issuecomment-101" "done"
says "it says that the wait still stands" "still stands"
same "and writes no comment, which would end nothing on an issue" 1 "$(jq length "$S/comments")"
world 7 agents "$blocked"
expect 2 "an issue without the comment's link" end-wait "$ISSUE" "done"
says "asks for that link" "the link of the waiting comment"
expect 1 "a comment of another issue" end-wait "https://github.com/o/r/issues/8#issuecomment-101" "done"
same "is left alone" "$blocked" "$(body 101)"
# A pull request's comment has an issue's link in GitHub's API and mails.
world 5 somebody "Waiting on ten runs"
expect 0 "a pull request's comment under its issue link" end-wait "https://github.com/o/r/issues/5#issuecomment-101" "passed"
same "is ended as a pull request's" "" "$(held)"

# A comment that says more than that it waits.
for more in $'Blocked on two things.\n\n'"$TIME"$'\nHold: h1:build\nLook again by: 2027-01-17T08:00Z\nHold: h2:rollout' $'Blocked on #3\n'"$TIME"$'\n\nDo not publish.' \
  $'Blocked on #3\n'"$TIME"$'\nHold: h1:publish' $'Waiting for #9, so I let this go\n\n<!-- ouro-claim-release: s -->' \
  $'Blocked on #3.\n\nLocal review only. Do not publish.\n'"$TIME" $'Blocked on #3.\n\nPublication is on hold until licensing clears.\n'"$TIME" $'Blocked on #3.\nBlocked on the owner: the price.' $'Blocked on #3.\n\n- **Waiting for** the owner' \
  $'Blocked on #3.\n\nStop. Nobody builds this before I have looked.' $'Blocked on #3.\n\nPlease do not merge it.'; do
  world 7 agents "$more"
  expect 1 "one that also holds, stops or releases something else: ${more##*$'\n'}" end-wait "$ISSUE#issuecomment-101" "#9 merged"
  same "is left as it is" "$more" "$(body 101)"
  says "and it says to change it by hand" "by hand"
done
events() { OURO_PR_LIB=1 OURO_PR_MAIN=1 /bin/bash -c 'source "$1"; jq "[.[] | {body, created_at: \"2027-01-15T01:00:00Z\", updated_at: \"2027-01-15T01:00:00Z\", author_association: \"MEMBER\", user: {login}, html_url: \"u\"}]" "$S/comments" | jq -r "$comment_jq"' _ "$script"; }
ready="Ready for review: https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567"
world 7 agents $'Waiting for #9\n'"$TIME"$'\n\n'"$ready"
same "work that is ready waits" 1 "$(events | grep -c '^ready|.*held')"
expect 0 "and once the wait ends" end-wait "$ISSUE#issuecomment-101" "#9 merged"
same "it's ready" "1 0" "$(events | grep -c '^ready|') $(events | grep -c '^ready|.*held')"
world 7 agents $'Waiting for #9\n'"$TIME"$'\n\n  '"$ready"$'\n\n```\nReady for review: https://github.com/o/r/commit/ffffffffffffffffffffffffffffffffffffffff\n```'
expect 0 "a ready line that is indented, and an example of one in code" end-wait "$ISSUE#issuecomment-101" "#9 merged"
same "leave the real one" "0123456789abcdef0123456789abcdef01234567" "$(events | sed -n 's/^ready|[^|]*|[^|]*|[^|]*|\([0-9a-f]*\).*/\1/p')"
world 7 agents "Blocked on #3"$'\n'"$(yes a | head -25000)"
expect 1 "one too long for GitHub once it's quoted" end-wait "$ISSUE#issuecomment-101" "done"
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
  expect 0 "its own link in another form: $own" end-wait "$own" "passed"
  same "ends it" "" "$(held)"
done
world 5 somebody "Waiting on ten runs"
expect 2 "-R beside a link" end-wait "http://github.com/o/r/pull/5" "passed" -R z/z
same "ends nothing" 101 "$(held)"
world 5 agents "nothing"; ouro wait 5 "a person: a reader, because nobody has read it"
expect 0 "a link in other capitals" end-wait "https://github.com/O/R/pull/5#issuecomment-90" "read"
same "ends a wait in its own comment all the same" 2 "$(jq length "$S/comments")"
world 7 agents "$blocked"
expect 2 "nothing said" end-wait "$ISSUE#issuecomment-101"
expect 2 "only spaces said" end-wait "$ISSUE#issuecomment-101" "  "
expect 2 "two comments named" end-wait "$ISSUE#issuecomment-101" "done" --which 102
expect 0 "a dry run" end-wait "$ISSUE#issuecomment-101" "done" --dry-run
same "writes nothing" "$blocked" "$(body 101)"
expect 0 "another wait's marker in what came of it" end-wait "$ISSUE#issuecomment-101" $'see <!-- ouro-hold-ended: 55 -->\n```\ncode'
same "can't be taken for this one's" 1 "$(body 101 | grep -c '<!-- ouro-hold-ended: ')"
world 7 agents "$blocked"
expect 0 "what came of it, in lines that would hold it again" end-wait "$ISSUE#issuecomment-101" $'answered\n'"$TIME"$'\nBlocked on nothing'
same "leaves no such line bare" 0 "$(body 101 | grep -cE '^(Look again by|Blocked|Hold|Waiting)')"
expect 0 "its help" help end-wait
says "says that it merges nothing" "merges nothing"
says "says what to do with an answer that changes nothing" "If the answer is no, or something else is in the way now, don't end it"
says "with the command for a pull request" 'gh ouro-pr wait <pr-or-url> "<what is in the way now>, because <why>" --which <comment>'
[ ! -e "$S/unexpected" ] || bad "every call was one this gh knows" "$S/unexpected"
exit "$fails"

#!/usr/bin/env bash
# Tests for claims kept as commits in refs/ouro-claims/<issue> (#963), which ouro-pr.sh writes, and reads beside the ones in comments. The
# commits are in a bare repository, which it pushes to, and stub-gh.sh gives them and the comments as GitHub returns them, so nothing reaches GitHub.
# shellcheck disable=SC2329 # the helpers below are called as arguments to expect, which shellcheck cannot follow
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script="$here/../ouro-pr.sh"
work="$here/.scratch-$$"
rm -rf "$work"; mkdir -p "$work/bin" "$work/stub"
trap 'rm -rf "$work"' EXIT
ln -s "$here/stub-gh.sh" "$work/bin/gh"
printf '#!/bin/sh\nif [ "$*" = +%%s ] && [ -f "$STUB_DIR/clock" ]; then cat "$STUB_DIR/clock"; else exec /bin/date "$@"; fi\n' >"$work/bin/date"; chmod +x "$work/bin/date"
# Every sleep the script starts leaves its number, so a test can tell whether it's still running.
printf '#!/bin/sh\n[ ! -f "$STUB_DIR/sleeps" ] || echo $$ >>"$STUB_DIR/sleeps"\nexec /bin/sleep "$@"\n' >"$work/bin/sleep"; chmod +x "$work/bin/sleep"
# The script ends all it started. GitHub's side of a push isn't part of that, so here it gets a process group of its own. Git reads this setting only for a file:// address.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="remote.file://$work/stub/ourostack/example.git.receivepack" GIT_CONFIG_VALUE_0="perl -e 'setpgrp(0, 0); exec @ARGV' git-receive-pack"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; if [ -n "${2:-}" ]; then sed 's/^/     /' "$2"; fi; fails=1; }
expect() { # expect <exit> <name> <command...>: the command's output lands in $work/out
  local want=$1 name=$2; shift 2
  "$@" >"$work/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then ok "$name"; else bad "$name (exit $got, wanted $want)" "$work/out"; fi
}
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$3', wanted '$2'"; fi; }

NOW=1800000000 # 2027-01-15T08:00:00Z
# ouro <session or ""> <args...>: runs the script as one session does, outside any clone. A clock file in the stub's folder has the time instead of NOW.
ouro() {
  local sess=$1; shift
  local now=$NOW
  [ ! -f "$work/stub/clock" ] || now=""
  (cd "$work" && env -u OURO_SESSION -u GH_REPO HOME="$work/home" ${sess:+"OURO_SESSION=$sess"} OURO_PR_NOW="$now" OURO_PR_REREAD_SECONDS=0 OURO_PR_MAIN=1 OURO_PR_CLAIMS_GIT="${claims_git:-file://$work/stub}" STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash "$script" "$@")
}
ISSUE=https://github.com/ourostack/example/issues/7
nogit() { claims_git=$work/nowhere ouro "$@"; } # the same for a session that can't reach git, whose claims are comments
# new_issue: an unclaimed issue 7, with no claims ref and no comments.
new_issue() {
  rm -rf "$work/stub"; mkdir -p "$work/stub"; : >"$work/stub/log"; : >"$work/stub/pushes"; echo "[]" >"$work/stub/comments"; echo open >"$work/stub/state"
  git init -q --bare "$work/stub/github.git"
  mkdir "$work/stub/ourostack"; ln -s ../github.git "$work/stub/ourostack/example.git"
  # What happens at GitHub just before it takes a push, once: another session was quicker, or GitHub is slow. A push that must not land while the test looks sleeps 30.
  printf '#!/bin/sh\nunset GIT_QUARANTINE_PATH\n[ ! -f "%s" ] || { mv "%s" "%s"; . "%s"; }\n' "$work/stub/meanwhile" "$work/stub/meanwhile" "$work/stub/meanwhile-now" "$work/stub/meanwhile-now" >"$work/stub/github.git/hooks/update"
  chmod +x "$work/stub/github.git/hooks/update"
}
github() { git --git-dir="$work/stub/github.git" "$@"; }
# in_ref <text> <minutes ago> [login]: adds a commit to the ref.
in_ref() {
  local tree at=$((NOW - $2 * 60)) head who=${3:-alice}
  tree=$(github mktree </dev/null); head=$(github rev-parse -q --verify refs/ouro-claims/7)
  github update-ref refs/ouro-claims/7 "$(printf '%s\n' "$1" | GIT_AUTHOR_NAME=$who GIT_AUTHOR_EMAIL=x@y GIT_COMMITTER_NAME=$who GIT_COMMITTER_EMAIL=x@y GIT_AUTHOR_DATE="@$at +0000" GIT_COMMITTER_DATE="@$at +0000" git --git-dir="$work/stub/github.git" commit-tree "$tree" ${head:+-p "$head"})"
}
in_comment() { # in_comment <text> <minutes ago> [login]
  jq --arg body "$1" --arg who "${3:-alice}" --argjson at $((NOW - $2 * 60)) '. + [{body: $body, created_at: ($at | todateiso8601), updated_at: ($at | todateiso8601), html_url: "https://example.test/7#issuecomment-\(length + 1)", author_association: "MEMBER", user: {login: $who}}]' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
}
claimed() { printf 'Claimed by %s: building this now.\n\n<!-- ouro-claim: %s -->' "$1" "$1"; }
released() { printf 'Released by %s: %s\n\n<!-- ouro-claim-release: %s -->' "$1" "$2" "$1"; }
taken() { printf 'Taken over by %s from %s: stopped\n\n<!-- ouro-claim: %s -->' "$1" "$2" "$1"; }
tip() { github rev-parse refs/ouro-claims/7; }
standing() { ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-2; }
# status tells how a pull request merges, so its claims are read as an issue's.
on_pull() { rm -f "$work/stub/is-pull"; standing; }
comments() { jq length "$work/stub/comments"; }
commits() { github rev-list --count refs/ouro-claims/7 2>/dev/null || echo 0; }
has() { if grep -F -- "$2" "$work/out" >/dev/null; then ok "$1"; else bad "$1" "$work/out"; fi; }
# unanswered: GitHub takes the next push, and its answer never comes.
unanswered() { printf '#!/bin/sh\n[ -f "%s" ] || { : >"%s"; sleep 12; }\n' "$work/stub/answered" "$work/stub/answered" >"$work/stub/github.git/hooks/post-receive"; chmod +x "$work/stub/github.git/hooks/post-receive"; }
unassigned() { grep -c 'method DELETE repos/ourostack/example/issues/7/assignees' "$work/stub/log"; }
no_comments='method POST repos/ourostack/example/issues/7/comments'
# elsewhere <function> <args...>: what another session does just before GitHub takes this one's push.
elsewhere() {
  local before
  before=$(github rev-parse -q --verify refs/ouro-claims/7); cp "$work/stub/comments" "$work/kept-comments"
  "$@"
  mv "$work/stub/comments" "$work/stub/comments-then"; mv "$work/kept-comments" "$work/stub/comments"
  { echo "mv '$work/stub/comments-then' '$work/stub/comments'"
    if [ "$1" = in_ref ]; then echo "git update-ref refs/ouro-claims/7 $(tip)"; fi; } >"$work/stub/meanwhile"
  [ "$1" != in_ref ] || if [ -n "$before" ]; then github update-ref refs/ouro-claims/7 "$before"; else github update-ref -d refs/ouro-claims/7; fi
}
# goes_too: after elsewhere in_comment, that session gives way as well, and deletes its comment once this one's claim has gone.
goes_too() { echo "echo \"echo '[]' >'$work/stub/comments'\" >'$work/stub/meanwhile'" >>"$work/stub/meanwhile"; }

# A wait keeps a claim only while its first line names one thing that can still happen, and a later time needs something new beside it. Each
# real one below has a twin whose time was moved with nothing new: that one lapses on its last real work.
waiting() { # waiting <first line> <time> [more]: what a claim that waits says
  printf '%s\nLook again by: %s%s' "$1" "$2" "${3:+$'\n'$3}"
}
says() { # says <minutes ago> <text>: the claim's holder gives it new words then
  in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\n'"$2" "$1"
}
began() { new_issue; in_ref "$(claimed a)" 600; first=$(tip); } # a claimed 7 ten hours ago, and has done nothing since
things() { # things <kind, number, state or when it ended in minutes ago> ...: what GitHub says of each
  while [ $# -gt 0 ]; do
    if [ "$3" = open ]; then echo '{"state": "open", "status": "in_progress"}'
    else jq -nc --argjson at $((NOW - $3 * 60)) '($at | todateiso8601) as $t | {state: "closed", closed_at: $t, status: "completed", updated_at: $t}'; fi >"$work/stub/thing-$1-$2"; shift 3
  done
}
for real in "a release: the first Desk release with #4776 in it" "a person: the owner, https://github.com/ourostack/example/issues/9#issuecomment-1" \
  "a date: a week of ordinary use ends then" "something outside GitHub: access to the host"; do
  began; says 590 "$(waiting "Waiting for $real" 2027-01-15T12:00Z)"
  same "waiting for ${real%%:*} keeps a claim until its time" "claimed a" "$(standing)"
  same "and for two hours after it" "claimed a" "$(NOW=$((NOW + 5 * 3600)) standing)"
  same "but no longer" "lapsed a" "$(NOW=$((NOW + 7 * 3600)) standing)"
  began; says 590 "$(waiting "Waiting for $real" 2027-01-15T00:00Z)"; says 300 "$(waiting "Waiting for $real" 2027-01-15T12:00Z)"
  same "moved with nothing new, it doesn't" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-15T00:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
  says 290 "$(waiting "Waiting for $real" 2027-01-15T12:00Z "Checked: looked at 03:00, and it still isn't there.")"
  same "moved with what was checked, it does again" "claimed a" "$(standing)"
  says 280 "$(waiting "Waiting for $real" 2027-01-15T18:00Z "Checked: looked at 03:00, and it still isn't there.")"
  same "but the same words don't move it twice" "claimed a since 2027-01-14T22:00:00Z last-activity 2027-01-15T12:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
done
for thing in "issue 12 #12" "issue 12 https://github.com/ourostack/example/pull/12 to merge" "issue 12 [#12](https://github.com/ourostack/example/pull/12) to merge" \
  "run 77 https://github.com/ourostack/example/actions/runs/77"; do
  read -r kind number line <<<"$thing"
  began; things "$kind" "$number" open; says 590 "$(waiting "Waiting for $line" 2027-01-15T12:00Z)"
  same "waiting for $line keeps a claim while that is open" "claimed a" "$(standing)"
  things "$kind" "$number" 60
  same "and for two hours after it ends" "claimed a since 2027-01-14T22:00:00Z last-activity 2027-01-15T07:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
  things "$kind" "$number" 130
  same "but no longer, however late its time" "lapsed a" "$(standing)"
  things "$kind" "$number" 595
  same "one that had ended before never counts" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-14T22:05:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
  rm "$work/stub/thing-$kind-$number"
  expect 1 "when it can't be read, status doesn't say the claim lapsed" ouro "" status "$ISSUE"
  same "but that it's unknown" 1 "$(grep -c 'has lapsed is unknown' "$work/out")"
done
# What the holder's own worker or author owes (ourostack/ouroboros#3065), no thing at all, a comment, and the issue itself.
for own in "Waiting for the original author’s integrated revision." "Waiting for [the original worker’s result](https://github.com/ourostack/example/issues/12#issuecomment-5)." \
  "Blocked: the queue replays the old commit." "Waiting for: a push." "Waiting for a release" "Waiting for #7" "Waiting for https://github.com/ourostack/example/issues/12#issuecomment-5"; do
  began; things issue 12 open issue 7 open; says 590 "$(waiting "$own" 2027-01-15T12:00Z)"
  same "\"$own\" keeps nobody's claim" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-14T22:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
done
# A time hours ahead does no harm to a claim that is really renewed (ourostack/desk#4586).
began; says 590 "$(waiting "Waiting for the author." 2027-01-15T12:00Z)"; in_ref "$(claimed a)" 30
same "a renewal keeps the claim, whatever its wait says" "claimed a since 2027-01-15T07:30:00Z last-activity 2027-01-15T07:30:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
began; says 590 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"; says 580 "Branch: x"
same "a wait taken out no longer counts" "lapsed a" "$(standing)"
new_issue; in_comment "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"$'\n\n'"$(claimed a)" 600
same "a comment's wait counts by the same words" "claimed a" "$(standing)"
new_issue; in_comment "$(waiting "Waiting for the author." 2027-01-15T12:00Z)"$'\n\n'"$(claimed a)" 600
same "and only by them" "lapsed a" "$(standing)"
# Whoever writes a wait that doesn't keep the claim hears it at once.
new_issue; in_ref "$(claimed a)" 10
expect 0 "a wait with no one thing in it is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for the author." 2027-01-15T12:00Z)"
has "and says how to write one that counts" "its first line doesn't name one thing that can happen"
things issue 12 open
expect 0 "one that names a pull request is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T12:00Z)"
same "and hears nothing of that" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
expect 0 "its time is moved" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z)"
has "and hears what a later time needs" "Checked: <what you looked at, and why it still isn't there>"
expect 0 "with what was checked" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: #12 still runs its tests.")"
same "it hears nothing" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
things issue 12 5
expect 0 "a wait for something that has ended" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: again.")"
has "is told so" "what it names has ended"
rm "$work/stub/thing-issue-12"
expect 0 "one for something that can't be read" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: once more.")"
has "is told that too" "what that wait names can't be read"
things issue 12 open; began; says 590 "$(waiting "Waiting for #12" 2027-01-15T06:30Z)"
expect 0 "a time that has passed is moved" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z)"
has "and hears that it takes a new line, not that #12 has ended" "the later time doesn't count yet"
# Only what the holder said since it took the issue counts, as in the PR clock.
began; says 590 "$(waiting "Waiting for a date: x" 2027-01-14T23:00Z)"; in_ref "$(claimed b)" 300; in_ref "Released by b."$'\n\n'"<!-- ouro-claim-release: b -->" 290
in_ref "$(claimed a)" 280; first=$(tip); says 270 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"
same "a wait from before the issue was lost holds nothing against the next one" "claimed a" "$(standing)"
began; says 590 "$(waiting "Waiting for #99" 2027-01-15T12:00Z)"; in_ref "$(claimed b)" 300
same "nor does one that can't be read, when another has the issue" "lapsed b" "$(standing)"
things run 77 open; began; says 590 "$(waiting "Waiting for https://github.com/Ourostack/Example/Actions/Runs/77" 2027-01-15T12:00Z)"
same "capitals in a run's link make no issue of it" "claimed a" "$(standing)"
# One written before the rule keeps the time it had, and only that.
NOW=1798905600 # 2027-01-02T16:00:00Z, four hours after it
began; says 590 "$(waiting "Waiting for the author." 2027-01-02T18:00Z)"
same "an older wait keeps its time" "claimed a" "$(standing)"
says 60 "$(waiting "Waiting for the author." 2027-01-03T18:00Z)"
same "but moving it needs the new words" "lapsed a" "$(standing)"
NOW=1800000000

exit $fails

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

new_issue
same "an issue with no claims is free" "free no-release" "$(standing)"
in_ref "$(claimed a)" 10
same "a claim in the ref stands, and its link is its commit" "claimed a since 2027-01-15T07:50:00Z comment https://github.com/ourostack/example/commit/$(tip) last-activity 2027-01-15T07:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null)"
expect 1 "another session is refused it" ouro b claim "$ISSUE"
same "and posts nothing" "[]" "$(jq -c . "$work/stub/comments")"
in_comment "$(released a "in a comment")" 5
same "a release in a comment frees it" "free released-by" "$(standing)"
in_ref "$(claimed c)" 4; in_comment "$(claimed d)" 3
same "of a claim in the ref and a later one in a comment the first stands" "claimed c" "$(standing)"
in_ref "$(taken e c)" 2
same "a takeover in the ref counts" "claimed e" "$(standing)"
in_ref "$(released e "done")" 1
same "and so does a release" "free released-by" "$(standing)"
new_issue; in_comment "$(claimed a)" 10; in_ref "$(claimed b)" 5
same "a claim in a comment stands against a later one in the ref" "claimed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 10 nobody
same "a commit of an account GitHub doesn't know counts" "claimed a" "$(standing)"

new_issue; in_ref "$(claimed a)" 130; first=$(tip)
same "a claim with no sign of life for two hours lapses" "lapsed a" "$(standing)"
in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\n'"Waiting for a date: a push is due by then." 5
same "text added to it since doesn't renew it" "lapsed a" "$(standing)"
in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\nWaiting for a date: a push is due by then.\nLook again by: 2027-01-16T00:00Z' 4
same "text that says what it waits for doesn't bring it back" "lapsed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 130; first=$(tip)
in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\nWaiting for a date: a push is due by then.\nLook again by: 2027-01-16T00:00Z' 20
same "text that says what it waits for, and until when, keeps it" "claimed a" "$(standing)"
in_ref "ouro-claim says $first"$'\n'"$(claimed a)" 3
same "until it's taken off again" "lapsed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; in_ref "ouro-claim withdraws $(tip)" 5
same "a claim that was withdrawn never counts" "free no-release" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; in_ref "Quoted: ouro-claim withdraws $(tip)" 5
same "only a commit's first words withdraw one" "claimed a" "$(standing)"

for read in 'git/ref/ouro-claims' 'commits.sha=' 'issues/7/comments.sort'; do
  new_issue; in_ref "ouro-claim withdraws $(github hash-object -t tree /dev/null)" 5; echo "$read" >"$work/stub/refuse"
  expect 1 "when GitHub refuses the read of $read, claiming stops" nogit b claim "$ISSUE"
  same "and posts nothing" "[]" "$(jq -c . "$work/stub/comments")"
done

# An old claim with <count> - 1 later commits: new text for it each time, the last saying what it waits for.
many() { # many <count>
  local first i text
  in_ref "$(claimed a)" 130; first=$(tip)
  for ((i = 2; i <= $1; i++)); do
    text="ouro-claim says $first"$'\n'"$(claimed a)"
    if [ "$i" = "$1" ]; then text+=$'\n\nWaiting for a date: a push is due by then.\nLook again by: 2027-01-16T00:00Z'; fi
    printf 'commit refs/ouro-claims/7\ncommitter alice <x@y> %s +0000\ndata %s\n%s\n' $((NOW - 1200)) "${#text}" "$text"
    if [ "$i" = 2 ]; then printf 'from %s\n' "$first"; fi
  done | github fast-import --quiet
}
for count in 1 100 101 250; do
  new_issue; many $count; want=claimed
  if [ $count = 1 ]; then want=lapsed; fi
  same "a claim with $count commits keeps its holder, its time and its newest text" "$want a since 2027-01-15T05:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4)"
  in_ref "ouro-claim withdraws $(github rev-list --max-parents=0 refs/ouro-claims/7)" 0
  same "and one of $count that was withdrawn never counts" "free no-release" "$(standing)"
done
for why in "HTTP 404" "HTTP 409" "HTTP 502"; do
  for text in "$(claimed a)" "$(claimed a)"$'\n\nIt fails with (HTTP 404).\n(HTTP 404)'; do
    new_issue; in_ref "$text" 10; echo "$why" >"$work/stub/page-2"
    expect 1 "a later page that fails with $why isn't an issue without claims" nogit b claim "$ISSUE"
    same "and nothing is posted" "[]" "$(jq -c . "$work/stub/comments")"
  done
done
new_issue; : >"$work/stub/empty-repository"
same "a repository without commits has no claims" "free no-release" "$(claims_git=$work/nowhere standing)"

# GitHub's own list of a ref's commits can be behind what git has just taken. A session that was told yes is known to its next command all the same.
old() { # old <once or stays> <commit it ends at, or "">
  printf '%s' "$2" >"$work/stub/old-tip"; [ "$1" = once ] || : >"$work/stub/old-stays"
}
later_by() { NOW=$((NOW + $1)) "${@:2}"; }
later_nogit() { later_by 5 nogit "$@"; } # a comment and a commit of the same second have no order
now_stands() { rm -f "$work/stub/old-tip" "$work/stub/old-stays"; standing; }
for lag in once stays; do
  new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1; old $lag ""
  expect 0 "a session adds notes right after claiming (old list: $lag)" ouro a claim "$ISSUE" --says "Started."
  same "to its claim ($lag)" 1 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c 'Started.')"
  for as in ouro later_nogit; do # nogit can't ask git, so it asks GitHub what's newest there
    new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1; old $lag ""
    expect 0 "a release right after a claim ($lag, $as)" $as a release "$ISSUE" "nothing was started"
    has "is made ($lag, $as)" "released #7"
    same "so nobody has it ($lag, $as)" "free released-by" "$(now_stands)"
    new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1; old $lag ""
    expect 0 "a hand-on right after a claim ($lag, $as)" $as a release "$ISSUE" --to b "it's theirs"
    same "is made ($lag, $as)" "claimed b" "$(now_stands)"
    new_issue; in_ref "$(claimed a)" 100; first=$(tip); ouro a claim "$ISSUE" --renew >/dev/null 2>&1; old $lag "$first"
    expect 0 "a hand-on right after a renewal ($lag, $as)" $as a release "$ISSUE" --to b "it's theirs"
    same "isn't stopped by that renewal ($lag, $as)" "claimed b" "$(now_stands)"
    new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1; old $lag ""
    expect 0 "a takeover right after a claim ($lag, $as)" $as b claim "$ISSUE" --take-over "it stopped" --from a
    same "is made ($lag, $as)" "claimed b" "$(now_stands)"
    new_issue; in_ref "$(claimed a)" 60; first=$(tip); ouro b claim "$ISSUE" --take-over "it stopped" --from a >/dev/null 2>&1; old $lag "$first"
    expect 0 "a holder takes it back right after a takeover ($lag, $as)" $as a claim "$ISSUE" --take-over "I'm still on it" --from b
    same "and has it ($lag, $as)" "claimed a" "$(now_stands)"
    new_issue; in_ref "$(claimed a)" 60; first=$(tip); ouro b claim "$ISSUE" --take-over "it stopped" --from a >/dev/null 2>&1; old $lag "$first"
    expect 1 "a session that has just lost it is refused ($lag, $as)" $as a claim "$ISSUE" --says "Started."
    has "with the holder's name ($lag, $as)" "b has it"
  done
done
new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1; old stays ""; echo 'git/ref/' >"$work/stub/refuse"
for command in "status $ISSUE" "claim $ISSUE" "release $ISSUE" "release $ISSUE --to b x" "claim $ISSUE --says x"; do
  # shellcheck disable=SC2086 # its words
  expect 1 "when what git has can't be told, ${command%% *} fails (${command#*$ISSUE})" nogit a $command
  has "and says so" "could not read #7's"
done

# Writing them.
new_issue
expect 0 "a claim is made" ouro a claim "$ISSUE"
same "it's kept in git, with no comment" "claimed a 1 0" "$(standing) $(commits) $(comments)"
same "the issue is assigned" 1 "$(grep -c 'method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log")"
expect 0 "claiming it again" ouro a claim "$ISSUE"
same "adds nothing" 1 "$(commits)"
expect 1 "another session is refused it" ouro b claim "$ISSUE"
same "and adds nothing" "claimed a 1 0" "$(standing) $(commits) $(comments)"
new_issue; expect 0 "a dry run" ouro a claim "$ISSUE" --dry-run
same "writes nothing" "0 0" "$(commits) $(comments)"
new_issue; : >"$work/stub/is-pull"
expect 0 "a claim on a pull request" ouro a claim "$ISSUE"
same "is in git too" "1 0" "$(commits) $(comments)"

for where in in_ref in_comment; do
  new_issue; $where "$(claimed a)" 100
  expect 0 "a claim ($where) is renewed" ouro a claim "$ISSUE" --renew
  same "in git" "live since now, $([ $where = in_ref ] && echo "2 0" || echo "1 1")" "$(ouro "" status "$ISSUE" 2>/dev/null | grep -q 'last-activity 2027-01-15T08:00:00Z' && echo "live since now"), $(commits) $(comments)"
done

# Two sessions at once: never both told they have it.
new_issue; elsewhere in_ref "$(claimed b)" 0
expect 1 "a session whose push came second to another's doesn't get the issue" ouro a claim "$ISSUE"
has "it's told who does" "b claimed #7 first"
has "and that it wrote nothing" "so nothing was claimed"
same "so only theirs is there" "claimed b 1 0" "$(standing) $(commits) $(comments)"
in_ref "$(released b "done")" 0
same "so it doesn't have the issue once the first is released" "free released-by" "$(standing)"
new_issue; elsewhere in_ref "$(released b "done")" 0
expect 0 "a session whose push came second to something else tries again, and gets it" ouro a claim "$ISSUE"
same "after what was written" "claimed a 2" "$(standing) $(commits)"
new_issue; elsewhere in_comment "$(claimed b)" -1 # GitHub dates it after this one, so whoever wrote it may have seen no claim
expect 1 "a session that claims in git as another does in a comment gives way" ouro a claim "$ISSUE"
has "it's told why" "b claimed #7 at the same moment"
same "and the other has the issue" "claimed b" "$(standing)"
new_issue; elsewhere in_comment "$(released b "done")" 0
expect 0 "any other comment at that moment changes nothing" ouro a claim "$ISSUE"
new_issue; elsewhere in_comment "$(claimed b)" -1 # The other gives way too, and takes its comment back once this one has gone.
goes_too
expect 0 "when both give way, the one that finishes last claims it again" ouro a claim "$ISSUE"
same "so somebody has it" "claimed a 3 0" "$(standing) $(commits) $(comments)"
new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1; goes_too
expect 0 "when two takeovers give way to each other, the one that finishes last takes it over again" ouro a claim "$ISSUE" --take-over "it stopped" --from b
same "so it isn't left with who had stopped" "claimed a" "$(standing)"
new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1; goes_too
expect 0 "a hand-on and a takeover that give way to each other" ouro b release "$ISSUE" --to a "it's yours"
same "leave it with a new holder too" "claimed a" "$(standing)"
new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1
expect 1 "a takeover gives way to one that stays" ouro a claim "$ISSUE" --take-over "it stopped" --from b
has "and is told whose it is" "c claimed #7 at the same moment"
same "which has the issue" "claimed c" "$(standing)"
new_issue; in_ref "$(claimed b)" 60; echo "$no_comments" >"$work/stub/refuse"; echo "$NOW" >"$work/stub/clock"
cp "$work/stub/comments" "$work/stub/before"; in_comment "$(taken b a)" -1; mv "$work/stub/comments" "$work/stub/answer"; mv "$work/stub/before" "$work/stub/comments"
# b answers a minute after the takeover, just before a looks again.
cat >"$work/stub/on-list" <<END
if [ -f "$work/stub/answer" ] && [ "\$(git --git-dir="$work/stub/github.git" rev-list --count refs/ouro-claims/7)" = 2 ]; then
  mv "$work/stub/answer" "$work/stub/comments"; echo $((NOW + 60)) >"$work/stub/clock"
fi
END
expect 1 "a takeover that its holder answers stops" ouro a claim "$ISSUE" --take-over "it stopped" --from b
has "and is told who has the issue" "b still has #7"
same "which is the holder, and it's taken over once" "claimed b 1" "$(standing) $(github log --format=%B refs/ouro-claims/7 | grep -c '^Taken over by a from b')"

# Two sessions that both give way, each reading a list from before the other did: b sees no claim, comments and deletes its comment while a claims in git.
new_issue
cat >"$work/stub/on-list" <<END
cd "$work/stub"
until_there() { local i; for ((i = 0; i < 600; i++)); do [ ! -f "\$1" ] || return 0; sleep 0.1; done; }
if [ "\${OURO_SESSION:-}" = a ] && [ ! -f b-began ] && first=\$(git --git-dir=github.git rev-parse -q --verify refs/ouro-claims/7); then
  : >b-began; echo "\$first" >first
  (OURO_SESSION=b OURO_PR_NOW=$((NOW + 60)) OURO_PR_CLAIMS_GIT="$work/nowhere" bash "$script" claim "$ISSUE" >b-out 2>&1 </dev/null; echo \$? >b-code; mv b-code b-exit) &
  until_there b-gave-way
elif [ "\${OURO_SESSION:-}" = b ] && [ "\$(jq length comments)" = 1 ] && [ ! -f with-b ]; then cp comments with-b
elif [ "\${OURO_SESSION:-}" = b ] && [ ! -f with-b ]; then : >old-ref
elif [ "\${OURO_SESSION:-}" = b ] && [ ! -f b-gave-way ]; then
  : >b-gave-way; until_there a-exit; cp first old-ref
fi
if [ "\${OURO_SESSION:-}" = a ] && [ -f with-b ]; then list=with-b; fi
END
ouro a claim "$ISSUE" >"$work/out" 2>&1; echo $? >"$work/a-exit"; mv "$work/a-exit" "$work/stub/a-exit"
for ((i = 0; i < 600; i++)); do [ ! -f "$work/stub/b-exit" ] || break; sleep 0.1; done
cat "$work/stub/b-out" >>"$work/out"
same "when two sessions give way and GitHub still lists both claims, one of them gets the issue" "0 1 claimed a" "$(cat "$work/stub/a-exit" "$work/stub/b-exit" | tr '\n' ' ')$(standing)"
has "and the other is told which" "a claimed #7 first"
has "after giving way" "so your claim was taken back"
# The other way round: b, whose claim is a comment, gives way last, just before a withdraws.
new_issue; in_ref "$(claimed a)" 1; first=$(tip); in_ref "ouro-claim withdraws $first" 0; second=$(tip); github update-ref -d refs/ouro-claims/7
cat >"$work/stub/on-list" <<END
at=\$(git --git-dir="$work/stub/github.git" rev-parse -q --verify refs/ouro-claims/7)
case "\$(jq length "$work/stub/comments") \$at" in
  "1 ") git --git-dir="$work/stub/github.git" update-ref refs/ouro-claims/7 $first ;;
  "0 $first") git --git-dir="$work/stub/github.git" update-ref refs/ouro-claims/7 $second ;;
esac
END
expect 0 "a session that gives way to a claim already withdrawn looks again, and gets the issue" nogit b claim "$ISSUE"
same "so somebody has it" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 130; elsewhere in_comment "$(claimed b)" -1
expect 1 "a lapsed claim that is renewed as another session claims in a comment gives way" ouro a claim "$ISSUE" --renew
same "to the other" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 90; elsewhere in_comment "$(claimed b)" -1
expect 0 "a claim that is still live doesn't, when it's renewed" ouro a claim "$ISSUE" --renew
same "because the other came second, and the renewal stands" "claimed a last-activity 2027-01-15T08:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7,8)"
for where in in_ref in_comment; do
  new_issue; elsewhere $where "$(claimed b)" $([ $where = in_ref ] && echo 0 || echo -1) bob
  expect 1 "a session gives way to another account's ($where)" ouro a claim "$ISSUE"
  same "and leaves its own account on the issue, which it can't tell from somebody else's (#1547)" "$([ $where = in_ref ] && echo 0 0 || echo 0 1)" "$(unassigned) $(grep -c 'method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log")"
  new_issue; echo bob,alice >"$work/stub/assignees"; elsewhere $where "$(claimed b)" $([ $where = in_ref ] && echo 0 || echo -1) bob
  expect 1 "a session whose account was on the issue before gives way ($where)" ouro a claim "$ISSUE"
  same "and leaves it there" 0 "$(unassigned)"
done
new_issue; elsewhere in_ref "$(claimed b)" 0
expect 1 "a session gives way to one of the same account" ouro a claim "$ISSUE"
same "which stays on the issue" 0 "$(unassigned)"
new_issue; in_ref "$(released b "done")" -5
expect 0 "a claim after a commit whose date is later than now" ouro a claim "$ISSUE"
same "is dated no earlier" "claimed a since 2027-01-15T08:05:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4)"
same "a claim's date is GitHub's, whatever this machine's clock says" 1800000000 \
  "$(env -u OURO_PR_NOW OURO_PR_LIB=1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash -c '. "$1"; github_epoch' _ "$script")"

# Races between a claim in git and one in a comment. on-list runs before each list of comments, and reads counts them from when a's claim is in git.
hook() { { echo "cd \"$work/stub\""; cat; } >"$work/stub/on-list"; }
at_list() { hook <<END
if git --git-dir=github.git rev-parse -q --verify refs/ouro-claims/7 >/dev/null; then
  n=\$((\$(cat reads 2>/dev/null || echo 0) + 1)); echo \$n >reads
  $1
fi
END
}
fails_read='echo "HTTP 502" >&2; exit 1'
answer() { # answer <file> <function> <args...>: puts what issue 7's comments are after that in the file, and leaves them as they were
  cp "$work/stub/comments" "$work/kept-comments"; "${@:2}"; mv "$work/stub/comments" "$work/stub/$1"; mv "$work/kept-comments" "$work/stub/comments"
}

# A claim whose run ended before it looked again, while another session was told yes.
new_issue; at_list "$fails_read"
expect 1 "a claim that's in git but can't be read back isn't called made" ouro a claim "$ISSUE"
has "in words boxes read" "but could not read it back"
rm "$work/stub/on-list"; in_comment "$(claimed b)" -1
expect 1 "claiming again doesn't get what another session was given meanwhile" later_by 120 ouro a claim "$ISSUE"
has "it's told who has it" "b claimed #7 at the same moment"
has "in words boxes read" "so your claim was taken back"
same "and that one has it" "claimed b" "$(standing)"
new_issue; at_list "if [ \$n -gt 1 ]; then $fails_read; fi"
expect 1 "one look isn't enough" ouro a claim "$ISSUE"
has "and it says so" "but could not read it back"
after_kill() { # after_kill <name> <command...>: a's claim is in git, and b, who saw none, claimed in a comment a minute later
  new_issue; in_ref "$(claimed a)" 1; in_comment "$(claimed b)" 0
  expect 1 "after a run that was killed, $1" ouro a "${@:2}"
  same "leaves it with the one that was told yes" "claimed b" "$(standing)"
}
after_kill "claiming again" claim "$ISSUE"
after_kill "a renewal" claim "$ISSUE" --renew
after_kill "a takeover" claim "$ISSUE" --take-over "it stopped" --from b
after_kill "a hand-on" release "$ISSUE" --to c "it's theirs"
after_kill "a note" claim "$ISSUE" --says "Branch: x"
# The run that was killed may have assigned its account, or somebody else may have, at the same moment. When another account was told yes,
# claiming again can't tell which, so the account stays, and it says so (#1547).
new_issue; in_ref "$(claimed a)" 1; in_comment "$(claimed b)" 0 bob
expect 1 "after a run that was killed, claiming again where another account was told yes" ouro a claim "$ISSUE"
same "leaves the account on the issue" 0 "$(unassigned)"
has "and says why" "#7 stays assigned to alice, though your claim was taken back: an earlier run of yours, which was cut off, asked GitHub to assign it"
new_issue; in_ref "$(claimed z)" 60; in_ref "$(taken a z)" 1; in_comment "$(taken b z)" 0
expect 1 "after a takeover that was killed, the same takeover" ouro a claim "$ISSUE" --take-over "it stopped"
same "leaves it with the other taker" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 1
expect 0 "a claim nobody else made meanwhile is still its own" ouro a claim "$ISSUE"

# Claims that can't be taken back.
for no in 'method (DELETE|PATCH) repos/ourostack/example/issues/comments' 'issues/comments/'; do
  new_issue; in_ref "$(claimed d)" 0; first=$(tip); in_ref "ouro-claim withdraws $first" 0; second=$(tip); github update-ref -d refs/ouro-claims/7; echo "$no" >"$work/stub/refuse"
  hook <<END
if [ "\$(jq length comments)" = 1 ]; then
  n=\$((\$(cat reads 2>/dev/null || echo 0) + 1)); echo \$n >reads
  if [ \$n = 1 ]; then git --git-dir=github.git update-ref refs/ouro-claims/7 $first; elif [ \$n = 5 ]; then git --git-dir=github.git update-ref refs/ouro-claims/7 $second; fi
fi
END
  expect 0 "a claim in a comment that can't be removed waits for the one in git to go ($no)" nogit a claim "$ISSUE"
  same "and then has it" "claimed a" "$(standing)"
done
new_issue; in_ref "$(claimed d)" 0; first=$(tip); github update-ref -d refs/ouro-claims/7; echo 'issues/comments/' >"$work/stub/refuse"
hook <<END
if [ "\$(jq length comments)" = 1 ]; then git --git-dir=github.git update-ref refs/ouro-claims/7 $first; fi
END
expect 1 "one that can't be removed while the other stays" nogit a claim "$ISSUE"
has "is told so, in words boxes read" "d claimed #7 at the same moment"
has "and that its claim is still there" "your claim could not be taken back"
same "and isn't told that it's gone" 0 "$(grep -c 'was taken back' "$work/out")"
rm "$work/stub/refuse" "$work/stub/on-list"
nogit a release "$ISSUE" --to d "they have it" >/dev/null 2>&1
same "what it's told to run leaves the other with it" "claimed d" "$(standing)"
new_issue; in_ref "$(claimed d)" 0; first=$(tip); github update-ref -d refs/ouro-claims/7
hook <<END
if [ "\$(jq length comments)" = 1 ]; then
  git --git-dir=github.git update-ref refs/ouro-claims/7 $first
  jq '.[0].body += "\n\nBranch: x" | .[0].updated_at = "2027-01-15T08:00:09Z"' comments >new && mv new comments
fi
END
expect 1 "a claim in a comment that was edited gives way" nogit a claim "$ISSUE"
same "it loses its claim and keeps its notes" "claimed d 0 1" "$(standing) $(jq -r '.[].body' "$work/stub/comments" | grep -c 'ouro-claim: a') $(jq '[.[] | select(.body | contains("Branch: x"))] | length' "$work/stub/comments")"
new_issue; elsewhere in_comment "$(claimed b)" -1; at_list "rm -f ourostack/example.git"
expect 1 "a claim in git that git won't take back" ouro a claim "$ISSUE"
same "goes to the other by a comment" "claimed b" "$(standing)"
new_issue; elsewhere in_comment "$(claimed b)" -1; at_list "rm -f ourostack/example.git"; echo "$no_comments" >"$work/stub/refuse"
expect 1 "when GitHub refuses that too" ouro a claim "$ISSUE"
has "it's told whose it is, in words boxes read" "b claimed #7 at the same moment"
has "and that its claim is still there" "your claim could not be taken back"
rm "$work/stub/refuse" "$work/stub/on-list"; ln -s ../github.git "$work/stub/ourostack/example.git"
expect 0 "what it's told to run hands the claim on" later_by 120 ouro a release "$ISSUE" --to b "they have it"
same "to the other" "claimed b" "$(standing)"

# A holder who answers a takeover keeps the issue.
answers() { # answers <name>, with a's takeover from b set up
  expect 1 "$1" ouro a claim "$ISSUE" --take-over "it stopped" --from b
  has "is told that the holder is still on it ($1)" "b still has #7"
  same "who has it ($1)" "claimed b" "$(standing)"
}
for where in in_ref in_comment; do
  new_issue; in_ref "$(claimed b)" 60; elsewhere $where "$(claimed b)" 0
  answers "a takeover whose holder answers just before it lands ($where)"
  # a and c both take it over and give way. b answers just before a's second takeover lands.
  new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1
  answer b-says in_comment "$(claimed b)" -2; sed -i.bak "s/issuecomment-1\"/issuecomment-9\"/" "$work/stub/b-says" # GitHub gives no number twice
  if [ $where = in_comment ]; then last="mv '$work/stub/b-says' '$work/stub/comments'"
  else last="t=\\\$(git rev-parse refs/ouro-claims/7); git update-ref refs/ouro-claims/7 \\\$(printf '%s\\n' 'Claimed by b: still on it.' '' '<!-- ouro-claim: b -->' | GIT_AUTHOR_NAME=alice GIT_AUTHOR_EMAIL=x@y GIT_COMMITTER_NAME=alice GIT_COMMITTER_EMAIL=x@y GIT_AUTHOR_DATE='@$((NOW + 120)) +0000' GIT_COMMITTER_DATE='@$((NOW + 120)) +0000' git commit-tree \\\$(git mktree </dev/null) -p \\\$t)"; fi
  cat >>"$work/stub/meanwhile" <<END
cat >'$work/stub/meanwhile' <<'THEN'
echo '[]' >'$work/stub/comments'
cat >'$work/stub/meanwhile' <<'LAST'
$(printf '%s' "$last" | sed 's/\\\$/$/g')
LAST
THEN
END
  answers "a second takeover whose holder answers just before it lands ($where)"
done
new_issue; in_ref "$(claimed b)" 60; cp "$work/stub/comments" "$work/stub/before"; elsewhere in_comment "$(claimed b)" -1
at_list "if [ \$n -gt 3 ]; then list=before; fi"
answers "a takeover whose holder's answer is missing from later lists"
new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1; goes_too; at_list "if [ \$n = 2 ]; then $fails_read; fi"
expect 0 "a takeover whose read fails once isn't answered by the claim it replaces" ouro a claim "$ISSUE" --take-over "it stopped" --from b
same "so it has the issue" "claimed a" "$(standing)"
# The holder runs what the guide says, before the taker has looked and after.
new_issue; in_ref "$(claimed b)" 60
hook <<END
if [ "\${OURO_SESSION:-}" = a ] && [ ! -f b-began ] && [ "\$(git --git-dir=github.git rev-list --count refs/ouro-claims/7)" = 2 ]; then
  : >b-began; OURO_SESSION=b OURO_PR_NOW=$((NOW + 60)) bash "$script" claim "$ISSUE" --take-over "I'm still on it" --from a >b-out 2>&1 </dev/null; echo \$? >b-exit
fi
END
answers "a takeover whose holder takes it back as the guide says"
same "and the holder is told yes" 0 "$(cat "$work/stub/b-exit")"
new_issue; in_ref "$(claimed b)" 60; ouro a claim "$ISSUE" --take-over "it stopped" --from b >/dev/null 2>&1
expect 1 "a holder who only claims after a takeover" ouro b claim "$ISSUE"
has "is told to hand over finished work first" "If you have finished work, push it and tell them on #7 where it is. Once you know they have stopped, you can take it back: gh ouro-pr claim $ISSUE --as b --take-over \"<reason>\" --from a"
expect 0 "which works" ouro b claim "$ISSUE" --take-over "I'm still on it" --from a
same "so it has the issue" "claimed b" "$(standing)"

# gh may be a wrapper that picks the account by the folder's repository, and a claim can be made from any folder.
new_issue; : >"$work/stub/by-folder"
expect 0 "a claim from a folder where gh has another account" ouro a claim "$ISSUE"
same "is in the name of the account that makes it" "alice alice@users.noreply.github.com" "$(github log -1 --format='%an %ae' refs/ouro-claims/7)"
has "and assigns that one" "assigned #7 to alice"
expect 0 "a release from there" ouro a release "$ISSUE" "nothing was started"
has "takes it off again" "unassigned alice from #7"
same "the folder it asked in is there for the next time" https://github.com/ourostack/example.git "$(git -C "$work/home/.cache/ouro-pr-user/ourostack" config remote.origin.url)"
kept=$work/home/.cache/ouro-pr-user
same "and nothing else is" ourostack "$(ls "$kept")"
# Folders that can't be used: half made, in a home folder that is a repository itself, or none to write in.
new_issue; : >"$work/stub/by-folder"; rm -rf "$kept"; mkdir -p "$kept/ourostack/.git"; git init -q "$work/home"; git -C "$work/home" config remote.origin.url git@example.test:me/home.git
expect 0 "a claim with a half-made folder" ouro a claim "$ISSUE"
same "asks in another one" "claimed a 0 alice" "$(standing) $(comments) $(github log -1 --format=%an refs/ouro-claims/7)"
same "and leaves the home folder's origin alone" git@example.test:me/home.git "$(git -C "$work/home" config remote.origin.url)"
rm -rf "$work/home"; : >"$work/home"; new_issue; : >"$work/stub/by-folder"
expect 0 "a claim with no home folder to write in" ouro a claim "$ISSUE"
same "asks in another one too" "claimed a 0 alice" "$(standing) $(comments) $(github log -1 --format=%an refs/ouro-claims/7)"
rm "$work/home"
git init -q "$work/mine"; git -C "$work/mine" config remote.origin.url git@example.test:me/mine.git
GIT_DIR="$work/mine/.git" expect 0 "a claim from a Git hook, which names the caller's repository" ouro a claim "$ISSUE"
same "leaves that repository's origin alone" git@example.test:me/mine.git "$(git -C "$work/mine" config remote.origin.url)"
same "and is made" "claimed a" "$(standing)"

# An account that may not use git there is told so once, and its other reads don't ask again.
printf '#!/bin/sh\ncase "$*" in *" fetch "*) echo >>"$STUB_DIR/fetches"; echo "remote: Repository not found." >&2; exit 128 ;; esac\nexec "%s" "$@"\n' "$(command -v git)" >"$work/bin/git"; chmod +x "$work/bin/git"
new_issue
expect 0 "a claim by an account that may not use git there" ouro a claim "$ISSUE"
fetched=$(sed -n '$=' "$work/stub/fetches")
same "is a comment, after one read and one write by git" "claimed a 1 2" "$(standing) $(comments) $fetched"
rm "$work/bin/git"

# Comments are read a page at a time, which GitHub answers for free when nothing changed.
new_issue; in_comment "$(claimed b)" 60
jq '. as [$claim] | [range(99) | $claim + {body: "a note", html_url: "https://example.test/7#issuecomment-\(. + 1000)"}] + [$claim]' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
same "a claim that fills the first page is found" "claimed b" "$(standing)"
in_comment "$(released b "done")" 30
same "and so is its release on the second" "free released-by" "$(standing)"
echo 2 >"$work/stub/broken-page"
expect 1 "a second page that comes back empty is no answer" ouro "" status "$ISSUE"
echo 'comments.sort=created&per_page=100&page=2' >"$work/stub/refuse"; rm "$work/stub/broken-page"
expect 1 "nor is one that's refused" ouro "" status "$ISSUE"
new_issue; expect 0 "a claim on a quiet issue" ouro a claim "$ISSUE"
same "asks for no list of comments in a way that is never free" 0 "$(grep -c 'paginate.*/comments' "$work/stub/log")"
same "and asks GitHub each time, not a copy" "asked within 1s" "$(sort -u "$work/stub/fresh")"

# Lists of comments that are behind.
new_issue; elsewhere in_comment "$(claimed b)" -1; echo "[]" >"$work/stub/before"; at_list "if [ \$n = 1 ]; then list=before; fi"
expect 1 "a claim another session's comment is missing from the first look of gives way" ouro a claim "$ISSUE"
same "to the other" "claimed b" "$(standing)"
new_issue; answer with-b in_comment "$(claimed b)" -1; at_list "list=with-b"
expect 0 "a comment that's listed but gone sends nobody away" ouro a claim "$ISSUE"
same "so the issue is taken" "claimed a" "$(standing)"

# A push that got no answer, and could land once its session has left.
new_issue; elsewhere in_comment "$(claimed b)" -1; echo "sleep 8" >>"$work/stub/meanwhile"
OURO_PR_CLAIMS_WAIT=3 expect 1 "a push without an answer gives way" ouro a claim "$ISSUE"
sleep 8
same "and can't land any more" "claimed b" "$(standing)"
new_issue; elsewhere in_comment "$(claimed b)" -1; echo "rm -f '$work/stub/ourostack/example.git'; sleep 8" >>"$work/stub/meanwhile"; echo "$no_comments" >"$work/stub/refuse"
OURO_PR_CLAIMS_WAIT=3 expect 1 "when nothing can stop it" ouro a claim "$ISSUE"
has "it's told that it may still appear" "so it may still appear"
has "in words boxes read" "b claimed #7 at the same moment"
has "with what they look for" "your claim could not be taken back"

# What else boxes read.
new_issue; echo '/assignees' >"$work/stub/refuse"
expect 1 "a claim GitHub doesn't assign" ouro a claim "$ISSUE"
has "says so in words boxes read" "but GitHub didn't assign it"
same "and is made" "claimed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; echo "sleep 30" >"$work/stub/meanwhile"; echo "$no_comments" >"$work/stub/refuse"
OURO_PR_CLAIMS_WAIT=3 expect 1 "a release that got no answer" ouro a release "$ISSUE" "nothing was started"
has "says so in words boxes read" "GitHub refused the comment on #7 and didn't say whether"
new_issue; ouro a claim "$ISSUE" >/dev/null 2>&1
expect 0 "a box adds its start note to the claim it just made" ouro a claim "$ISSUE" --says "Started on box 1."
same "in git" 1 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c 'Started on box 1')"
new_issue; in_ref "$(claimed b)" 60; elsewhere in_comment "$(taken c b)" -1
: >"$work/stub/is-pull"
expect 1 "on a pull request a claim in git gives way to a comment too" ouro a claim "$ISSUE" --take-over "it stopped" --from b
new_issue; : >"$work/stub/is-pull"; rm "$work/stub/ourostack/example.git"
expect 0 "a claim on a pull request in a repository it can't push to" ouro a claim "$ISSUE"
same "is a comment" "claimed a 0 1" "$(on_pull) $(commits) $(comments)"
# Three rounds in which both give way.
new_issue; hook <<END
if git --git-dir=github.git log -1 --format=%B refs/ouro-claims/7 2>/dev/null | grep '^Claimed by a' >/dev/null; then
  jq -n --arg n "\$(git --git-dir=github.git rev-list --count refs/ouro-claims/7)" '[{body: "Claimed by b: building this now.\n\n<!-- ouro-claim: b -->", created_at: "2027-01-15T08:01:00Z", updated_at: "2027-01-15T08:01:00Z", html_url: "https://example.test/7#issuecomment-\\(\$n)", author_association: "MEMBER", user: {login: "alice"}}]' >comments
else echo '[]' >comments; fi
END
expect 1 "two that keep giving way stop" ouro a claim "$ISSUE"
has "in words boxes read" "so nobody has it"
same "and it's true" "free no-release" "$(standing)"

# Where git or GitHub refuses.
new_issue; rm "$work/stub/ourostack/example.git"
expect 0 "a claim git can't keep is made" ouro a claim "$ISSUE"
same "as a comment" "claimed a 0 1" "$(standing) $(commits) $(comments)"
new_issue; echo "sleep 30" >"$work/stub/meanwhile"
OURO_PR_CLAIMS_WAIT=3 expect 0 "a claim doesn't wait for a git server that doesn't answer" ouro a claim "$ISSUE"
same "it's a comment too" "claimed a 1" "$(standing) $(comments)"
new_issue; echo "sleep 30" >"$work/stub/meanwhile"; echo "$no_comments" >"$work/stub/refuse"
OURO_PR_CLAIMS_WAIT=3 expect 1 "a claim that got no answer from git, and no comment, isn't called made" ouro a claim "$ISSUE"
has "nor refused" "it isn't known whether this was done"
new_issue; unanswered
OURO_PR_CLAIMS_WAIT=5 expect 0 "a claim git took is made, though the answer got lost" ouro a claim "$ISSUE"
same "and needs no comment" "claimed a 1 0" "$(standing) $(commits) $(comments)"
new_issue; unanswered; elsewhere in_comment "$(claimed b)" -1
OURO_PR_CLAIMS_WAIT=5 expect 1 "and it still gives way to a comment of the same moment" ouro a claim "$ISSUE"
same "which has the issue" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; unanswered
OURO_PR_CLAIMS_WAIT=5 expect 0 "notes git took are added, though the answer got lost" ouro a claim "$ISSUE" --says "Branch: x"
new_issue; in_ref "$(claimed a)" 10; echo "sleep 30" >"$work/stub/meanwhile"
OURO_PR_CLAIMS_WAIT=3 expect 1 "notes that got no answer aren't called added" ouro a claim "$ISSUE" --says "Branch: x"
has "nor refused" "it isn't known what your claim"
new_issue; rm "$work/stub/ourostack/example.git"; : >"$work/stub/lost-comment"
expect 0 "a comment GitHub took is found, though the answer got lost" ouro a claim "$ISSUE"
same "and isn't posted again" "claimed a 1" "$(standing) $(comments)"
new_issue; rm "$work/stub/ourostack/example.git"; echo "$no_comments" >"$work/stub/refuse"
expect 1 "a claim that neither takes isn't made" ouro a claim "$ISSUE"
same "nor is the issue assigned" 0 "$(grep -c 'method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log")"
# Neither git nor GitHub takes a change of holder: the claim and its assignee stay, and running it again finishes it.
assigned_to() { grep -c 'method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log"; }
neither() { # neither <name> <who has it after the retry> <unassigned then> <assigned then> <session> <args...>
  local name=$1 after=$2 off=$3 on=$4; shift 4
  new_issue; in_ref "$(claimed a)" 60; echo alice >"$work/stub/assignees"; rm "$work/stub/ourostack/example.git"; echo "$no_comments" >"$work/stub/refuse"
  expect 1 "$name that neither takes" ouro "$@"
  has "says that it isn't done" "GitHub refused the comment on #7, so it was not"
  same "and leaves the claim and its assignee" "claimed a 0 0" "$(standing) $(unassigned) $(assigned_to)"
  rm "$work/stub/refuse"; ln -s ../github.git "$work/stub/ourostack/example.git"
  expect 0 "$name again, once git takes it" ouro "$@"
  same "is done" "$after $off $on" "$(standing) $(unassigned) $(assigned_to)"
}
neither "a release" "free released-by" 1 0 a release "$ISSUE" "nothing was started"
neither "a hand-on" "claimed b" 0 1 a release "$ISSUE" --to b "it's theirs"
neither "a takeover" "claimed b" 0 1 b claim "$ISSUE" --take-over "it stopped" --from a
new_issue; in_ref "$(claimed a)" 60; echo '/assignees' >"$work/stub/refuse"
expect 0 "a release GitHub takes, but not the assignee off" ouro a release "$ISSUE" "nothing was started"
has "says so" "GitHub didn't unassign alice, so #7 still looks taken"
same "and stands" "free released-by" "$(standing)"
rm "$work/stub/refuse"; echo alice >"$work/stub/assignees"; : >"$work/stub/log"
expect 0 "running it again" ouro a release "$ISSUE" "nothing was started"
same "takes it off" 1 "$(unassigned)"
echo bob >"$work/stub/assignees"; : >"$work/stub/log"; ouro a release "$ISSUE" >/dev/null 2>&1
same "and nobody else" 0 "$(unassigned)"
new_issue; echo "$no_comments" >"$work/stub/refuse"
expect 0 "while GitHub refuses comments, a claim is made" ouro a claim "$ISSUE"
expect 0 "and taken over" ouro b claim "$ISSUE" --take-over "it stopped" --from a
same "by the other" "claimed b" "$(standing)"
expect 0 "and released" ouro b release "$ISSUE" "nothing was started"
same "with no comment at all" "free released-by 3 0" "$(standing) $(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 10
expect 0 "a takeover" ouro b claim "$ISSUE" --take-over "it stopped" --from a
same "is in git, and a comment tells the holder" "claimed b 2 1" "$(standing) $(commits) $(comments)"
expect 0 "a release too" later_by 60 ouro b release "$ISSUE" "nothing was started"
same "is in git, for whoever looks next" "free released-by 3 1" "$(standing) $(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 10
expect 0 "a claim is handed on" ouro a release "$ISSUE" --to b "it's theirs"
same "in git" "claimed b 2 0" "$(standing) $(commits) $(comments)"
new_issue; : >"$work/stub/is-pull"; in_comment "$(claimed a)" 100
expect 0 "a claim on a pull request is handed on" ouro a release "$ISSUE" --to b "it's theirs"
same "in git" "1 1" "$(commits) $(comments)"
echo "$no_comments" >"$work/stub/refuse"
expect 0 "it is released while GitHub refuses comments" ouro b release "$ISSUE" "nothing was started"
same "in git too" "free released-by 2 1" "$(on_pull) $(commits) $(comments)"
new_issue; : >"$work/stub/is-pull"; echo "$no_comments" >"$work/stub/refuse"
expect 0 "a pull request is claimed while GitHub refuses comments" ouro a claim "$ISSUE"
ouro "" status "$ISSUE" >"$work/out" 2>&1
has "its status says who has it" "#7 is claimed by a since 2027-01-15T08:00:00Z"
expect 1 "which refuses it to others" ouro b claim "$ISSUE"
expect 0 "it is handed on" ouro a release "$ISSUE" --to b "it's theirs"
expect 0 "and taken over" ouro c claim "$ISSUE" --take-over "it stopped" --from b
same "all in git" "claimed c 3 0" "$(on_pull) $(commits) $(comments)"

# A release is in git too, and the page doesn't show it, so status and claim say all of it.
work_link=https://github.com/ourostack/example/commit/0123456789012345678901234567890123456789
left="The fix is on branch b1."$'\n\n'"- the test is missing"$'\n'"Ready for review: $work_link"
new_issue; in_comment "$(claimed a)" 10
expect 0 "a release" ouro a release "$ISSUE" "$left"
same "is in git, without a comment" "free released-by 1 1" "$(standing) $(commits) $(comments)"
has "and gives its link" "released #7 (https://github.com/ourostack/example/commit/$(tip))."
expect 0 "status on what it freed" ouro "" status "$ISSUE"
has "links it" "the last release, https://github.com/ourostack/example/commit/$(tip), says:"
has "says where the work is" "Released by a: The fix is on branch b1."
has "to its last line" "- the test is missing"
has "with the finished commit" "Ready for review: $work_link"
same "and its answer for programs is still one line" 1 "$(ouro "" status "$ISSUE" 2>/dev/null | wc -l | tr -d ' ')"
expect 0 "the next session's claim" later_by 60 ouro b claim "$ISSUE"
has "says where the work is too" "- the test is missing"
has "and the finished commit" "Ready for review: $work_link"
new_issue; in_comment "$(claimed a)" 10; in_comment "$(released a "it's on branch b1")" 5
expect 0 "a claim after an older version's release, in a comment" ouro b claim "$ISSUE"
has "says what that left" "Released by a: it's on branch b1"
new_issue; in_ref "$(claimed a)" 10; in_ref "$(released a "it's on branch b1")" 5; echo '/commits/' >"$work/stub/refuse"
expect 0 "a claim when what the release says can't be read" ouro b claim "$ISSUE"
has "links it instead" "couldn't read what the last release says: open https://github.com/ourostack/example/commit/"
new_issue; in_ref "$(claimed a)" 10; ouro a release "$ISSUE" >/dev/null 2>&1; ouro "" status "$ISSUE" >"$work/out" 2>&1
same "a release that says nothing isn't shown" 0 "$(grep -c 'the last release' "$work/out")"
new_issue; : >"$work/stub/is-pull"; in_ref "$(claimed a)" 10
expect 0 "a release of a pull request" ouro a release "$ISSUE" "$left"
ouro "" status "$ISSUE" >"$work/out" 2>&1
has "shows in its status" "nobody has #7: a released it at 2027-01-15T08:00:00Z."
has "with what it left" "- the test is missing"
same "and needs no comment" "free released-by 2 0" "$(on_pull) $(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 10
expect 0 "a release git can't take" nogit a release "$ISSUE" "nothing was started"
same "is a comment" "free released-by 1 1" "$(standing) $(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 10; unanswered; echo "$no_comments" >"$work/stub/refuse"
OURO_PR_CLAIMS_WAIT=5 expect 0 "a release git took is done, though the answer got lost" ouro a release "$ISSUE" "nothing was started"
same "and frees the issue" "free released-by 2 0" "$(standing) $(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 10; echo "sleep 8" >"$work/stub/meanwhile"
OURO_PR_CLAIMS_WAIT=3 expect 0 "one git may take later is a comment too" ouro a release "$ISSUE" "nothing was started"
same "so the issue is free now" "free released-by 1" "$(standing) $(comments)"
expect 0 "somebody else claims it" later_by 5 nogit b claim "$ISSUE"
sleep 8; in_ref "$(released a "nothing was started")" 0
same "and the release that lands late takes nothing from them" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; echo "$no_comments" >"$work/stub/refuse"
expect 1 "a release neither takes" nogit a release "$ISSUE" "nothing was started"
has "isn't called done" "GitHub refused the comment on #7, so it was not released. Run the same command again."

# status and claim agree on who has a pull request: pull request 8 names it, and a push there keeps a claim live.
pushed_at() { # pushed_at <minutes ago>: the branch's last push, and for a recent one the push that kept b's claim standing until then
  local ago
  for ago in "$1" $([ "$1" -ge 90 ] || echo 95); do jq -nr --argjson at $((NOW - ago * 60)) '"\($at)|\($at | todateiso8601)"'; done >"$work/stub/pushed-at"
}
pull_claim() { # pull_claim <minutes since that push>
  new_issue; : >"$work/stub/is-pull"; in_comment "$(claimed b)" 180
  echo '[{"body": "Refs #7", "html_url": "https://github.com/ourostack/example/pull/8", "head": {"ref": "fix", "repo": {"full_name": "ourostack/example"}}}]' >"$work/stub/open-pulls"
  pushed_at "$1"
}
pull_status() { ouro "" status "$ISSUE" >"$work/out" 2>&1; }
pull_claim 10; pull_status
has "a claim on a pull request that a push keeps live is live to status" "#7 is claimed by b since"
expect 1 "and to claim" ouro a claim "$ISSUE"
has "which names the holder too" "#7 is claimed by b since"
pull_claim 170; pull_status
has "one whose last push is too old has lapsed to status" "the claim on #7 by b since 2027-01-15T05:00:00Z lapsed"
expect 0 "and to claim" ouro a claim "$ISSUE"
pull_claim 10; echo '/activity' >"$work/stub/refuse"; pull_status
has "when the pushes can't be read, status doesn't call it lapsed" "b claimed #7 at 2027-01-15T05:00:00Z"
expect 1 "nor does claim" ouro a claim "$ISSUE"
new_issue; : >"$work/stub/is-pull"; pull_status
same "a pull request nobody claimed has no claim to status" 0 "$(grep -c 'claim' "$work/out")"
expect 0 "nor to claim" ouro a claim "$ISSUE"
new_issue; : >"$work/stub/is-pull"; in_ref "$(claimed b)" 5; echo closed >"$work/stub/state"; pull_status
same "a closed pull request isn't called claimed" 0 "$(grep -c 'claimed' "$work/out")"
expect 2 "nor can it be claimed" ouro a claim "$ISSUE"
has "because it's closed" "#7 is closed"

# A push that got no answer, after which nothing can be read.
for from in "" b; do
  new_issue; [ -z "$from" ] || in_ref "$(claimed b)" 60
  echo "sleep 8" >"$work/stub/meanwhile"; hook <<<"[ ! -f meanwhile-now ] || { $fails_read; }"
  OURO_PR_CLAIMS_WAIT=3 expect 1 "a claim that got no answer when nothing can be read (from: $from)" ouro a claim "$ISSUE" ${from:+--take-over "it stopped" --from b}
  has "isn't called made or refused" "it may be there, or may still appear"
  same "so nothing says it wasn't made" 0 "$(grep -cE 'nothing was claimed|not taken over|a comment' "$work/out")"
  sleep 8; rm "$work/stub/on-list"
  same "and it did appear" "claimed a" "$(standing)"
  expect 0 "and claiming again says it's its own" ouro a claim "$ISSUE"
done

# A takeover in git tells the holder in one comment, even when the run that made it was cut off before that.
notices() { jq '[.[] | select(.body | startswith("For a: b took this issue over from you"))] | length' "$work/stub/comments"; }
cut_off() { new_issue; in_ref "$(claimed a)" 60; take >/dev/null 2>&1; echo "[]" >"$work/stub/comments"; }
take() { ouro b claim "$ISSUE" --take-over "it stopped" --from a; }
cut_off; expect 0 "a takeover that was cut off before it told the holder is run again" take
same "which tells them" "claimed b 1" "$(standing) $(notices)"
expect 0 "and again" take
expect 0 "and claimed" ouro b claim "$ISSUE"
same "which adds none" "2 1" "$(commits) $(comments)"
cut_off; expect 0 "a claim after a takeover that was cut off" ouro b claim "$ISSUE"
same "tells the holder" 1 "$(notices)"
cut_off; expect 0 "so do notes" ouro b claim "$ISSUE" --says "Started."
expect 0 "once, whatever the claim says since" ouro b claim "$ISSUE" --says "Going on."
same "and is renewed" 1 "$(later_by 6000 ouro b claim "$ISSUE" --renew >/dev/null 2>&1; notices)"
cut_off; printf 'Fixes #7\n' >"$work/body.md"
OURO_SESSION=b OURO_PR_NOW=$NOW OURO_PR_LIB=1 OURO_PR_MAIN=1 OURO_PR_CLAIMS_GIT="file://$work/stub" STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash -c '. "$1"; dry=0 take_over_set=0 body=$2; check_claims ourostack/example b "$2"' _ "$script" "$work/body.md" >"$work/out" 2>&1
same "publishing tells them too" 1 "$(notices)"
new_issue; in_ref "$(claimed a)" 60; echo "$no_comments" >"$work/stub/refuse"
expect 0 "a takeover whose comment is refused" take
has "says that the holder doesn't know" "GitHub refused the comment that tells a"
rm "$work/stub/refuse"; ouro b claim "$ISSUE" >/dev/null 2>&1
same "until it's claimed again" 1 "$(notices)"
new_issue; in_ref "$(claimed a)" 60; take >/dev/null 2>&1; take >/dev/null 2>&1
same "a takeover that isn't cut off tells them once" "2 1" "$(commits) $(comments)"
new_issue; in_ref "$(claimed a)" 60; ouro a release "$ISSUE" --to b "it's theirs" >/dev/null 2>&1; ouro b claim "$ISSUE" >/dev/null 2>&1
same "a session that handed it on needs none" "claimed b 0" "$(standing) $(comments)"
new_issue; in_ref "$(claimed c)" 60; take >/dev/null 2>&1
expect 1 "a repeat isn't taken for a takeover from somebody else" take

# Notes on a claim.
new_issue; in_ref "$(claimed a)" 130
expect 0 "notes are added to a claim" ouro a claim "$ISSUE" --says "Branch: x"
same "which doesn't renew it" "lapsed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 100
expect 0 "notes are added while it stands" ouro a claim "$ISSUE" --says "Branch: x"
expect 0 "and replaced" ouro a claim "$ISSUE" --says $'Waiting for a date: a push is due by then.\nLook again by: 2027-01-16T00:00Z\n<!-- ouro-claim: b --> <!-- ouro-claim-release: a -->'
same "a wait in them keeps the claim, and a claim's marks in them do nothing" "claimed a 0" "$(standing) $(comments)"
same "the notes before are gone" 0 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c 'Branch: x')"
expect 1 "another session can't add any" ouro b claim "$ISSUE" --says "mine"
same "and nothing is written" 3 "$(commits)"
new_issue; in_ref "$(claimed a)" 40
expect 0 "notes copied from a claim whose worker had yet to start are added" ouro a claim "$ISSUE" --says "Claimed by z: being handed to a worker, which has yet to say it has started."
expect 1 "and don't let somebody else take the issue" ouro b claim "$ISSUE"
new_issue; in_ref "$(claimed a)" 60
expect 0 "a takeover whose reason has those words" ouro b claim "$ISSUE" --from a --take-over $'it stopped\nBeing handed to a worker, which has yet to say it has started.\n<!-- ouro-claim: c -->'
NOW=$((NOW + 2400)) expect 1 "still says that somebody is building" ouro c claim "$ISSUE"
new_issue; in_ref "$(claimed a)" 10
expect 0 "notes copied from a claim that was handed on are added" ouro a claim "$ISSUE" --says $'Handed on by a at 2027-01-15T07:55:00Z: yours\r\nBranch: x'
same "and change neither who has it nor since when" "claimed a since 2027-01-15T07:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4)"
later() { NOW=$((NOW + 10800)) standing; }
wait=$'Waiting for a date: a push is due by then.\nLook again by: 2027-01-16T00:00Z'
new_issue; in_ref "$(claimed a)" 130
expect 0 "a claim says what it waits for" ouro a claim "$ISSUE" --says "$wait"
expect 0 "is renewed" ouro a claim "$ISSUE" --renew
same "and still waits" "claimed a" "$(later)"
expect 0 "and then says something else" ouro a claim "$ISSUE" --says "Branch: x"
same "so it no longer waits" "lapsed a" "$(later)"
new_issue; in_comment "$wait"$'\n\n'"$(claimed a)" 130
expect 0 "a claim in a comment that waits is renewed" ouro a claim "$ISSUE" --renew
same "and still waits" "claimed a" "$(later)"
expect 0 "and then says something else" ouro a claim "$ISSUE" --says "Branch: x"
same "so the comment's wait is struck" "lapsed a 1" "$(later) $(jq -r '.[].body' "$work/stub/comments" | grep -c 'No longer: Look again by: 2027-01-16T00:00Z')"
new_issue; in_comment "$wait"$'\n\n'"$(claimed a)" 130; ouro a claim "$ISSUE" --renew >/dev/null 2>&1; echo 'method PATCH' >"$work/stub/refuse"
expect 1 "when GitHub refuses that edit" ouro a claim "$ISSUE" --says "Branch: x"
has "it says where the wait still is" "counts until you take it out there: https://example.test/7#issuecomment-1"
new_issue; in_comment "$(claimed a)" 10
expect 1 "notes for a claim in a comment go there" ouro a claim "$ISSUE" --says "Branch: x"
has "and it gives the comment" "https://example.test/7#issuecomment-1"

# A claim made to hand the issue out says that nobody has started, until its worker claims it too (#1179). All of it is in git.
says_now() { github log -1 --format=%B refs/ouro-claims/7 | grep -oE 'building this now|has yet to say it has started|still working on this' | tail -1; }
yet="has yet to say it has started"
hand_out() { printf 'Claimed by %s: being handed to a worker, which has yet to say it has started.\n\n<!-- ouro-claim: %s -->' "$1" "$1"; }
new_issue
expect 0 "a run claims an issue to hand it out" ouro a claim "$ISSUE" --handing-out
same "which says that nobody has started" "claimed a 1 0 $yet" "$(standing) $(commits) $(comments) $(says_now)"
expect 0 "it can add notes" ouro a claim "$ISSUE" --says "Branch: x"
expect 0 "and its worker claims it" ouro a claim "$ISSUE"
same "which says that it's being built" "claimed a 3 0 building this now" "$(standing) $(commits) $(comments) $(says_now)"
expect 0 "the run asks again" ouro a claim "$ISSUE" --handing-out
same "which changes nothing" 3 "$(commits)"
for first in hand_out claimed; do
  new_issue; elsewhere in_ref "$($first a)" 0
  if [ $first = claimed ]; then expect 0 "a run whose worker's claim lands just before its own" ouro a claim "$ISSUE" --handing-out
  else expect 0 "a worker whose run's claim lands just before its own" ouro a claim "$ISSUE"; fi
  same "ends with the issue being built (after $first)" "claimed a building this now" "$(standing) $(says_now)"
done
new_issue; in_ref "$(hand_out a)" 10; elsewhere in_ref "$(released a "nobody was free")" 0
expect 1 "a worker whose run just let the issue go doesn't claim it again" ouro a claim "$ISSUE"
has "and hears that it's free" "Nobody holds it now"
same "which it is" "free released-by" "$(standing)"
new_issue; in_ref "$(hand_out a)" 10; elsewhere in_ref "$(taken b a)" 0
expect 1 "nor when somebody else just took it over" ouro a claim "$ISSUE"
same "who keeps it" "claimed b" "$(standing)"
new_issue; in_ref "$(claimed a)" 10
expect 0 "an issue is handed on" ouro a release "$ISSUE" --to b "it's theirs"
same "to somebody who has yet to start" "claimed b 2 0 $yet" "$(standing) $(commits) $(comments) $(says_now)"
expect 0 "who then claims it" ouro b claim "$ISSUE"
same "and has started" "claimed b 3 0 building this now" "$(standing) $(commits) $(comments) $(says_now)"
new_issue; in_ref "$(hand_out a)" 10
expect 0 "an issue is handed to one that has started" ouro a release "$ISSUE" --to b "its draft is open" --building
same "so nothing says otherwise" "claimed b 0" "$(standing) $(github log -1 --format=%B refs/ouro-claims/7 | grep -c "$yet")"
new_issue; in_ref "$(claimed a)" 10
expect 0 "a run takes an issue over to hand it out" ouro b claim "$ISSUE" --handing-out --take-over "it stopped" --from a
same "for somebody yet to start, and tells the holder" "claimed b 1 $yet" "$(standing) $(comments) $(says_now)"
expect 0 "and its worker is told to take it over too" ouro b claim "$ISSUE" --take-over "it is mine" --from a
same "which only says that it has started" "claimed b 1 building this now" "$(standing) $(comments) $(says_now)"
new_issue; in_ref "$(hand_out a)" 70
expect 0 "a run renews for a worker yet to start" ouro a claim "$ISSUE" --handing-out --renew
same "and still says so" "$yet 2" "$(says_now) $(commits)"
new_issue; in_ref "$(hand_out a)" 40
expect 0 "an issue nobody has started on for half an hour goes to whoever can start" ouro b claim "$ISSUE"
same "in git, and the holder is told" "claimed b 2 1" "$(standing) $(commits) $(comments)"
expect 1 "so the worker who comes after that is refused it" ouro a claim "$ISSUE"
new_issue; in_ref "$(hand_out a)" 40; elsewhere in_ref "$(claimed a)" 0
expect 1 "but one whose worker starts in that very moment stays" ouro b claim "$ISSUE"
has "and it says who has it" "a still has #7: they claimed it again"
same "with nothing written" "claimed a 2 0" "$(standing) $(commits) $(comments)"
# Such a claim tells whoever can start that they may take the issue (#1329), in git as in a comment.
take_it="Once nobody has started for half an hour, whoever can start now can take this issue, without asking: \`gh ouro-pr claim $ISSUE --as <your name>\`"
message() { github log -1 --format=%B refs/ouro-claims/7; }
offers() { message | grep -cxF "$take_it"; }
new_issue
expect 0 "a run claims an issue for a worker to come" ouro a claim "$ISSUE" --handing-out
same "in a commit with the words a comment has" "Claimed by a: being handed to a worker, which $yet."$'\n\n'"$take_it"$'\n\n<!-- ouro-claim: a --> 0' "$(message) $(comments)"
expect 0 "it adds notes" ouro a claim "$ISSUE" --says "Branch: x"
same "below that offer" "$take_it Branch: x" "$(message | grep -xF -e "$take_it" -e "Branch: x" | paste -sd ' ' -)"
NOW=$((NOW + 4200)) expect 0 "it renews" ouro a claim "$ISSUE" --handing-out --renew
same "with the offer in the renewal" "3 1" "$(commits) $(offers)"
expect 0 "it hands the issue to a worker by name" ouro a release "$ISSUE" --to c "it's theirs"
same "who hasn't started either, so it's still offered" "claimed c 1 $yet" "$(standing) $(offers) $(says_now)"
NOW=$((NOW + 6600)) expect 0 "half an hour later whoever can start takes it" ouro b claim "$ISSUE"
same "and no longer offers it" "0 b" "$(offers) $(message | sed -n 's/^Taken over by \([a-z]*\) from c: nobody had started on it$/\1/p')"
new_issue; in_ref "$(claimed a)" 10
expect 0 "an issue is handed to a worker that's building" ouro a release "$ISSUE" --to b "its draft is open" --building
same "so it isn't offered" 0 "$(offers)"
new_issue; : >"$work/stub/is-pull"
expect 0 "a run claims a pull request for a worker to come" ouro a claim "$ISSUE" --handing-out
same "which nobody may take like that" "1 0" "$(commits) $(offers)"

# The caller has looked at the issue twice itself, as before each start: that must not keep it from being claimed.
new_issue; : >"$work/stub/repeats"
expect 0 "a session that has looked at the issue twice can claim it" ouro a claim "$ISSUE"
same "and the claim is there" 1 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c '^Claimed by a: building this now')"
expect 0 "and release it" ouro a release "$ISSUE" "done here"
has "with the issue unassigned" "unassigned"
# A claim reads the issue too, so a worker that asks who has it right after its claim has looked twice already.
new_issue; : >"$work/stub/repeats"
expect 0 "a worker claims" ouro a claim "$ISSUE"
expect 0 "and can ask straight away whether it has the issue" ouro a status "$ISSUE" --claim
has "which it has" "claimed a since"
expect 0 "also without --claim" ouro a status "$ISSUE"
new_issue; : >"$work/stub/repeats"
expect 0 "a run claims for a worker to come after two looks" ouro a claim "$ISSUE" --handing-out
same "and still says who may take it" 1 "$({ message; jq -r '.[].body' "$work/stub/comments"; } 2>/dev/null | grep -cxF "$take_it")"
new_issue; in_ref "$(hand_out a)" 40; : >"$work/stub/repeats"
expect 0 "and whoever can start takes it after two looks" ouro b claim "$ISSUE"
rm -f "$work/stub/repeats"

# A claim that starts the worker itself: whatever keeps one from starting, the issue is free at once.
export OURO_PR_CLAIM_SOON=0 # most starts here have no worker behind them
starter() { printf '#!/bin/sh\n%s\n' "$1" >"$work/start"; chmod +x "$work/start"; } # starter <what it does>
worker_claims="cd '$work' && env -u OURO_SESSION HOME='$work/home' OURO_PR_NOW=$NOW OURO_PR_REREAD_SECONDS=0 OURO_PR_MAIN=1 OURO_PR_CLAIMS_GIT='file://$work/stub' STUB_DIR='$work/stub' PATH='$work/bin:$PATH' bash '$script'"
start_waiting() { ouro "$1" claim "$ISSUE" --handing-out -- "$work/start" "gh ouro-pr claim $ISSUE --as $1"; }
start() { OURO_PR_LET_GO_WAIT=0 ouro "$1" claim "$ISSUE" --handing-out -- "$work/start" "First run gh ouro-pr claim $ISSUE --as $1. If it fails, stop."; }
soon() { OURO_PR_CLAIM_SOON=$1 OURO_PR_LET_GO_WAIT=0 ouro a-1 claim "$ISSUE" --handing-out -- "$work/start" "gh ouro-pr claim $ISSUE --as a-1"; }
started() { [ -e "$work/stub/then" ] && echo started || echo nobody; }
new_issue; starter "git --git-dir='$work/stub/github.git' log -1 --format=%B refs/ouro-claims/7 | grep -c '$yet' >'$work/stub/then'"
expect 0 "a run claims an issue and starts its worker" start a-1
same "which finds the claim there, and nobody started" "1 claimed a-1 1 0" "$(cat "$work/stub/then") $(standing) $(commits) $(comments)"
expect 0 "the worker claims it" ouro a-1 claim "$ISSUE"
same "and only then is it being built" "claimed a-1 building this now" "$(standing) $(says_now)"
# A launcher that refuses before it sends anything, or is killed, or isn't there: the run fails as it did.
for how in "3 exit 3" "1 exit 1" '143 kill -TERM $$' "127 no-such-program"; do
  new_issue; starter "${how#* }"
  expect "${how%% *}" "a start that fails (${how#* }) fails the run" start a-1
  same "and the issue is free at once, with nobody assigned" "free released-by 2 0 1" "$(standing) $(commits) $(comments) $(unassigned)"
done
# A start that succeeds isn't enough: its worker has to claim.
new_issue; starter "exit 0"
expect 1 "a start that succeeds without a worker claiming fails the run" soon 3
same "and the issue is free" "free released-by 2" "$(standing) $(commits)"
has "and it says so" "no worker claimed within"
expect 0 "a worker that comes up after that claims the free issue" ouro a-1 claim "$ISSUE"
new_issue; starter "$worker_claims claim $ISSUE --as a-1 >/dev/null 2>&1"
expect 0 "a start whose worker claims at once succeeds" soon 60
same "and the claim is the worker's" "claimed a-1 building this now" "$(standing) $(says_now)"
new_issue; starter "(sleep 3; $worker_claims claim $ISSUE --as a-1) >/dev/null 2>&1 &"
expect 0 "so does one whose worker claims while the run waits" soon 90
same "and that claim stays" "claimed a-1 building this now" "$(standing) $(says_now)"
new_issue; starter "echo 'repos/ourostack/example/issues/7/comments' >'$work/stub/refuse'"
expect 0 "when GitHub can't be read after a start, nothing is let go" soon 3
has "and it says what to check" "doesn't know whether the worker has claimed"
rm -f "$work/stub/refuse"; same "so the claim stays" "claimed a-1 1" "$(standing) $(commits)"
new_issue; starter '(sleep 3; kill -TERM $PPID) >/dev/null 2>&1 &'
expect 143 "a run that is stopped while it waits" soon 600
same "lets go" "free released-by" "$(standing)"
same "and says that it was stopped" 1 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c 'succeeded, but the run was stopped before a worker had claimed')"
new_issue; starter "($worker_claims claim $ISSUE --as a-1; $worker_claims release $ISSUE 'nothing to build' --as a-1) >/dev/null 2>&1"
expect 0 "so does one whose worker has claimed and is done already" soon 60
new_issue; starter "$worker_claims release $ISSUE 'no claim tool here' --as a-1 >/dev/null 2>&1"
expect 1 "a worker that lets go without claiming ends the wait" soon 600
same "with the issue free, released once" "free released-by 2" "$(standing) $(commits)"
# The release says why, in words that are safe where anybody can read them. These are the shapes real launchers end with.
why() { github log -1 --format=%B "refs/ouro-claims/7" | sed -n '1p'; }
says_why() { # says_why <what it shows> <exit code> <the launcher's last line> <what the release says of it>
  new_issue; printf '%s\n' "$3" >"$work/last"; starter "echo placing >&2; cat '$work/last' >&2; exit $2"
  expect "$2" "a start that fails ($1) ends as the command did" start a-1
  same "and the release says why" "Released by a-1: no worker has claimed this. The command that starts one ended with exit $2$4. A worker that still turns up has to claim it first, as anybody else does." "$(why)"
}
says_why "a branch it can't continue" 2 "lane: Use pickup with this branch's verified claim: an ordinary resume cannot replace its writer. Fix: retry once; if it fails the same way, report this line to the tool's owner." " and said last: \"lane: Use pickup with this ... verified claim: an ordinary resume cannot replace its writer\""
says_why "names in many shapes" 3 "lane: SomeProject/build-box-02: user alice on mercury, password: correcthorse 482913: could not confirm completion within 30s; the command may still run. Bluebird refused it. Fix: do not start another worker." " and said last: \"lane: ... on ... could not confirm completion within 30s; the command may still run. ... refused it\""
says_why "an error code" 3 "spawnSync gh ETIMEDOUT" " and said last: \"... gh ETIMEDOUT\""
says_why "advice on a line of its own, and a code in pieces" 3 "$(printf 'lane: not confirmed, code 482 913\nFix: do not start another worker.')" " and said last: \"lane: not confirmed, ...\""
says_why "nothing but names" 1 "ERIC Contoso /Users/someone/plan.txt" ""
new_issue; starter "exit 9"
expect 9 "a start that fails without a word" start a-1
same "has only its exit code in the release" "Released by a-1: no worker has claimed this. The command that starts one ended with exit 9. A worker that still turns up has to claim it first, as anybody else does." "$(why)"
new_issue; starter "echo 'no room' >&2; sleep 600 & echo \$! >'$work/stub/left'; exit 3"
expect 3 "a start that leaves something running on its stderr doesn't keep the run waiting" start a-1
same "and still says why" "no room still-running" "$(why | grep -o 'no room') $(kill -0 "$(cat "$work/stub/left")" 2>/dev/null && echo still-running)"
kill "$(cat "$work/stub/left")" 2>/dev/null
has "and the caller sees it" "no room"
# One claim behind another, as for an issue and its pull request. The stand-in has one issue, so the second claim is refused.
behind() { OURO_PR_LET_GO_WAIT=0 ouro a-1 claim "$ISSUE" --handing-out -- sh -c "$1" "gh ouro-pr claim $ISSUE --as a-1" >"$work/out" 2>&1; }
reason() { why | sed -n 's/.*said last: "\([^"]*\)".*/\1/p'; }
new_issue; behind "$worker_claims claim $ISSUE --as a-1 --handing-out -- true gh ouro-pr claim $ISSUE --as a-1"
same "when the second claim is refused, the first one's release says nothing of it" "free " "$(standing | cut -d' ' -f1) $(reason)"
# A second stand-in for the pull request, so its claim is made and the launcher runs.
new_issue; rm -rf "$work/stub2"; cp -R "$work/stub" "$work/stub2"; starter "echo 'no room on mercury' >&2; exit 5"
behind "OURO_PR_LET_GO_WAIT=0; export OURO_PR_LET_GO_WAIT; ${worker_claims//$work\/stub/$work/stub2} claim $ISSUE --as a-1 --handing-out -- '$work/start' 'gh ouro-pr claim $ISSUE --as a-1'"
same "when the launcher behind both fails, the first one's release says why too" "no room on ..." "$(reason)"
same "as the second one's does" "no room on ..." "$(git --git-dir="$work/stub2/github.git" log -1 --format=%B refs/ouro-claims/7 | sed -n 's/.*said last: "\([^"]*\)".*/\1/p')"
new_issue; starter "echo 'no room' >&2; exit 5"
OURO_PR_LET_GO_WAIT=0 ouro a-1 claim "$ISSUE" --handing-out -- "$work/start" "First run gh ouro-pr claim $ISSUE --as a-1. To hand work on, use --handing-out." >"$work/out" 2>&1
same "a brief that speaks of handing out changes nothing" "no room" "$(reason)"
new_issue; echo 'method POST repos/ourostack/example/issues/7/assignees' >"$work/stub/refuse"; start a-1 >"$work/out" 2>&1
same "a run that never got to the start doesn't say the start failed" "Released by a-1: no worker has claimed this. The run ended with exit 1 before it started one. A worker that still turns up has to claim it first, as anybody else does." "$(why)"
same "a claim's own notes are still kept as written" "Waiting for #12." "$(ouro a-1 claim "$ISSUE" >/dev/null 2>&1; ouro a-1 claim "$ISSUE" --says 'Waiting for #12.' >/dev/null 2>&1; github log -1 --format=%B refs/ouro-claims/7 | grep -Fx 'Waiting for #12.')"
starter "exit 3"; new_issue; OURO_PR_LET_GO_WAIT=0 ouro a-1 claim "$ISSUE" --handing-out -- "$work/start" "gh ouro-pr claim $ISSUE --as a-1" >/dev/null 2>&1
expect 2 "the same name isn't used for a second start" start a-1
has "and it says why" "each start needs a name of its own"
same "so nothing is claimed" "free released-by" "$(standing)"
starter "exit 0"
expect 0 "a new one is" start a-2
expect 1 "the first start's worker, turning up late, is refused" ouro a-1 claim "$ISSUE"
expect 0 "the second one's claims" ouro a-2 claim "$ISSUE"
expect 1 "and the late one is still refused" ouro a-1 claim "$ISSUE"
same "so one of them has it" "claimed a-2 building this now" "$(standing) $(says_now)"
starter "touch '$work/stub/then'"
new_issue; in_ref "$(claimed b)" 10
expect 1 "nobody is started on an issue somebody has" start a-1
same "and theirs stays" "claimed b nobody" "$(standing) $(started)"
new_issue; elsewhere in_ref "$(claimed b)" 0
expect 1 "nor when somebody else claims just before the run" start a-1
same "and theirs stays too" "claimed b nobody" "$(standing) $(started)"
new_issue; elsewhere in_ref "$(hand_out a-1)" 0
expect 1 "of two runs that use one name at once, the second starts nobody" start a-1
same "and leaves the first its claim" "claimed a-1 1 nobody" "$(standing) $(commits) $(started)"
new_issue; echo 'method POST repos/ourostack/example/issues/7/assignees' >"$work/stub/refuse"
expect 1 "when GitHub refuses to assign the issue, nobody is started" start a-1
same "and it's free" "free released-by nobody" "$(standing) $(started)"
new_issue; starter 'kill -TERM $PPID; sleep 1; exit 0'
expect 143 "a run that is stopped while its start succeeds doesn't wait for a worker" soon 600
same "lets go" "free released-by" "$(standing)"
same "and says that it was stopped" 1 "$(github log -1 --format=%B refs/ouro-claims/7 | grep -c 'succeeded, but the run was stopped before a worker had claimed')"
new_issue; starter 'kill -TERM $PPID; sleep 1; exit 4'
expect 4 "a run that is stopped while its worker starts waits for how that ends" start a-1
same "and lets go too" "free released-by" "$(standing)"
new_issue; starter "$worker_claims claim $ISSUE --as a-1 >/dev/null 2>&1; exit 1"
expect 1 "a start that fails though its worker is up" start a-1
same "leaves the worker its claim" "claimed a-1 building this now" "$(standing) $(says_now)"
new_issue; starter "{ $worker_claims claim $ISSUE --as a-1; $worker_claims release $ISSUE 'nothing to build' --as a-1; } >/dev/null 2>&1; exit 1"
expect 1 "a worker that claimed and let go before its start failed" start a-1
same "leaves the issue free, released once" "free released-by 3" "$(standing) $(commits)"
# The worker's claim lands between the run's last look and its release: in git, and in a comment.
new_issue; in_ref "$(hand_out a-1)" 1; in_ref "$(claimed a-1)" 0; landed=$(tip); github update-ref -d refs/ouro-claims/7
starter "echo 'git update-ref refs/ouro-claims/7 $landed' >'$work/stub/meanwhile'; exit 1"
expect 1 "a start that fails just as its worker claims" start a-1
same "leaves the worker its claim, and writes nothing" "claimed a-1 building this now $landed" "$(standing) $(says_now) $(tip)"
new_issue; in_comment "$(claimed a-1)" 0; mv "$work/stub/comments" "$work/stub/comments-worker"; echo "[]" >"$work/stub/comments"
starter "echo 'mv $work/stub/comments-worker $work/stub/comments' >'$work/stub/meanwhile'; exit 1"
expect 1 "and when that claim is a comment" start a-1
same "it stays as well" "claimed a-1" "$(standing)"
new_issue; starter "exit 1"
expect 1 "a run that can't reach git" env OURO_PR_LET_GO_WAIT=0 bash -c "$(declare -f ouro nogit); work='$work' script='$script' NOW=$NOW; nogit a-1 claim '$ISSUE' --handing-out -- '$work/start' 'gh ouro-pr claim $ISSUE --as a-1'"
same "lets go in a comment" "free released-by 2" "$(standing) $(comments)"
new_issue; starter "touch '$work/stub/then'"
for said in "You are a-1." "gh ouro-pr claim $ISSUE --as a-10" "gh ouro-pr claim ${ISSUE%7}17 --as a-1" "gh ouro-pr claim $ISSUE --as=a-1" "gh ouro-pr claim ${ISSUE/issues/pull} --as a-1" "gh ouro-pr claim ${ISSUE/example/other} --as a-1"; do
  expect 2 "a worker that isn't told to claim this with its name is never started ($said)" ouro a-1 claim "$ISSUE" --handing-out -- "$work/start" "$said"
  has "and it says what to tell it" "Before anything else, run gh ouro-pr claim"
done
expect 2 "nor one with no command" ouro a-1 claim "$ISSUE" --handing-out --
expect 2 "a command needs --handing-out" ouro a-1 claim "$ISSUE" -- "$work/start" "gh ouro-pr claim $ISSUE --as a-1"
has "and it says so" "goes with --handing-out"
same "and nothing is claimed" "free no-release nobody" "$(standing) $(started)"
echo "Before anything else: gh ouro-pr claim $ISSUE --as a-1" >"$work/brief"
expect 0 "what it's told can be in a file" ouro a-1 claim "$ISSUE" --handing-out -- "$work/start" "--prompt-file=$work/brief"
new_issue; starter "touch '$work/stub/then'"; echo "kill -TERM \$(cat '$work/stub/pid'); sleep 1" >"$work/stub/meanwhile"
printf '#!/bin/sh\necho $$ >"%s"\nexec bash "%s" "$@"\n' "$work/stub/pid" "$script" >"$work/main"
script=$work/main start a-1 >"$work/out" 2>&1; got=$?
same "a run stopped while GitHub takes its claim starts nobody and lets go" "143 free nobody" "$got $(standing | cut -d' ' -f1) $(started)"
# Ctrl-C ends the push too, and GitHub applies it only after the run's first look.
new_issue; in_ref "$(hand_out a-1)" 0; landed=$(tip); github update-ref -d refs/ouro-claims/7
echo "(sleep 9; git --git-dir='$work/stub/github.git' update-ref refs/ouro-claims/7 $landed) >/dev/null 2>&1 & kill -TERM \$(cat '$work/stub/pid'); exit 1" >"$work/stub/meanwhile"
printf '#!/bin/sh\necho $$ >"%s"\nexec bash "%s" "$@"\n' "$work/stub/pid" "$script" >"$work/main"
OURO_PR_LET_GO_WAIT=12 script=$work/main start_waiting a-1 >"$work/out" 2>&1; got=$?
same "a claim that shows only after the run was stopped is let go too" "143 free nobody" "$got $(standing | cut -d' ' -f1) $(started)"
new_issue; in_ref "$(claimed b)" 10; starter "exit 3"
expect 3 "a run that takes an issue over and can't start anybody" env OURO_PR_LET_GO_WAIT=0 bash -c "$(declare -f ouro); work='$work' script='$script' NOW=$NOW; ouro a-1 claim '$ISSUE' --handing-out --take-over 'it stopped' --from b -- '$work/start' 'gh ouro-pr claim $ISSUE --as a-1'"
same "lets go as well" "free released-by" "$(standing)"
new_issue; mkdir "$work/tmp"; starter "exit 3"
expect 3 "a failed start" env TMPDIR="$work/tmp" OURO_PR_LET_GO_WAIT=0 bash -c "$(declare -f ouro); work='$work' script='$script' NOW=$NOW; ouro a-1 claim '$ISSUE' --handing-out -- '$work/start' 'gh ouro-pr claim $ISSUE --as a-1'"
same "leaves no files behind" "" "$(ls "$work/tmp")"
new_issue; echo 'method POST repos/ourostack/example/issues/7/comments' >"$work/stub/refuse"
starter "mv '$work/stub/github.git/hooks/update' '$work/stub/update'; printf '#!/bin/sh\nexit 1\n' >'$work/stub/github.git/hooks/update'; chmod +x '$work/stub/github.git/hooks/update'; exit 6"
expect 6 "when nothing can be released" start a-1
has "it says what to run" "shows a worker's claim, run this: gh ouro-pr release $ISSUE --as a-1"
unset OURO_PR_CLAIM_SOON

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
  same "to the second" "claimed a" "$(NOW=$((NOW + 4 * 3600)) standing)"
  same "but no longer" "lapsed a" "$(NOW=$((NOW + 4 * 3600 + 1)) standing)"
  began; says 590 "$(waiting "Waiting for $real" 2027-01-15T05:00Z)"; says 300 "$(waiting "Waiting for $real" 2027-01-15T12:00Z)"
  same "moved with nothing new, it doesn't" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-15T05:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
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
  same "and for two hours after it ends" "claimed a" "$(standing)"
  things "$kind" "$number" 121
  same "but no longer, however late its time" "lapsed a" "$(standing)"
  things "$kind" "$number" 595
  same "one that had ended before counts no longer than that either" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-14T22:05:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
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
expect 0 "an example of a wait in a code fence is written" ouro a claim "$ISSUE" --says $'Write it like this:\n```\nWaiting for #12\n```'
same "and hears nothing of a wait" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
expect 0 "a wait with a time nobody can read is written" ouro a claim "$ISSUE" --says $'Waiting for a date: x\nLook again by: 2027-01-15 at noon'
has "and says that the time can't be read" "it gives no time that can be read"
things issue 12 open
expect 0 "one that names a pull request is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T12:00Z)"
same "and hears nothing of that" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
expect 0 "its time is moved" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z)"
has "and hears what a later time needs" "Checked: <what you looked at, and why it still isn't there>"
expect 0 "with what was checked" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: #12 still runs its tests.")"
same "it hears nothing" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
expect 0 "a date in the past is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for a date: x" 2026-01-15T12:00Z)"
has "and says so" "has passed already"
expect 0 "a time with no wait is written" ouro a claim "$ISSUE" --says "Look again by: 2027-01-15T12:00Z"
has "and says what's missing" "its first line doesn't name one thing that can happen"
expect 0 "a wait for the issue itself is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #7" 2027-01-15T12:00Z)"
has "and says it's the issue itself" "not at all if that is #7 itself"
things issue 12 5
expect 0 "a wait for something that has ended" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: again.")"
has "is told so" "what it names has ended"
rm "$work/stub/thing-issue-12"
expect 0 "one for something that can't be read" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z "Checked: once more.")"
has "is told that too" "what that wait names can't be read"
new_issue; in_ref "$(claimed a)" 110; first=$(tip); things issue 12 open; says 100 "$(waiting "Waiting for #12" 2027-01-15T07:30Z)"
expect 0 "a time that has passed is moved" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T18:00Z)"
has "and hears that it takes a new line, not that #12 has ended" "the later time doesn't count yet"
began; says 590 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"; says 580 "$(waiting "Waiting for a date: x" 2027-01-15T00:00Z)"; says 570 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"
same "a time made earlier isn't made later again with nothing new" "lapsed a" "$(standing)"
began; things issue 12 open; says 590 "$(waiting "Waiting for #7" 2027-01-15T00:00Z)"; says 580 "$(waiting "Waiting for #12" 2027-01-15T12:00Z)"
same "a wait that never counted holds nothing against a real one" "claimed a" "$(standing)"
for line in "Waiting on a release: the next one" "Waiting on #12" "Waiting for #12 to merge, because this needs its change" "Waiting for a person: a reader, because nobody else has read it"; do
  began; things issue 12 open; says 590 "$(waiting "$line" 2027-01-15T12:00Z)"
  same "\"$line\" counts too" "claimed a" "$(standing)"
done
began; says 590 "$(waiting "Waiting on the author." 2027-01-15T12:00Z)"
same "but not for one's own worker" "lapsed a" "$(standing)"
began; says 590 "$(waiting "Waiting for a date: x" 2027-01-15T07:59Z)"; says 300 "$(waiting "Waiting for a date: x" 2027-01-15T07:59Z "Checked: nothing yet.")"
same "what was checked doesn't help without a later time" "lapsed a" "$(standing)"
began; in_ref "$(claimed a)" 60; first=$(tip); says 50 "$(waiting "Waiting for a date: x" 2027-01-15T07:59Z)"
same "work keeps its own two hours when a wait ends before them" "claimed a since 2027-01-15T07:00:00Z last-activity 2027-01-15T07:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
# Only what the holder said since it took the issue counts, as in the PR clock.
began; says 590 "$(waiting "Waiting for a date: x" 2027-01-14T23:00Z)"; in_ref "$(claimed b)" 300; in_ref "Released by b."$'\n\n'"<!-- ouro-claim-release: b -->" 290
in_ref "$(claimed a)" 280; first=$(tip); says 270 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"
same "a wait from before the issue was lost holds nothing against the next one" "claimed a" "$(standing)"
began; says 590 "$(waiting "Waiting for #99" 2027-01-15T12:00Z)"; in_ref "$(claimed b)" 300
same "nor does one that can't be read, when another has the issue" "lapsed b" "$(standing)"
began; things run 77 open; says 590 "$(waiting "Waiting for https://github.com/ourostack/example/Actions/Runs/77" 2027-01-15T12:00Z)"
same "capitals in a run's link make no issue of it" "claimed a" "$(standing)"
# One written before the rule keeps the time it had, and only that.
strict=$(sed -n 's/^waits_strict_from=\([0-9]*\).*/\1/p' "$script")
minute() { jq -nr "$1 | todateiso8601 | .[:16] + \"Z\""; }
NOW=$((strict + 4 * 3600))
began; says 590 "$(waiting "Waiting for the author." "$(minute $((strict + 6 * 3600)))")"
same "an older wait keeps its time" "claimed a" "$(standing)"
same "and the two hours it had after it" "claimed a" "$(NOW=$((strict + 8 * 3600)) standing)"
same "but no more" "lapsed a" "$(NOW=$((strict + 8 * 3600 + 1)) standing)"
says 60 "$(waiting "Waiting for the author." "$(minute $((strict + 30 * 3600)))")"
same "moving it needs the new words" "lapsed a" "$(NOW=$((strict + 8 * 3600 + 1)) standing)"
NOW=1800000000

# A push to a claimed pull request's own branch keeps the claim live, as one to a pull request that names it does.
own_push() { # own_push <minutes since the push> <number of the open pull request> [its body]: b claimed 7 three hours ago (as b_login, or alice)
  new_issue; in_ref "$(claimed b)" 180 "${b_login:-alice}"
  jq -n --arg n "$2" --arg body "${3:-Fixes #5}" '[{html_url: "https://github.com/ourostack/example/pull/\($n)", body: $body, head: {ref: "fix", repo: {full_name: "ourostack/example"}}}]' >"$work/stub/open-pulls"
  pushed_at "$1"
}
own_push 10 7
same "a push to the claimed pull request itself keeps the claim" "claimed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T07:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
expect 1 "and another session is refused it" ouro a claim "$ISSUE"
own_push 170 7
same "an old push doesn't" "lapsed b" "$(standing)"
expect 0 "so another session gets it" ouro a claim "$ISSUE"
# A push that lands after that read and before the claim goes up keeps it b's. It shows only in the branch's activity, whatever the branch
# points at then, and once a claim was in git nobody could tell it came first (#1428). The second list of comments is the look just before the push.
own_push 170 7; jq -n --arg at "$(jq -nr "$NOW - 3600 | todateiso8601")" '[{activity_type: "force_push", timestamp: $at}]' >"$work/stub/later-activity"
echo 'echo $(($(cat "$STUB_DIR/lists" 2>/dev/null || echo 0) + 1)) >"$STUB_DIR/lists"; [ "$(cat "$STUB_DIR/lists")" != 2 ] || mv "$STUB_DIR/later-activity" "$STUB_DIR/activity"' >"$work/stub/on-list"
expect 1 "nor when b pushes while it claims" ouro a claim "$ISSUE"
same "which keeps nothing in git" 1 "$(commits)"
has "and says why" "b's claim on #7 is live again: GitHub now shows a push this run hadn't seen, so nothing was claimed."
same "so b's push stays its last sign of life" "claimed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T07:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
# The merge keeper updates open pull requests by itself, so its push is no sign of life. Whoever pushed before or after it still counts (#1456).
pushes() { # pushes <who> <minutes ago> ...: the branch's pushes, newest first
  while [ $# -gt 0 ]; do jq -nc --arg who "$1" --argjson at $((NOW - $2 * 60)) '{activity_type: "push", timestamp: ($at | todateiso8601), actor: {login: $who}}'; shift 2; done | jq -s . >"$work/stub/activity"
}
keeper="ouro-merge-keeper[bot]"
own_push 10 7; pushes "$keeper" 10 alice 170
same "a push by the merge keeper keeps nobody's claim" "lapsed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T05:10:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
pushes "$keeper" 10 alice 20 alice 95
same "one by anybody else still does, before the keeper's" "claimed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T07:40:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
pushes "$keeper" 10
same "nor does one that is all there is" "lapsed b" "$(standing)"
pushes alice 10 "$keeper" 20 alice 95
same "or after it" "claimed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T07:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
# shellcheck disable=SC2046 # a word each
pushes $(for i in $(seq 100); do echo "$keeper $i"; done)
expect 1 "when the keeper made every push that was read, status doesn't say the claim lapsed" ouro "" status "$ISSUE"
same "but that it's unknown" 1 "$(grep -c 'has lapsed is unknown' "$work/out")"
pushes "$keeper" 10 alice 170
expect 0 "and a claim with only the keeper's push since goes to another session" ouro a claim "$ISSUE"
# Once a claim has run out it stays run out until somebody claims again. A box that took a pull request whose issue's claim had run out a day before pushed
# to it, and its own push then made that claim look alive, so it stopped.
own_push 170 7; pushes alice 1
same "a push after a claim ran out doesn't bring it back" "lapsed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T05:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
expect 0 "so another session gets it" ouro a claim "$ISSUE"
new_issue; in_ref "$(claimed b)" 1620; echo '[{"body": "Fixes #7", "html_url": "https://github.com/ourostack/example/pull/8", "head": {"ref": "fix", "repo": {"full_name": "ourostack/example"}}}]' >"$work/stub/open-pulls"
pushes box 1 box 30 alice 1560 alice 1610
same "nor do several, a day later" "lapsed b last-activity 2027-01-14T06:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
in_ref "$(claimed b)" 40
same "a claim does, and then pushes count again" "claimed b last-activity 2027-01-15T07:59:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
own_push 170 7; pushes alice 1 alice 60
same "a push to the second while it stands counts, and so does what follows" "claimed b" "$(standing)"
pushes alice 1 alice 61 # 119 minutes after the claim, then an hour
same "as does one a minute before" "claimed b" "$(standing)"
pushes alice 1 alice 59
same "but not one a minute late" "lapsed b" "$(standing)"
# shellcheck disable=SC2046 # a word each
pushes $(for i in $(seq 1 100); do echo "alice $(((i + 1) / 2))"; done)
expect 1 "when older pushes that weren't listed may have kept it, status doesn't say it lapsed" ouro "" status "$ISSUE"
# shellcheck disable=SC2046 # a word each
new_issue; in_ref "$(claimed b)" 1620; echo '[{"body": "Fixes #7", "html_url": "https://github.com/ourostack/example/pull/8", "head": {"ref": "fix", "repo": {"full_name": "ourostack/example"}}}]' >"$work/stub/open-pulls"; pushes $(for i in $(seq 1 100); do echo "alice $((300 + i))"; done)
same "but it has when the newest is too old anyway" "lapsed b" "$(standing)"
# A pull request that has closed since may have kept the claim until another one's push, which would otherwise come too late.
two_pulls() { # two_pulls <what the closed one says>: b claimed 7 three hours ago, a closed pull request was pushed to 90 minutes later, and an open one 15 minutes ago
  own_push 10 8 "Part of #7"; jq -n --arg at "$(jq -nr "$NOW - 3000 | todateiso8601")" --arg body "$1" '[{html_url: "https://github.com/ourostack/example/pull/9", body: $body, closed_at: $at, updated_at: $at, head: {ref: "gone", repo: {full_name: "ourostack/example"}}}]' >"$work/stub/closed-pulls"
  jq -n --argjson now "$NOW" '{fix: [{activity_type: "push", timestamp: ($now - 900 | todateiso8601)}], gone: [{activity_type: "push", timestamp: ($now - 5400 | todateiso8601)}]}' >"$work/stub/activity-by-ref"
}
two_pulls "Part of #7"
same "a push to a pull request that has closed since still counts, and so does what follows" "claimed b last-activity 2027-01-15T07:45:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
two_pulls "Part of #7"; jq -n --argjson now "$NOW" '{gone: [{activity_type: "push", timestamp: ($now - 5400 | todateiso8601)}]}' >"$work/stub/activity-by-ref"
same "by itself too" "claimed b last-activity 2027-01-15T06:30:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
jq -n --argjson now "$NOW" '{gone: [{activity_type: "push", timestamp: ($now - 600 | todateiso8601)}]}' >"$work/stub/activity-by-ref"
same "but not what came to its branch after it closed" "lapsed b" "$(standing)"
two_pulls "Part of #8"
same "but not one for something else" "lapsed b" "$(standing)"
expect 0 "a holder whose pushes keep the claim adds notes" ouro b claim "$ISSUE" --says "Branch: x"
two_pulls "Part of #7"; expect 0 "the same while it stands" ouro b claim "$ISSUE" --says "Branch: x"
has "and isn't told that it has run out" "It lapses when it would have"
rm "$work/stub/closed-pulls" "$work/stub/activity-by-ref"
# A wait written after the claim ran out counts once the same worker claims again: they said it, and then they claimed.
new_issue; in_ref "$(claimed a)" 600; first=$(tip); in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\nWaiting for a date: x\nLook again by: 2027-01-15T12:00Z' 300; in_ref "$(claimed a)" 240
same "a late wait counts once its worker claims again" "claimed a" "$(standing)"
# A wait written on a claim after it ran out doesn't bring it back either, in git or in a comment (ourostack/ouroboros#5867).
edited() { # edited <minutes ago> <text>: the last comment gets new words then, as GitHub keeps them
  jq --arg body "$2" --argjson at $((NOW - $1 * 60)) '.[-1] |= (($at | todateiso8601) as $t | .edits = ((.edits // [{diff: .body, editedAt: .created_at}]) + [{diff: $body, editedAt: $t}]) | .body = $body | .updated_at = $t)' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
}
for kept in git comment; do
  first_claim() { new_issue; if [ "$kept" = git ]; then in_ref "$(claimed a)" 600; first=$(tip); else in_comment "$(claimed a)" 600; fi; }
  words() { if [ "$kept" = git ]; then says "$1" "$2"; else edited "$1" "$2"$'\n\n'"$(claimed a)"; fi; }
  first_claim; words 590 "$(waiting "Waiting for a date: x" 2027-01-14T23:00Z)"; words 180 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z "Checked: not yet.")"
  same "a wait moved after the claim ran out doesn't bring it back, in a $kept" "lapsed a since 2027-01-14T22:00:00Z last-activity 2027-01-14T22:00:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
  first_claim; words 180 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"
  same "nor does a first one" "lapsed a" "$(standing)"
  first_claim; words 590 "$(waiting "Waiting for a date: x" 2027-01-15T05:30Z)"; words 180 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z "Checked: not yet.")"
  same "one moved while it still stood keeps it" "claimed a" "$(standing)"
  first_claim; words 590 "$(waiting "Waiting for a date: x" 2027-01-15T05:30Z)"; words 180 "On it again."
  echo '[{"body": "Fixes #7", "html_url": "https://github.com/ourostack/example/pull/8", "head": {"ref": "fix", "repo": {"full_name": "ourostack/example"}}}]' >"$work/stub/open-pulls"; pushes alice 30 alice 100 alice 190
  same "and so do pushes, when the first came while an earlier wait kept it" "claimed a" "$(standing)"
  pushes alice 30 alice 100 alice 170
  same "but not when it came after that wait was taken out" "lapsed a" "$(standing)"
done
one_pull() { echo '[{"body": "Fixes #7", "html_url": "https://github.com/ourostack/example/pull/8", "head": {"ref": "fix", "repo": {"full_name": "ourostack/example"}}}]' >"$work/stub/open-pulls"; }
for kept in git comment; do
  first_claim; things issue 12 420; words 590 "$(waiting "Waiting for #12" 2027-01-16T00:00Z)"; words 60 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z "Checked: not yet.")"
  same "what a wait named ended long before the next one, so that one brings nothing back, in a $kept" "lapsed a" "$(standing)"
  first_claim; things issue 12 420; words 590 "$(waiting "Waiting for #12" 2027-01-15T07:30Z)"; one_pull; pushes alice 45
  same "nor does a push, once its own time is over too" "lapsed a" "$(standing)"
  things issue 12 open
  same "but it counts when that was still open" "claimed a" "$(standing)"
  first_claim; words 590 "$(waiting "Waiting for a date: x" 2027-01-15T02:00Z)"; words 550 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"
  same "a time moved with nothing new within two hours doesn't count either, in a $kept" "lapsed a" "$(standing)"
done
# A claim in a comment and its renewal in git: their texts count in the order they were written.
new_issue; in_comment "$(claimed a)" 480; edited 475 "$(waiting "Waiting for a date: x" 2027-01-15T05:00Z)"$'\n\n'"$(claimed a)"; edited 228 "$(claimed a)"
in_ref "$(claimed a)" 240; first=$(tip); says 230 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z "Checked: not yet.")"
same "a renewal's later wait isn't undone by an earlier text of the comment" "claimed a" "$(standing)"
# A full page of the keeper's pushes hides older ones only while those could matter.
own_push 170 7
# shellcheck disable=SC2046 # a word each
pushes $(for i in $(seq 100); do echo "$keeper $((130 + i))"; done)
same "a page whose oldest push is over two hours old leaves nothing open" "lapsed b" "$(standing)"
rm "$work/stub/activity"; new_issue; in_comment "$(claimed a)" 600; edited 180 "On it."$'\n\n'"$(claimed a)"
jq 'map(del(.edits))' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
same "texts that are missing matter no longer than the last edit" "lapsed a" "$(standing)"
new_issue; in_comment "$(claimed a)" 600; edited 180 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z)"$'\n\n'"$(claimed a)"
jq 'map(del(.edits))' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
expect 1 "when GitHub doesn't give the earlier texts, status doesn't say it lapsed" ouro "" status "$ISSUE"
# Each moved time is judged by what counted when it was written. A later "Checked:" line that made an earlier one count after all would lift the claim up by itself.
new_issue; in_comment "$(claimed a)" 420; edited 360 "$(waiting "Waiting for a date: x" 2027-01-15T04:00Z)"$'\n\n'"$(claimed a)"; edited 306 "$(waiting "Waiting for a date: x" 2027-01-15T07:54Z)"$'\n\n'"$(claimed a)"
in_comment "$(claimed a)" 300; edited 60 "$(waiting "Waiting for a date: x" 2027-01-15T11:00Z "Checked: not yet.")"$'\n\n'"$(claimed a)"
same "a later Checked line doesn't make an earlier time count" "lapsed a" "$(standing)"
# Before the rule, a wait counted even when the claim had run out by then, until two hours after its time.
for hour in 07 05; do
  new_issue; in_comment "$(claimed a)" 21600; edited 20160 "$(waiting "Waiting for the owner." "2027-01-15T$hour:00Z")"$'\n\n'"$(claimed a)"
  same "a wait from before the rule, written after the claim ran out, until $hour:00" "$([ $hour = 07 ] && echo claimed || echo lapsed) a" "$(standing)"
done
# A run-out claim whose line names its issue's number too is taken, however often that number is looked up. So is one that was handed on.
named_pull "PR: #12 for #7" open; rm "$work/stub/activity-by-ref"
expect 0 "a run-out claim that names its issue beside its pull request is taken" ouro a claim "$ISSUE"; rm "$work/stub/named-pull"
new_issue; in_ref "$(claimed b)" 10; ouro b release "$ISSUE" --to a "it's yours" >/dev/null 2>&1
same "a claim that was handed on is its new holder's" "claimed a" "$(standing)"
same "and runs out like any other" "lapsed a" "$(later)"
NOW=$((NOW + 10800)) expect 0 "so somebody else gets it" ouro c claim "$ISSUE"
# A hand-out nobody has started on is free after half an hour, so a time moved with nothing new beside it must not hold it meanwhile.
for checked in "" "Checked: not yet."; do
  new_issue; in_comment "$(hand_out a)" 60; edited 50 "$(waiting "Waiting for a date: x" 2027-01-15T07:30Z)"$'\n\n'"$(hand_out a)"; edited 35 "$(waiting "Waiting for a date: x" 2027-01-15T12:00Z "$checked")"$'\n\n'"$(hand_out a)"
  expect "$([ -z "$checked" ] && echo 0 || echo 1)" "a hand-out in a comment whose time was moved (${checked:-nothing new})" ouro b claim "$ISSUE"
done
# A newer, shorter wait doesn't cut short one from before the rule.
new_issue; in_comment "$(waiting "Waiting for the owner." 2027-01-15T07:00Z)"$'\n\n'"$(claimed a)" 21600; in_comment "$(waiting "Waiting for a date: x" 2027-01-15T04:00Z)"$'\n\n'"$(claimed a)" 7200
same "an old wait keeps its time beside a shorter new one" "claimed a" "$(standing)"
ouro a release "$ISSUE" "done here" >/dev/null 2>&1
same "until it's released" "free" "$(standing | cut -d' ' -f1)"
# A wait from before the rule that `--says` takes out of a comment has ended: its reason is struck with its time.
new_issue; in_comment "$(waiting "Waiting for the owner." 2027-01-16T00:00Z)"$'\n\n'"$(claimed a)" 21600; ouro a claim "$ISSUE" --renew >/dev/null 2>&1
same "an old wait in a comment holds while it stands" "claimed a" "$(later)"
expect 0 "its holder says something else" ouro a claim "$ISSUE" --says "Branch: x"
same "and then it holds nothing" "lapsed a" "$(later)"
# A wait that names one thing counts in the other words people use.
for line in "Blocked by #12" "Waiting for PR #12" "Waiting for issue #12" "- Waiting for #12" "Waiting for #12's merge" "Waiting for https://github.com/ourostack/example/pull/12/changes" $'Waiting for #12\u00a0now' $'Blocked: see below.\nWaiting for #12'; do
  new_issue; in_ref "$(claimed a)" 600; first=$(tip); things issue 12 open; says 590 "$(waiting "$line" 2027-01-15T12:00Z)"; same "a wait in other words: $line" "claimed a" "$(standing)"
done
# What it waits for can end early, and its worker then has two hours.
for ago in 119 121; do
  new_issue; in_ref "$(claimed a)" 600; first=$(tip); things issue 12 $ago; says 590 "$(waiting "Waiting for #12" 2027-01-15T12:00Z)"
  same "what it waited for ended $ago minutes ago" "$([ $ago = 119 ] && echo claimed || echo lapsed) a" "$(standing)"
done
# A later wait needs a new "Checked:" line, also when it is for something else, and the command that writes it says so at once.
new_issue; in_ref "$(claimed a)" 600; first=$(tip); things issue 12 open issue 13 open; says 590 "$(waiting "Waiting for #12" 2027-01-15T01:00Z)"; says 480 "$(waiting "Waiting for #13" 2027-01-15T12:00Z)"
same "a later wait for something else doesn't count by itself" "lapsed a" "$(standing)"
says 400 "$(waiting "Waiting for #13" 2027-01-15T12:00Z "Checked: #12 is in, and #13 is open.")"
same "but what was written once it had run out brings nothing back" "lapsed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 600; first=$(tip); things issue 12 open issue 13 open; says 590 "$(waiting "Waiting for #12" 2027-01-15T01:00Z)"; says 480 "$(waiting "Waiting for #13" 2027-01-15T12:00Z "Checked: #12 is in, and #13 is open.")"
same "with what was checked it does" "claimed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; things issue 12 open issue 13 open; expect 0 "a claim says what it waits for" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #12" 2027-01-15T12:00Z)"
expect 0 "a later wait for something else is written" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #13" 2027-01-15T18:00Z)"
has "and its writer hears at once that it doesn't count" "the later time doesn't count yet, also when it waits for something else"
has "and which line to add" "Checked: <what you looked at, and why it still isn't there>"
expect 0 "with that line" ouro a claim "$ISSUE" --says "$(waiting "Waiting for #13" 2027-01-15T18:00Z "Checked: #12 is in, and #13 is open.")"
same "its writer hears nothing" 0 "$(grep -c "doesn't keep\|doesn't count" "$work/out")"
# A wait from before the rule that is changed after it keeps its old time and the two hours.
for hour in 07 05; do for text in "$(waiting "Waiting for the owner." 2027-01-16T00:00Z)" "$(waiting "Waiting for the other owner." "2027-01-15T$hour:00Z")"; do
  new_issue; in_comment "$(waiting "Waiting for the owner." "2027-01-15T$hour:00Z")"$'\n\n'"$(claimed a)" 21600; edited 7200 "$text"$'\n\n'"$(claimed a)"
  same "an old wait until $hour:00, changed since" "$([ $hour = 07 ] && echo claimed || echo lapsed) a" "$(standing)"
done; done
# One moved into git, when what its comment said before can't be read, may be an old one.
new_issue; in_comment "$(waiting "Waiting for the owner." 2027-01-15T07:00Z)"$'\n\n'"$(claimed a)" 21600; edited 7200 "$(claimed a)"
jq 'map(del(.edits))' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
in_ref "$(claimed a)" 7190; first=$(tip); says 7180 "$(waiting "Waiting for the owner." 2027-01-15T07:00Z)"
expect 1 "an old wait that moved, with its first text unread, is never called over" ouro "" status "$ISSUE"
# A time can be written with a space, as agents also do.
for time in "2027-01-15 12:00Z" "2027-01-15 12:00 UTC"; do
  new_issue; in_ref "$(claimed a)" 600; first=$(tip); says 590 "$(waiting "Waiting for a date: x" "$time")"
  same "a wait until $time keeps its claim" "claimed a" "$(standing)"
done
# A branch linked in the claim or in a comment still counts once the link is replaced or edited away.
at_old() { jq -n --argjson now "$NOW" '{old: [{activity_type: "push", timestamp: ($now - 5400 | todateiso8601)}]}' >"$work/stub/activity-by-ref"; echo '[]' >"$work/stub/open-pulls"; }
tree=https://github.com/ourostack/example/tree
new_issue; at_old; in_ref "$(claimed b)"$'\n\n'"$tree/old" 180; first=$(tip); in_ref "ouro-claim says $first"$'\n'"$(claimed b)"$'\n\n'"$tree/new" 75
same "a push to a branch the claim named before counts, in git" "claimed b last-activity 2027-01-15T06:30:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
for after in "$tree/new" "Halfway."; do
  new_issue; at_old; in_comment "$tree/old"$'\n\n'"$(claimed b)" 180; edited 75 "$after"$'\n\n'"$(claimed b)"
  same "and in a comment ($after)" "claimed b" "$(standing)"
done
new_issue; at_old; in_ref "$(claimed b)" 180; in_comment "Its branch: $tree/old" 175; edited 75 "Halfway."
same "and when an ordinary comment had the link" "claimed b" "$(standing)"
new_issue; at_old; in_ref "$(claimed b)" 180; in_comment "Its branch: $tree/else" 175; edited 75 "Halfway."
same "but not for another branch" "lapsed b" "$(standing)"
jq 'map(del(.edits))' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
expect 1 "when GitHub doesn't give what it said before, status doesn't say it lapsed" ouro "" status "$ISSUE"
# A pull request the claim named as its work counts, though its own description doesn't name the issue.
named_pull() { # named_pull <line in the claim> <minutes ago it closed, or open> [head repository]: its branch was pushed to 90 minutes ago
  new_issue; at_old; in_ref "$(claimed b)"$'\n\n'"$1" 180
  jq -n --arg closed "$2" --argjson now "$NOW" --arg repo "${3:-ourostack/example}" '{html_url: "https://github.com/ourostack/example/pull/12", head: {ref: "old", repo: {full_name: $repo}}, closed_at: (if $closed == "open" then null else $now - ($closed | tonumber) * 60 | todateiso8601 end)}' >"$work/stub/named-pull"
}
names="Pull request: https://github.com/ourostack/example/pull/12"
named_pull "$names" open; same "a push to a pull request the claim names counts" "claimed b last-activity 2027-01-15T06:30:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
named_pull "PR: #12 for #7" open; same "named by its number too" "claimed b" "$(standing)"
named_pull "$names" 60; same "and one that has closed since" "claimed b" "$(standing)"
named_pull "$names" 100; same "but not what came after it closed" "lapsed b" "$(standing)"
named_pull "$names" open visitor/example; same "nor a fork's" "lapsed b" "$(standing)"
named_pull "See https://github.com/ourostack/example/pull/12" open; same "nor one it only mentions" "lapsed b" "$(standing)"
named_pull "$names" open; rm "$work/stub/named-pull"; same "a number that is no pull request's keeps nothing" "lapsed b" "$(standing)"
echo "Bad Gateway (HTTP 502)" >"$work/stub/named-pull-fails"
expect 1 "when it can't be read, status doesn't say the claim lapsed" ouro "" status "$ISSUE"
rm "$work/stub/named-pull-fails"
named_pull "Halfway." open; in_comment "PR #12 fails too" 150
same "nor does one that only another comment names" "lapsed b" "$(standing)"
rm "$work/stub/named-pull"
# A pull request whose description named the issue and no longer does: only the issue's timeline still has it.
rewritten() { # rewritten <minutes ago its text stopped naming the issue> <what the earlier text said>: its branch was pushed to 90 minutes ago
  new_issue; at_old; in_ref "$(claimed b)" 180
  jq -n --argjson now "$NOW" '[{event: "labeled"}, {event: "cross-referenced", source: {issue: {node_id: "PR_9", pull_request: {}, updated_at: ($now - 600 | todateiso8601), repository: {full_name: "ourostack/example"}}}}]' >"$work/stub/timeline"
  jq -n --argjson now "$NOW" --argjson stopped "$1" --arg was "$2" '{data: {nodes: [{id: "PR_9", number: 9, url: "https://github.com/ourostack/example/pull/9", body: "Something else", closedAt: null, headRefName: "old", headRepository: {nameWithOwner: "ourostack/example"},
    textEdits: {totalCount: 2, nodes: [{editedAt: ($now - $stopped * 60 | todateiso8601), diff: "Something else"}, {editedAt: ($now - 10800 | todateiso8601), diff: $was}]}}]}}' >"$work/stub/pull-texts"
}
rewritten 80 "Part of #7"; same "a push to a pull request that named the issue then counts" "claimed b last-activity 2027-01-15T06:30:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1,2,7-)"
rewritten 100 "Part of #7"; same "but not one after it stopped" "lapsed b" "$(standing)"
rewritten 80 "Part of #8"; same "nor one that never named it" "lapsed b" "$(standing)"
echo '{"data": {"nodes": [null]}}' >"$work/stub/pull-texts"; expect 1 "one GitHub doesn't give may have named it, so status doesn't say the claim lapsed" ouro "" status "$ISSUE"
echo '{"data": null}' >"$work/stub/pull-texts"; expect 1 "an answer with no list in it is no answer" ouro "" status "$ISSUE"
: >"$work/stub/pull-texts"; expect 1 "nor is an empty one" ouro "" status "$ISSUE"
short() { rewritten 80 "Part of #8"; jq "$1" "$work/stub/pull-texts" >"$work/new" && mv "$work/new" "$work/stub/pull-texts"; }
short 'del(.data.nodes[].textEdits)'; expect 1 "nor one without the edits" ouro "" status "$ISSUE"
short '.data.nodes[].textEdits.nodes[1].diff = null'; expect 1 "nor one without the words of an edit" ouro "" status "$ISSUE"
short '.data.nodes[].textEdits.totalCount = 130'; expect 1 "nor one with only some of them" ouro "" status "$ISSUE"
short '.'; same "the whole one is" "lapsed b" "$(standing)"
rm "$work/stub/pull-texts"; expect 1 "when its texts can't be read, status doesn't say the claim lapsed" ouro "" status "$ISSUE"
rm "$work/stub/timeline" "$work/stub/activity-by-ref"
new_issue; in_ref "$(claimed b)" 180; : >"$work/stub/closed-pulls"
expect 1 "an empty answer about the closed pull requests is none" ouro "" status "$ISSUE"; rm "$work/stub/closed-pulls"
named_pull "$names" open; : >"$work/stub/named-pull"
expect 1 "nor is one about a pull request the claim names" ouro "" status "$ISSUE"; rm "$work/stub/named-pull" "$work/stub/activity-by-ref"
# An edited comment is asked about once a run, however often that run looks: a gh that refuses repeated reads would refuse the third.
new_issue; in_ref "$(claimed b)" 180; in_comment "Hm." 170; edited 30 "Hm, yes."
expect 0 "a lapsed claim beside an edited comment is taken" ouro a claim "$ISSUE"
same "with its texts asked for once" 1 "$(grep -c linkEdits "$work/stub/log")"
# GitHub can show such a push only after that last look, as it takes the claim. One more look after finds it, and the claim is taken back,
# in git as in a comment, whether the push was to the pull request or to a branch linked on the issue (#1458).
linked_branch() { # b claimed 7 three hours ago and linked a branch, last pushed to 170 minutes ago (as b_login, or alice)
  new_issue; in_ref "$(claimed b)" 180 "${b_login:-alice}"; in_comment "Its branch: https://github.com/ourostack/example/tree/lane" 179; echo '[]' >"$work/stub/open-pulls"
  jq -nr --argjson at $((NOW - 170 * 60)) '"\($at)|\($at | todateiso8601)"' >"$work/stub/pushed-at"
}
shows_as_taken() { # shows_as_taken <git or comment>: a force-push to every branch, an hour ago, that GitHub shows just before it takes the next claim kept there
  jq -n --arg at "$(jq -nr "$NOW - 3600 | todateiso8601")" '[{activity_type: "force_push", timestamp: $at}]' >"$work/stub/later-activity"
  echo "mv '$work/stub/later-activity' '$work/stub/activity'" >"$work/stub/$([ "$1" = git ] && echo meanwhile || echo on-post)"
}
for where in pull branch; do
  for kept in git comment; do
    run=ouro; [ "$kept" = git ] || run=nogit
    if [ "$where" = pull ]; then own_push 170 7; else linked_branch; fi
    before=$(comments)
    expect 0 "a lapsed claim with no push on its $where is still taken, in a $kept" "$run" a claim "$ISSUE"
    same "and stays taken" "claimed a" "$(standing)"
    if [ "$where" = pull ]; then own_push 170 7; else linked_branch; fi
    shows_as_taken "$kept"
    expect 1 "but not when its $where gets a push GitHub shows just before it keeps the claim in a $kept" "$run" a claim "$ISSUE"
    has "and says why" "b's claim on #7 is live again: GitHub now shows a push this run hadn't seen, so your claim was taken back, and b still has it."
    same "b keeps it" "claimed b" "$(standing)"
    same "with a's claim taken back" "$([ "$kept" = git ] && echo 3 || echo 1) $before" "$(commits) $(comments)"
  done
done
# A claim taken back takes its account off the issue only when GitHub assigned it for this run. When GitHub refused, this run added nothing,
# and an assignment somebody else made meanwhile, such as a maintainer's of the same account, stays (#1506). A takeover taken back has
# asked for no assignment at all (#1538).
assign_refused='method POST repos/ourostack/example/issues/7/assignees'
for where in pull branch; do
  for kept in git comment; do
    for why in push unread; do
      run=ouro; [ "$kept" = git ] || run=nogit
      if [ "$where" = pull ]; then own_push 170 7; else linked_branch; fi
      echo "$assign_refused" >"$work/stub/refuse"
      hook="$work/stub/$([ "$kept" = git ] && echo meanwhile || echo on-post)"
      if [ "$why" = push ]; then shows_as_taken "$kept"; else echo "echo '/activity|$assign_refused' >'$work/stub/refuse'" >"$hook"; fi
      echo "echo alice >'$work/stub/assignees'" >>"$hook"
      expect 1 "a claim in a $kept over one whose $where $([ "$why" = push ] && echo "gets a push" || echo "can't be read") as it's kept, and which GitHub didn't assign, is taken back" "$run" a claim "$ISSUE"
      has "and says so" "your claim was taken back, and b still has it."
      same "and leaves the assignment somebody else made meanwhile" "0 0" "$(grep -c "$assign_refused" "$work/stub/log") $(unassigned)"
    done
  done
done
# A takeover assigns only once it has stood its last look at b's pushes. A maintainer can assign the same account after the run's last read and
# just before GitHub applies the run's own assignment, whose answer then lists it as if the run had made it. So a takeover taken back must have
# assigned nothing, and takes nobody off, whoever made b's claim (#1538).
maintainer_assigns() { echo "echo alice >'$work/stub/assignees'" >"$work/stub/on-assign"; }
for where in pull branch; do
  for kept in git comment; do
    for why in push unread; do
      for b_login in alice bob; do
        run=ouro; [ "$kept" = git ] || run=nogit
        if [ "$where" = pull ]; then own_push 170 7; else linked_branch; fi
        if [ "$why" = push ]; then shows_as_taken "$kept"; else echo "echo /activity >'$work/stub/refuse'" >"$work/stub/$([ "$kept" = git ] && echo meanwhile || echo on-post)"; fi
        maintainer_assigns
        expect 1 "a takeover in a $kept of $b_login's claim, whose $where $([ "$why" = push ] && echo "gets a push" || echo "can't be read") as it's kept, is taken back" "$run" a claim "$ISSUE"
        has "and says so" "your claim was taken back, and b still has it."
        same "having neither assigned nor taken anybody off, so a maintainer's assignment stays" "0 0" "$(assigned_to) $(unassigned)"
      done
    done
  done
done
unset b_login
# b, on the same account, claims again just as the run's assignment is applied, and assigns that account. The run can't tell that assignment from
# its own, so it takes nobody off either.
reclaims_b() { # reclaims_b <git or comment>: b claims 7 again inside the run's assignment
  if [ "$1" = git ]; then
    printf '%s\n' "export GIT_AUTHOR_NAME=alice GIT_AUTHOR_EMAIL=x@y GIT_COMMITTER_NAME=alice GIT_COMMITTER_EMAIL=x@y GIT_AUTHOR_DATE=\"@\$OURO_PR_NOW +0000\" GIT_COMMITTER_DATE=\"@\$OURO_PR_NOW +0000\"" \
      "git --git-dir='$work/stub/github.git' update-ref refs/ouro-claims/7 \"\$(printf '%s\n' '$(claimed b)' | git --git-dir='$work/stub/github.git' commit-tree \"\$(git --git-dir='$work/stub/github.git' mktree </dev/null)\" -p refs/ouro-claims/7)\"" >"$work/stub/on-assign"
  else
    echo "jq --arg body '$(claimed b)' --arg at \"\$(jq -nr '\$ENV.OURO_PR_NOW | tonumber | todateiso8601')\" '. + [{body: \$body, created_at: \$at, updated_at: \$at, html_url: \"https://example.test/7#issuecomment-\\(length + 9)\", author_association: \"MEMBER\", user: {login: \"alice\"}}]' '$work/stub/comments' >'$work/stub/comments-b' && mv '$work/stub/comments-b' '$work/stub/comments'" >"$work/stub/on-assign"
  fi
  echo "echo alice >'$work/stub/assignees'" >>"$work/stub/on-assign"
}
for kept in git comment; do
  run=ouro; [ "$kept" = git ] || run=nogit
  own_push 170 7; echo "echo /activity >'$work/stub/refuse'" >"$work/stub/$([ "$kept" = git ] && echo meanwhile || echo on-post)"
  reclaims_b "$kept"
  expect 1 "a takeover in a $kept, taken back as b claims again on the same account," "$run" a claim "$ISSUE"
  same "neither assigns nor takes that account off" "0 0" "$(assigned_to) $(unassigned)"
done
# A takeover that stands is assigned, once, after that last look.
for kept in git comment; do
  run=ouro; [ "$kept" = git ] || run=nogit
  for where in pull branch; do
    if [ "$where" = pull ]; then own_push 170 7; else linked_branch; fi
    expect 0 "a takeover in a $kept of a claim whose $where has no push since" "$run" a claim "$ISSUE"
    same "is assigned once, and nobody is taken off" "1 0" "$(assigned_to) $(unassigned)"
    same "after its last look at b's pushes" assignees "$(grep -oE '/activity|method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log" | tail -n 1 | sed 's/.*\///')"
    has "and says so" "assigned #7 to alice."
  done
  own_push 170 7; echo 'method POST repos/ourostack/example/issues/7/assignees' >"$work/stub/refuse"
  expect 1 "a takeover in a $kept that stands, where GitHub refuses the assignment," "$run" a claim "$ISSUE"
  same "stays claimed" "claimed a" "$(rm "$work/stub/refuse"; standing)"
  has "and says it isn't assigned" "#7 is claimed, but GitHub didn't assign it to alice. Run the same command again to finish."
done
# A fresh claim assigns at once, so an issue whose claim is cut off never looks free (ourostack/desk#3843). When it gives way after that, the
# maintainer may have assigned the same account just before GitHub applied this run's assignment, and GitHub's answer is the same either way.
# So it takes nobody off, and says why (#1547).
as_comment_then() { # as_comment_then: what elsewhere set up happens just before GitHub takes a claim kept in a comment
  sed "s|^git update-ref|git --git-dir='$work/stub/github.git' update-ref|" "$work/stub/meanwhile" >"$work/stub/on-post"; rm "$work/stub/meanwhile"
}
for mine in git comment; do
  for theirs in git comment; do
    # A claim in git that another one in git beat is refused before it assigns anybody.
    [ "$mine|$theirs" != "git|git" ] || continue
    run=ouro; [ "$mine" = git ] || run=nogit
    new_issue
    # Of two comments the first stands, and GitHub may date one it lists first a moment after a claim in git.
    if [ "$theirs" = git ]; then elsewhere in_ref "$(claimed b)" 0 bob; else elsewhere in_comment "$(claimed b)" "$([ "$mine" = git ] && echo -1 || echo 0)" bob; fi
    [ "$mine" = git ] || as_comment_then
    maintainer_assigns
    expect 1 "a claim in a $mine that gives way to another account's in a $theirs" "$run" a claim "$ISSUE"
    same "which has the issue" "claimed b" "$(standing)"
    same "asked for its assignment, and takes nobody off, so a maintainer's assignment stays" "1 0" "$(assigned_to) $(unassigned)"
    has "and says why, and how to take it off" "#7 stays assigned to alice, though your claim was taken back: this run asked GitHub to assign it, and GitHub's answer can't show whether somebody else, such as a maintainer, assigned alice at the same moment. If nobody else did, take it off: gh issue edit $ISSUE --remove-assignee alice"
  done
done
# Three rounds in which both give way, with nobody left holding it.
new_issue; hook <<END
if git --git-dir=github.git log -1 --format=%B refs/ouro-claims/7 2>/dev/null | grep '^Claimed by a' >/dev/null; then
  jq -n --arg n "\$(git --git-dir=github.git rev-list --count refs/ouro-claims/7)" '[{body: "Claimed by b: building this now.\n\n<!-- ouro-claim: b -->", created_at: "2027-01-15T08:01:00Z", updated_at: "2027-01-15T08:01:00Z", html_url: "https://example.test/7#issuecomment-\\(\$n)", author_association: "MEMBER", user: {login: "bob"}}]' >comments
else echo '[]' >comments; fi
END
maintainer_assigns
expect 1 "a claim that keeps giving way until nobody has it" ouro a claim "$ISSUE"
same "takes nobody off" "free no-release 0" "$(rm "$work/stub/on-list"; standing) $(unassigned)"
has "and says why" "#7 stays assigned to alice, though nobody has it: this run asked GitHub to assign it"
# A renewal's issue was assigned when it was first claimed, so it assigns only once it stands. One undone because the issue was released
# meanwhile assigned nobody, and takes nobody off.
for kept in git comment; do
  run=ouro; [ "$kept" = git ] || run=nogit
  new_issue; in_ref "$(claimed a)" 90; elsewhere in_comment "$(released a "done")" -1
  [ "$kept" = git ] || as_comment_then
  maintainer_assigns
  expect 1 "a renewal in a $kept, as its session releases the issue" "$run" a claim "$ISSUE" --renew
  has "is undone" "#7 was released just before your renewal was posted, so the renewal was deleted. Nobody holds it now."
  same "having neither assigned nor taken anybody off, so a maintainer's assignment stays" "0 0" "$(assigned_to) $(unassigned)"
  new_issue; in_ref "$(claimed a)" 90
  expect 0 "a renewal in a $kept that stands" "$run" a claim "$ISSUE" --renew
  same "is assigned once, and nobody is taken off" "1 0" "$(assigned_to) $(unassigned)"
  same "after it has read its renewal back" "comments comments assignees" "$(grep -oE 'issues/7/comments\?|method POST repos/ourostack/example/issues/7/assignees' "$work/stub/log" | sed 's/.*\///; s/?$//' | tail -n 3 | tr '\n' ' ' | sed 's/ $//')"
done
own_push 10 7; echo /activity >"$work/stub/refuse"
expect 1 "when that push can't be read, status doesn't say the claim lapsed" ouro "" status "$ISSUE"
same "but that it's unknown" 1 "$(grep -c 'has lapsed is unknown' "$work/out")"
expect 1 "and another session is refused it then too" ouro a claim "$ISSUE"
same "because b may still be on it" 1 "$(grep -c 'b claimed #7 .* may still be on it' "$work/out")"
own_push 10 7; jq '.[0].body = null' "$work/stub/open-pulls" >"$work/new" && mv "$work/new" "$work/stub/open-pulls"
same "a pull request without a description is no different" "claimed b" "$(standing)"
own_push 10 7; echo '[]' >"$work/stub/open-pulls"
same "a pull request that isn't open keeps nothing" "lapsed b" "$(standing)"
echo closed >"$work/stub/state"
expect 2 "and can't be claimed" ouro a claim "$ISSUE"
own_push 10 77
same "a push to a pull request whose number only ends in the same digit doesn't count" "lapsed b" "$(standing)"
same "and isn't read" 0 "$(grep -c /activity "$work/stub/log")"
own_push 10 7; in_comment "Ready for review: https://github.com/ourostack/example/commit/0123456789abcdef0123456789abcdef01234567" 170
expect 0 "a claimed pull request with saved work" ouro b claim "$ISSUE"
same "isn't called another pull request for itself" 0 "$(grep -c 'example/pull/7' "$work/out")"

# status on the pull request itself agrees too: 7 is the open pull request.
open_pull() { # what the stub says of it: it's set to merge
  : >"$work/stub/is-pull"; echo '{"url": "https://github.com/ourostack/example/pull/7", "comments": []}' >"$work/stub/pr"
  echo '{"data": {"repository": {"pullRequest": {"state": "OPEN", "isInMergeQueue": false, "mergeQueueEntry": null, "autoMergeRequest": {"enabledAt": "2027-01-15T07:00:00Z"}}}}}' >"$work/stub/merge-status"
}
own_push 10 7; open_pull; pull_status
has "a push to the pull request itself is live to its status" "#7 is claimed by b since"
expect 0 "which succeeds" ouro "" status "$ISSUE"
expect 1 "and to claim" ouro a claim "$ISSUE"
own_push 170 7; open_pull; pull_status
has "an old push to it has lapsed to its status" "the claim on #7 by b since 2027-01-15T05:00:00Z lapsed"
own_push 10 7; open_pull; echo /activity >"$work/stub/refuse"
expect 1 "its status fails when that push can't be read" ouro "" status "$ISSUE"
has "without saying that the claim lapsed" "b claimed #7 at 2027-01-15T05:00:00Z"
has "and still says how it merges" "is set to merge once green"
expect 1 "claim refuses it then" ouro a claim "$ISSUE"
new_issue; open_pull; in_ref "$(claimed b)" 5; echo git/ref/ouro-claims >"$work/stub/refuse"
expect 1 "its status fails when its claims can't be read" nogit "" status "$ISSUE"
has "and says so" "could not read #7's claims"
has "and how it merges" "is set to merge once green"
echo closed >"$work/stub/state"
expect 0 "a closed pull request's claims don't matter" nogit "" status "$ISSUE"
same "so nothing is said about them" 0 "$(grep -c "7's claims" "$work/out")"

# status --claim gives a program a pull request's claim in the line an issue gets, after the reader's version.
PULL=https://github.com/ourostack/example/pull/7
claim_answer() { ouro "" status "$@" 2>/dev/null; }
as_issue() { rm -f "$work/stub/is-pull"; ouro "" status "$ISSUE" 2>/dev/null; }
own_push 170 7; open_pull
same "a lapsed claim on a pull request, with its own push as the last sign of life" "ouro-claim-reader 4
lapsed b since 2027-01-15T05:00:00Z comment https://github.com/ourostack/example/commit/$(tip) last-activity 2027-01-15T05:10:00Z" "$(claim_answer "$ISSUE" --claim)"
same "is the line the same claim gets on an issue" "$(as_issue)" "$(: >"$work/stub/is-pull"; claim_answer "$ISSUE" --claim | sed 1d)"
same "from its pull request link too" "$(claim_answer "$ISSUE" --claim)" "$(claim_answer "$PULL" --claim)"
same "and with --claim first" "$(claim_answer "$ISSUE" --claim)" "$(claim_answer --claim "$PULL")"
own_push 10 7; open_pull
same "a live one" "ouro-claim-reader 4
claimed b since 2027-01-15T05:00:00Z comment https://github.com/ourostack/example/commit/$(tip) last-activity 2027-01-15T07:50:00Z" "$(claim_answer "$PULL" --claim)"
expect 0 "without --claim, status on it still says how it merges" ouro "" status "$PULL"
same "and no line for programs" "0 1" "$(grep -c 'ouro-claim-reader\|last-activity' "$work/out") $(grep -c 'is set to merge once green' "$work/out")"
own_push 10 7; open_pull; echo /activity >"$work/stub/refuse"
expect 1 "when its push can't be read, it fails" ouro "" status "$PULL" --claim
same "and prints nothing for programs" "" "$(claim_answer "$PULL" --claim)"
new_issue; open_pull; in_ref "$(claimed b)" 5; echo git/ref/ouro-claims >"$work/stub/refuse"
expect 1 "when its claims can't be read, it fails" nogit "" status "$PULL" --claim
echo closed >"$work/stub/state"
same "a closed one is closed" "ouro-claim-reader 4
closed ourostack/example#7" "$(claim_answer "$PULL" --claim)"
new_issue; open_pull
same "one nobody claimed is free" "ouro-claim-reader 4
free no-release" "$(claim_answer "$PULL" --claim)"
new_issue; expect 2 "--claim needs an issue or pull request" ouro "" status main --claim

# GitHub takes a push whose answer never comes, and then git can't be read either. GitHub's list of commits has it, so it's done and nothing more is written.
landed() { # landed <name> <exit> <who has it then> <commits then> <comments it tries> <session> <args...>
  local name=$1 want=$2 holder=$3 count=$4 tries=$5; shift 5
  printf '#!/bin/sh\n[ "$(git rev-list --count refs/ouro-claims/7)" != %s ] || { rm -f "%s"; sleep 12; }\n' "$count" "$work/stub/ourostack/example.git" >"$work/stub/github.git/hooks/post-receive"
  chmod +x "$work/stub/github.git/hooks/post-receive"; echo "$no_comments" >"$work/stub/refuse"
  OURO_PR_CLAIMS_WAIT=${TAKES:-5} expect "$want" "$name that git took is done, though its answer got lost and git can't be read" ouro "$@"
  same "and nothing more is written ($name)" "$holder $count $tries" "$(standing) $(commits) $(grep -c "$no_comments" "$work/stub/log")"
}
new_issue; landed "a claim" 0 "claimed a" 1 0 a claim "$ISSUE"
new_issue; in_ref "$(claimed a)" 90; landed "a renewal" 0 "claimed a" 2 0 a claim "$ISSUE" --renew
new_issue; in_ref "$(claimed a)" 10; landed "a note" 0 "claimed a" 2 0 a claim "$ISSUE" --says "Branch: x"
new_issue; in_ref "$(claimed b)" 60; landed "a takeover" 0 "claimed a" 2 1 a claim "$ISSUE" --take-over "it stopped" --from b
has "but for telling the holder" "GitHub refused the comment that tells b"
new_issue; in_ref "$(claimed a)" 10; landed "a hand-on" 0 "claimed b" 2 0 a release "$ISSUE" --to b "it's theirs"
new_issue; in_ref "$(claimed a)" 10; landed "a release" 0 "free released-by" 2 0 a release "$ISSUE" "nothing was started"
new_issue; elsewhere in_comment "$(claimed b)" -1; landed "taking a claim back" 1 "claimed b" 2 0 a claim "$ISSUE"
has "in words boxes read" "so your claim was taken back"

# Nothing a command started still runs when it returns.
running() { # what is left of what the script started, a moment later
  local pid
  sleep 0.5
  while read -r pid; do if kill -0 "$pid" 2>/dev/null; then echo "sleep $pid"; fi; done <"$work/stub/sleeps"
  ps -Ao pid=,args= | grep -F "127.0.0.1:${port:-none}/" | grep -vF 'grep -F'
}
new_issue; : >"$work/stub/sleeps"
OURO_PR_CLAIMS_WAIT=60 expect 0 "a claim that git takes at once" ouro a claim "$ISSUE"
same "leaves nothing running" "" "$(running)"
# A server that takes each connection and never answers. It ends itself after half an hour.
perl -MIO::Socket::INET -e 'alarm 1800; $s = IO::Socket::INET->new(Listen => 50, LocalAddr => "127.0.0.1") or die; open F, ">", "$ARGV[0].new"; print F $s->sockport; close F; rename "$ARGV[0].new", $ARGV[0];
  while ($c = $s->accept) { push @c, $c; open L, ">>", "$ARGV[0].calls"; print L "x\n"; close L }' "$work/port" &
server=$!; trap 'kill "$server" 2>/dev/null; rm -rf "$work"' EXIT
for ((i = 0; i < 300; i++)); do [ ! -f "$work/port" ] || break; sleep 0.1; done
port=$(cat "$work/port"); mkdir "$work/tmp"; : >"$work/port.calls"
calls() { grep -c x "$work/port.calls"; }
silent() { TMPDIR=$work/tmp claims_git=http://127.0.0.1:$port ouro "$@"; }
new_issue; : >"$work/stub/sleeps"
OURO_PR_CLAIMS_WAIT=2 expect 0 "a claim when git never answers" silent a claim "$ISSUE"
same "leaves nothing running" "" "$(running)"
same "nor any file" "" "$(ls -A "$work/tmp")"
same "and asks git once to read and once to write, at most" "claimed a 1" "$(standing) $(($(calls) <= 2))"
# A signal to all of a command's processes, as Ctrl-C sends it, while git doesn't answer: it writes nothing more, and what it started ends too.
signalled() { # signalled <signal> <exit> <which call of git> <name> <session> <args...>, on the issue as it is
  local signal=$1 want=$2 nth=$3 name=$4 wait=60 before job got i left; shift 4
  [ "$nth" = 1 ] || wait=8
  rm -rf "$work/tmp"; mkdir "$work/tmp"
  : >"$work/port.calls"; : >"$work/stub/sleeps"; before="$(standing) $(comments) $(commits)"
  set -m; OURO_PR_CLAIMS_WAIT=$wait silent "$@" >"$work/out" 2>&1 & job=$!; set +m
  for ((i = 0; i < 1200; i++)); do [ "$(calls)" -lt "$nth" ] || break; sleep 0.1; done
  [ "$(calls)" -ge "$nth" ] || bad "$name: git's call $nth never came, so this says nothing"
  kill "-$signal" -- "-$job"; got=0; wait "$job" 2>/dev/null || got=$?
  same "$name, SIG$signal at git's call $nth: ends there" "$want" "$got"
  for ((i = 0; i < 20; i++)); do left=$(running; ls -A "$work/tmp"); [ -n "$left" ] || break; done
  same "and leaves nothing" "" "$left"
  same "with the claim as it was" "$before" "$(standing) $(comments) $(commits)"
}
for nth in 1 2; do
  new_issue; signalled INT 130 $nth "a first claim" a claim "$ISSUE"
  new_issue; in_ref "$(claimed a)" 90
  signalled INT 130 $nth "a renewal" a claim "$ISSUE" --renew
  signalled INT 130 $nth "a note" a claim "$ISSUE" --says "Started."
  signalled INT 130 $nth "a takeover" b claim "$ISSUE" --take-over "it stopped" --from a
  signalled INT 130 $nth "a hand-on" a release "$ISSUE" --to b "it's theirs"
  signalled INT 130 $nth "a release" a release "$ISSUE" "nothing was started"
  new_issue; in_ref "$(hand_out a)" 5; signalled INT 130 $nth "a worker's first claim" a claim "$ISSUE"
done
new_issue; in_ref "$(claimed a)" 10
signalled TERM 143 1 "a status" "" status "$ISSUE"
signalled HUP 129 2 "a takeover" b claim "$ISSUE" --take-over "it stopped" --from a
kill "$server"; wait "$server" 2>/dev/null

# A read that takes git 6 seconds, as on a busy machine, is waited for.
printf '#!/bin/sh\ncase "$*" in *" fetch "*) sleep 6 ;; esac\nexec "%s" "$@"\n' "$(command -v git)" >"$work/bin/git"; chmod +x "$work/bin/git"
new_issue; in_ref "$(claimed b)" 5; echo git/ref/ouro-claims >"$work/stub/refuse"; : >"$work/stub/sleeps"
expect 0 "a slow read of git gives the answer" ouro "" status "$ISSUE"
has "which is right" "claimed b since"
same "and leaves nothing running" "" "$(running)"
rm "$work/bin/git"

# On a busy Mac a write's steps took 6 to 18 seconds each (fetching, asking GitHub the time, pushing), so more together than one of them may take. Here each takes 4 of the 7
# it may. Fetches are slow in the first case only, because the reads fetch too.
printf '#!/bin/sh\ncase "$*" in *" push "*) sleep 4 ;; *" fetch "*) [ ! -f "$STUB_DIR/slow-fetch" ] || sleep 4 ;; esac\nexec "%s" "$@"\n' "$(command -v git)" >"$work/bin/git"
rm "$work/bin/gh"; printf '#!/bin/sh\n[ "$*" != "api -i rate_limit" ] || sleep 4\nexec "%s" "$@"\n' "$here/stub-gh.sh" >"$work/bin/gh"; chmod +x "$work/bin/git" "$work/bin/gh"
slowly() { # slowly <name> <who has it then> <commits then> <comments then> <session> <args...>
  local name=$1 holder=$2 count=$3 said=$4; shift 4
  echo "$NOW" >"$work/stub/clock"
  OURO_PR_CLAIMS_WAIT=7 expect 0 "$name whose steps are all slow" ouro "$@"
  same "is kept in git ($name)" "$holder $count $said" "$(standing) $(commits) $(comments)"
}
new_issue; : >"$work/stub/slow-fetch"; elsewhere in_ref "$(released c "nothing was started")" 0; slowly "a claim that another push beats once" "claimed a" 2 0 a claim "$ISSUE"
new_issue; in_ref "$(claimed a)" 90; slowly "a renewal" "claimed a" 2 0 a claim "$ISSUE" --renew
new_issue; in_ref "$(claimed b)" 60; slowly "a takeover" "claimed a" 2 1 a claim "$ISSUE" --take-over "it stopped" --from b
has "and its one comment tells the holder" "took #7 over from b"
new_issue; in_ref "$(claimed a)" 10; slowly "a hand-on" "claimed b" 2 0 a release "$ISSUE" --to b "it's theirs"
new_issue; in_ref "$(claimed a)" 10; slowly "a release" "free released-by" 2 0 a release "$ISSUE" "nothing was started"
rm "$work/bin/git" "$work/bin/gh"; ln -s "$here/stub-gh.sh" "$work/bin/gh"

exit $fails

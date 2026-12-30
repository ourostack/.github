#!/usr/bin/env bash
# Tests for ouro-pr.sh. The claim rules, the lapse and the closing-reference parser run as pure functions (OURO_PR_LIB=1 loads
# the script without running it). The claim, lapse, take-over, release, claim-check and probe rules run the script in a clone
# with a bare origin, with stub-gh.sh answering for gh, so nothing reaches GitHub and refusals are checked before any push.
# The one-writer-per-issue tests (#330) run last, with their own fake gh.
# shellcheck disable=SC2329 # the helpers below are called as arguments to check and expect, which shellcheck cannot follow
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script="$here/../ouro-pr.sh"
# Scratch lives in this folder and is removed on exit, so the tests write nothing outside the repository.
work="$here/.scratch-$$"
rm -rf "$work"; mkdir -p "$work/bin" "$work/stub"
trap 'rm -rf "$work"' EXIT
ln -s "$here/stub-gh.sh" "$work/bin/gh"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; if [ -n "${2:-}" ]; then sed 's/^/     /' "$2"; fi; fails=1; }
check() { local name=$1; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
expect() { # expect <exit> <name> <command...>: the command's output lands in $work/out
  local want=$1 name=$2; shift 2
  "$@" >"$work/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then ok "$name"; else bad "$name (exit $got, wanted $want)" "$work/out"; fi
}
same() { # same <name> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$3', wanted '$2'"; fi
}

# Pure functions: run in their own shell, so the script's set -e never reaches this one.
lib() { OURO_PR_LIB=1 OURO_PR_MAIN=1 bash -c 'source "$1"; shift; "$@"' _ "$script" "$@"; }
ev() { printf '%s|%s|%s|%s|%s|%s\n' "$@"; } # ev <kind> <session> <login> <epoch> <created_at> <url>
status() { lib claim_status "$@"; }         # status <now> <lapse seconds>, with issue events on stdin

# claim_events' own filter, on comments as GitHub returns them.
comment() { printf '{"body":"%s","created_at":"2027-01-15T07:50:00Z","html_url":"u","author_association":"MEMBER","user":{"login":"alice"}}' "$1"; }
events_of() { jq -r "$(lib declare -f comment_events | sed -n "/--jq/,/'\$/{s/.*--jq '//;s/'\$//;p;}" | sed "\$ s/'.*//")"; }
same "the account the agents write from counts whatever GitHub calls it" "b" \
  "$({ ours; ready_comment NONE 'Taken over by b from a: stopped\n\n<!-- ouro-claim: b -->' arimendelow; } | stands)"
same "an edited release dates its handoff by the edit, not the release" "$((1800000000-600)) $((1800000000-10800)) " \
  "$(ready_comment MEMBER 'Released by a: newer instructions.\n\n<!-- ouro-claim-release: a -->' | events_of | cut -d'|' -f4 | tr '\n' ' ')"

# The stub gh and the script in a clone.
# new_repo <dir>: a bare origin with main, and a clone on branch feature with one commit that is not pushed.
new_repo() {
  rm -rf "$1"; mkdir -p "$1"
  git init -q --bare "$1/origin.git"
  git init -q -b main "$1/clone"
  git -C "$1/clone" config user.email t@example.com
  git -C "$1/clone" config user.name t
  git -C "$1/clone" config commit.gpgsign false
  git -C "$1/clone" remote add origin "$1/origin.git"
  git -C "$1/clone" commit -q --allow-empty -m base
  git -C "$1/clone" push -q origin main
  git -C "$1/clone" checkout -q -b feature
  git -C "$1/clone" commit -q --allow-empty -m "Build the thing"
}
# The clock the script reads (OURO_PR_NOW), and times relative to it.
NOW=1800000000
RECENT=$((NOW-600)); RECENT_ISO=2027-01-15T07:50:00Z   # ten minutes ago
OLD=$((NOW-9000)); OLD_ISO=2027-01-15T05:30:00Z         # two and a half hours ago
# stub <events> [state] [fail]: what the stub gh answers for issue 7, and resets its log and its PR pushes.
stub() {
  : >"$work/stub/log"; printf '%s\n' "$1" >"$work/stub/events"; printf '%s\n' "${2:-open}" >"$work/stub/state"; : >"$work/stub/pushes"; : >"$work/stub/pushed-at"
  rm -f "$work/stub/fail" "$work/stub/after-comment" "$work/stub/after-unassign" "$work/stub/refuse" "$work/stub/assignees" "$work/stub/ignore-assignee" "$work/stub/edited" "$work/stub/posted" "$work/stub/branch-looks" "$work/stub/workflow-reads" "$work/stub/slow" "$work/stub/lost-answer" "$work/stub/edits-left"; if [ "${3:-}" = fail ]; then : >"$work/stub/fail"; fi
}
# pushes <url<TAB>head repository<TAB>branch>: what the stub gh lists as the open PRs that reference issue 7;
# pushed_at <epoch|created_at>: when it says that branch was last pushed. refuse <pattern>: the calls GitHub refuses.
pushes() { printf '%s\n' "$1" >"$work/stub/pushes"; }
pushed_at() { printf '%s\n' "$1" >"$work/stub/pushed-at"; }
refuse() { printf '%s\n' "$1" >"$work/stub/refuse"; }
# ouro <clone> <session or ""> <args...>: runs the script in the clone, with the stub gh first on PATH and the clock at NOW.
ouro() {
  local clone=$1 sess=$2; shift 2
  (cd "$clone" && env -u OURO_SESSION ${sess:+"OURO_SESSION=$sess"} OURO_PR_NOW="$NOW" OURO_PR_REREAD_SECONDS=0 OURO_WATCH_SECONDS=0 OURO_PR_MAIN=1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash "$script" "$@")
}
logged() { grep -qF -- "$1" "$work/stub/log"; }
lacks() { ! grep -qF -- "$1" "$work/stub/log"; }
lacks_event() { ! grep -qF -- "$1" "$work/stub/events"; }
outputs() { grep -qF -- "$1" "$work/out"; }
lacks_out() { ! grep -qF -- "$1" "$work/out"; }
silent() { ! grep -qF -- "$1" "$work/out"; }
pushed() { git --git-dir="$1/origin.git" rev-parse -q --verify refs/heads/"$2" >/dev/null; }
not_pushed() { ! pushed "$1" "$2"; }
# claim7 <session> [epoch created_at]: a claim on issue 7 by session's account alice, made ten minutes ago unless told otherwise.
claim7() { ev claim "$1" alice "${2:-$RECENT}" "${3:-$RECENT_ISO}" https://example.test/c1; }
# second7 <session> [comment id]: the same for a claim that came second. The stub gives the comment it is asked to post id 2.
second7() { ev claim "$1" alice "$RECENT" "$RECENT_ISO" "https://example.test/7#issuecomment-${2:-2}"; }
body="$work/body.md"
printf 'Fixes #7\n\nCaught by: the unit test this PR adds\n' >"$body"

# claim and release.
new_repo "$work/c1"
stub "$(claim7 session-a)"
# .github#726: an agent had to clone a repository, 3.3 GB for this one, only to claim an issue in it.
mkdir -p "$work/nowhere"
export GIT_CEILING_DIRECTORIES="$work" # this scratch folder sits in a clone; without this, git finds that one
stub "$(ready_comment MEMBER 'Claimed by a.\n<!-- ouro-claim: a -->\nMore work is underway.' | jq '.[].created_at = "2027-01-15T07:50:00Z"' | events_of)"
expect 0 "status finds a claim with lines below its marker" ouro "$work/nowhere" "" status https://github.com/ourostack/example/issues/7
check "status names the holder, time and claim comment" outputs "claimed a since 2027-01-15T07:50:00Z comment u"
stub "$(claim7 session-a)"
expect 0 "status accepts an issue number in a clone" ouro "$work/c1/clone" "" status 7
check "a recent claim is live" outputs "claimed session-a since $RECENT_ISO comment https://example.test/c1"
same "a script finds the state as the first word on standard output" claimed "$(ouro "$work/c1/clone" "" status 7 2>/dev/null | cut -d' ' -f1)"
stub "$({ claim7 session-a; ev release session-a alice "$RECENT" "$RECENT_ISO" https://example.test/release; ev release session-b bob "$RECENT" "$RECENT_ISO" https://example.test/other; })"
expect 0 "status reports a released issue" ouro "$work/nowhere" "" status 'ourostack/example#7'
check "status names the effective release rather than an unrelated one" outputs "free released-by session-a at $RECENT_ISO comment https://example.test/release"
stub ""
expect 0 "status reports an issue that was never claimed" ouro "$work/c1/clone" "" status 7
check "the absence of a release is explicit" outputs "free no-release"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 0 "status reports a lapsed claim" ouro "$work/c1/clone" "" status 7
check "the lapsed holder and last activity are named" outputs "lapsed session-a since $OLD_ISO comment https://example.test/c1 last-activity $OLD_ISO"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev branch feature/work ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status reads a linked branch without a pull request" ouro "$work/c1/clone" "" status 7
check "a recent branch push keeps the claim live" outputs "claimed session-a since $OLD_ISO comment https://example.test/c1 last-activity $RECENT_ISO"
expect 1 "claim refuses to replace a claim kept live by a branch push" ouro "$work/c1/clone" session-b claim 7
check "claim names the holder" outputs "#7 is claimed by session-a"
expect 0 "a claim kept live by a branch push is reported when publishing" ouro "$work/c1/clone" session-b --dry-run --body-file "$body"
check "the listing agrees that the claim is live" lacks_out "the claim on #7 by session-a lapsed"
pushed_at "$((NOW-7201))|2027-01-15T05:59:59Z"
expect 0 "status reads an old branch push" ouro "$work/c1/clone" "" status 7
check "the claim lapses after two hours from the branch push" outputs "lapsed session-a since $OLD_ISO comment https://example.test/c1 last-activity 2027-01-15T05:59:59Z"
pushed_at "$((NOW-7200))|2027-01-15T06:00:00Z"
expect 0 "status reads a branch push exactly two hours old" ouro "$work/c1/clone" "" status 7
check "the claim still stands at the two-hour boundary" outputs "claimed session-a"
stub "$({ claim7 session-a; ev branch feature/work ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
expect 0 "status reads a fresh claim with a branch link" ouro "$work/c1/clone" "" status 7
check "a fresh claim makes no branch activity request" lacks "/activity"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev branch feature/work contributor/example "$RECENT" "$RECENT_ISO" https://example.test/note; ev branch feature/work ourostack/other "$RECENT" "$RECENT_ISO" https://example.test/note; ev branch old ourostack/example "$((OLD-1))" "$OLD_ISO" https://example.test/old; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status ignores branches outside the repository and links before the claim" ouro "$work/c1/clone" "" status 7
check "those links do not renew the claim" outputs "lapsed session-a"
check "those links make no activity requests" lacks "/activity"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev branch feature/work ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
refuse '/activity'
expect 1 "an unreadable linked branch cannot be declared lapsed" ouro "$work/c1/clone" "" status 7
check "status reports the unknown activity" outputs "could not read #7's claim activity"
stub ""
jq -n --arg claim "$OLD_ISO" --arg note "$RECENT_ISO" '[
  {body:"Claimed by session-a.\n<!-- ouro-claim: session-a -->", created_at:$claim, html_url:"https://example.test/c1", author_association:"MEMBER", user:{login:"alice"}},
  {body:"Work: [branch](https://github.com/ourostack/example/tree/feature%2Fwork)", created_at:$note, html_url:"https://example.test/note", author_association:"MEMBER", user:{login:"alice"}}
]' >"$work/stub/comments"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status reads a branch link from a real comment" ouro "$work/c1/clone" "" status 7
check "the linked branch push is reported" outputs "claimed session-a since $OLD_ISO comment https://example.test/c1 last-activity $RECENT_ISO"
check "the linked branch ref is requested" logged "ref=refs/heads/feature/work"
rm "$work/stub/comments"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev branch feature%2Fwork ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
pushes $'https://github.com/ourostack/example/pull/4\tourostack/example\tfeature/work'
pushed_at "$((NOW-7201))|2027-01-15T05:59:59Z"
expect 0 "a linked branch already checked as a PR is not read twice" ouro "$work/c1/clone" "" status 7
same "one activity request covers the PR and linked branch" 1 "$(grep -c '/activity' "$work/stub/log")"
# Who linked it, which branch and what happened to it all decide whether a linked branch keeps a claim live (#1102).
link_note() { # link_note <comment> [author's association] [posted at]
  jq -n --arg claim "$OLD_ISO" --arg note "${3:-$RECENT_ISO}" --arg says "$1" --arg by "${2:-MEMBER}" '[
    {body:"Claimed by session-a.\n<!-- ouro-claim: session-a -->", created_at:$claim, html_url:"https://example.test/c1", author_association:"MEMBER", user:{login:"alice"}},
    {body:$says, created_at:$note, html_url:"https://example.test/note", author_association:$by, user:{login:"mallory"}}]' >"$work/stub/comments"
}
activity() { printf '%s %s\n' "$@" | jq -Rn '[inputs | split(" ") | {activity_type: .[0], timestamp: .[1]}]' >"$work/stub/activity"; }
tree=https://github.com/ourostack/example/tree
stub ""; link_note "$tree/lane/a" NONE; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status with a branch linked by somebody who can't write here" ouro "$work/c1/clone" "" status 7
check "their link keeps nobody's claim live" outputs "lapsed session-a"
check "and costs no request" lacks "/activity"
# How a link is written, what else its name may mean and which reads fail: the same cases as the red-main board's.
cases="$here/linked-branches.json"
for ((i = 0; i < $(jq '.cases | length' "$cases"); i++)); do
  stub ""
  jq --argjson i "$i" --arg claim "$OLD_ISO" --arg note "$RECENT_ISO" '[
    {body:"Claimed by session-a.\n<!-- ouro-claim: session-a -->", created_at:$claim, html_url:"https://example.test/c1", author_association:"MEMBER", user:{login:"alice"}},
    (.cases[$i].comments[] | {body:., created_at:$note, html_url:"https://example.test/note", author_association:"MEMBER", user:{login:"alice"}})]' "$cases" >"$work/stub/comments"
  jq --argjson i "$i" --arg old "$OLD_ISO" --arg recent "$RECENT_ISO" '.cases[$i].pushed | map_values(
    if . == "deleted" then [{activity_type:"branch_deletion", timestamp:$recent}, {activity_type:"push", timestamp:$old}]
    else [{activity_type:"push", timestamp:(if . == "old" then $old else $recent end)}] end)' "$cases" >"$work/stub/activity-by-ref"
  fails_on=$(jq -r --argjson i "$i" '.cases[$i].fails // [] | join("|")' "$cases")
  [ -z "$fails_on" ] || refuse "refs/heads/($fails_on) -F"
  says=$(jq -r --argjson i "$i" '.cases[$i].says' "$cases")
  case "$(jq -r --argjson i "$i" '.cases[$i].is' "$cases")" in
    live) want=0; answer="claimed session-a" ;;
    lapsed) want=0; answer="lapsed session-a" ;;
    *) want=1; answer="could not read #7's claim activity" ;;
  esac
  expect "$want" "status with a linked branch, $says" ouro "$work/c1/clone" "" status 7
  check "it says $answer" outputs "$answer"
  asks=$(jq -r --argjson i "$i" '.cases[$i].asks // empty | sort | join(" ")' "$cases")
  if jq -e --argjson i "$i" '.cases[$i] | has("asks")' "$cases" >/dev/null; then
    same "it reads only those names" "$asks" "$(sed -n 's|.*/activity -f ref=refs/heads/\(.*\) -F per_page.*|\1|p' "$work/stub/log" | LC_ALL=C sort | paste -sd ' ' -)"
  fi
done
rm -f "$work/stub/activity-by-ref" "$work/stub/refuse"
# A claim that is live anyway leaves its linked branches unread, so the time it gives may be too early, and it says so.
link_fresh() { link_note "$1" MEMBER; jq --arg at "$RECENT_ISO" '.[0].created_at = $at' "$work/stub/comments" >"$work/stub/fresh" && mv "$work/stub/fresh" "$work/stub/comments"; }
stub ""; link_fresh "$tree/lane/a"
expect 0 "status of a fresh claim with a linked branch" ouro "$work/c1/clone" "" status 7
check "the line is the same as ever" grep -qx "claimed session-a since $RECENT_ISO comment https://example.test/c1 last-activity $RECENT_ISO" "$work/out"
check "and it says the time may be too early" outputs "may have been active on #7 after $RECENT_ISO"
check "with no more requests" lacks "/activity"
stub ""; link_fresh "$tree/lane/a"
pushes $'https://github.com/ourostack/example/pull/4\tourostack/example\tlane/a'; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status of a fresh claim that links only its pull request's branch" ouro "$work/c1/clone" "" status 7
check "its time is exact, because those pushes were read" lacks_out "may have been active"
same "with one request, for the pull request" 1 "$(grep -c '/activity' "$work/stub/log")"
stub ""; link_fresh "$tree/main/docs"
expect 0 "status of a fresh claim that links the default branch" ouro "$work/c1/clone" "" status 7
check "what it says is true of that link too" outputs "a branch linked there wasn't looked up, or a read failed"
check "and it costs no request" lacks "default_branch"
stub ""; link_fresh "Tests next."
expect 0 "status of a fresh claim with no linked branch" ouro "$work/c1/clone" "" status 7
check "its time is exact" lacks_out "may have been active"
stub ""; link_note "$tree/lane/a"; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status of an old claim whose linked branch was read" ouro "$work/c1/clone" "" status 7
check "its time is exact too" lacks_out "may have been active"
stub ""; link_note "See $tree/main and $tree/main/docs."; pushed_at "$RECENT|$RECENT_ISO"
echo '[]' >"$work/stub/activity"
expect 0 "status with a link to the default branch" ouro "$work/c1/clone" "" status 7
check "everybody's merges don't keep the claim live" outputs "lapsed session-a"
check "so it isn't read" lacks "ref=refs/heads/main -F"
stub ""; link_note "$tree/lane/a"; refuse '--jq .default_branch'
expect 1 "status when the default branch can't be read" ouro "$work/c1/clone" "" status 7
check "doesn't call the claim lapsed" outputs "could not read #7's claim activity"
stub ""; link_note "$tree/lane/a"; activity branch_deletion "$RECENT_ISO" push "$OLD_ISO" branch_creation "$OLD_ISO"
expect 0 "status with a linked branch deleted since" ouro "$work/c1/clone" "" status 7
check "deleting it is no sign of life" outputs "lapsed session-a since $OLD_ISO comment https://example.test/c1 last-activity $OLD_ISO"
exit $fails

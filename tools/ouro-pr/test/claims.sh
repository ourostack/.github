#!/usr/bin/env bash
# Tests for claims kept as commits in refs/ouro-claims/<issue> (#963), which ouro-pr.sh reads beside the ones in comments. The commits are
# in a bare repository, and stub-gh.sh gives them and the comments as GitHub returns them, so nothing reaches GitHub.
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
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$3', wanted '$2'"; fi; }

NOW=1800000000 # 2027-01-15T08:00:00Z
# ouro <session or ""> <args...>: runs the script as one session does, outside any clone.
ouro() {
  local sess=$1; shift
  (cd "$work" && env -u OURO_SESSION -u GH_REPO ${sess:+"OURO_SESSION=$sess"} OURO_PR_NOW="$NOW" OURO_PR_REREAD_SECONDS=0 OURO_PR_MAIN=1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash "$script" "$@")
}
ISSUE=https://github.com/ourostack/example/issues/7
# new_issue: an unclaimed issue 7, with no claims ref and no comments.
new_issue() {
  rm -rf "$work/stub"; mkdir -p "$work/stub"; : >"$work/stub/log"; : >"$work/stub/pushes"; echo "[]" >"$work/stub/comments"; echo open >"$work/stub/state"
  git init -q --bare "$work/stub/github.git"
}
github() { git --git-dir="$work/stub/github.git" "$@"; }
# in_ref <text> <minutes ago> [login]: adds a commit to the ref.
in_ref() {
  local tree at=$((NOW - $2 * 60)) head who=${3:-alice}
  tree=$(github mktree </dev/null); head=$(github rev-parse -q --verify refs/ouro-claims/7)
  github update-ref refs/ouro-claims/7 "$(printf '%s\n' "$1" | GIT_AUTHOR_NAME=$who GIT_AUTHOR_EMAIL=x@y GIT_COMMITTER_NAME=$who GIT_COMMITTER_EMAIL=x@y GIT_AUTHOR_DATE="@$at +0000" GIT_COMMITTER_DATE="@$at +0000" git --git-dir="$work/stub/github.git" commit-tree "$tree" ${head:+-p "$head"})"
}
in_comment() { # in_comment <text> <minutes ago>
  jq --arg body "$1" --argjson at $((NOW - $2 * 60)) '. + [{body: $body, created_at: ($at | todateiso8601), updated_at: ($at | todateiso8601), html_url: "https://example.test/7#issuecomment-\(length + 1)", author_association: "MEMBER", user: {login: "alice"}}]' "$work/stub/comments" >"$work/new" && mv "$work/new" "$work/stub/comments"
}
claimed() { printf 'Claimed by %s: building this now.\n\n<!-- ouro-claim: %s -->' "$1" "$1"; }
released() { printf 'Released by %s: %s\n\n<!-- ouro-claim-release: %s -->' "$1" "$2" "$1"; }
taken() { printf 'Taken over by %s from %s: stopped\n\n<!-- ouro-claim: %s -->' "$1" "$2" "$1"; }
tip() { github rev-parse refs/ouro-claims/7; }
standing() { ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-2; }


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
in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\n'"Waiting for: a push." 5
same "text added to it since doesn't renew it" "lapsed a" "$(standing)"
in_ref "ouro-claim says $first"$'\n'"$(claimed a)"$'\n\nWaiting for: a push.\nLook again by: 2027-01-16T00:00Z' 4
same "text that says what it waits for, and until when, keeps it" "claimed a" "$(standing)"
in_ref "ouro-claim says $first"$'\n'"$(claimed a)" 3
same "until it's taken off again" "lapsed a" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; in_ref "ouro-claim withdraws $(tip)" 5
same "a claim that was withdrawn never counts" "free no-release" "$(standing)"
new_issue; in_ref "$(claimed a)" 10; in_ref "Quoted: ouro-claim withdraws $(tip)" 5
same "only a commit's first words withdraw one" "claimed a" "$(standing)"

for read in 'commits.sha=refs/ouro-claims' 'issues/7/comments --jq'; do
  new_issue; echo "$read" >"$work/stub/refuse"
  expect 1 "when GitHub refuses the read of $read, claiming stops" ouro b claim "$ISSUE"
  same "and posts nothing" "[]" "$(jq -c . "$work/stub/comments")"
done

# An old claim with <count> - 1 later commits: new text for it each time, the last saying what it waits for.
many() { # many <count>
  local first i text
  in_ref "$(claimed a)" 130; first=$(tip)
  for ((i = 2; i <= $1; i++)); do
    text="ouro-claim says $first"$'\n'"$(claimed a)"
    if [ "$i" = "$1" ]; then text+=$'\n\nWaiting for: a push.\nLook again by: 2027-01-16T00:00Z'; fi
    printf 'commit refs/ouro-claims/7\ncommitter alice <x@y> %s +0000\ndata %s\n%s\n' $((NOW - 60)) "${#text}" "$text"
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
    expect 1 "a later page that fails with $why isn't an issue without claims" ouro b claim "$ISSUE"
    same "and nothing is posted" "[]" "$(jq -c . "$work/stub/comments")"
  done
done
new_issue; : >"$work/stub/empty-repository"
same "a repository without commits has no claims" "free no-release" "$(standing)"

# A push to a claimed pull request's own branch keeps the claim live, as one to a pull request that names it does.
own_push() { # own_push <minutes since the push> <number of the open pull request> [its body]: b claimed 7 three hours ago
  new_issue; in_ref "$(claimed b)" 180
  jq -n --arg n "$2" --arg body "${3:-Fixes #5}" '[{html_url: "https://github.com/ourostack/example/pull/\($n)", body: $body, head: {ref: "fix", repo: {full_name: "ourostack/example"}}}]' >"$work/stub/open-pulls"
  jq -nr --argjson at $((NOW - $1 * 60)) '"\($at)|\($at | todateiso8601)"' >"$work/stub/pushed-at"
}
own_push 10 7
same "a push to the claimed pull request itself keeps the claim" "claimed b since 2027-01-15T05:00:00Z last-activity 2027-01-15T07:50:00Z" "$(ouro "" status "$ISSUE" 2>/dev/null | cut -d' ' -f1-4,7-)"
expect 1 "and another session is refused it" ouro a claim "$ISSUE"
own_push 170 7
same "an old push doesn't" "lapsed b" "$(standing)"
expect 0 "so another session gets it" ouro a claim "$ISSUE"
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

exit $fails

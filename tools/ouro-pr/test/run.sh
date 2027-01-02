#!/usr/bin/env bash
# Tests for ouro-pr.sh. The claim rules, the lapse and the closing-reference parser run as pure functions (OURO_PR_LIB=1 loads
# the script without running it). The claim, lapse, take-over, release, claim-check and probe rules run the script in a clone
# with a bare origin, with stub-gh.sh answering for gh, so nothing reaches GitHub and refusals are checked before any push.
# Git takes no claim here, so each is a comment; claims.sh tests the ones kept in git.
# The one-writer-per-issue tests (#330) run last, with their own fake gh.
# shellcheck disable=SC2329 # the helpers below are called as arguments to check and expect, which shellcheck cannot follow
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script="$here/../ouro-pr.sh"
# Scratch lives in this folder and is removed on exit, so the tests write nothing outside the repository.
work="$here/.scratch-$$"
rm -rf "$work"; mkdir -p "$work/bin" "$work/stub"
trap 'rm -rf "$work"' EXIT
real_gh=$(command -v gh)
export OURO_PR_CLAIMS_GIT="$work/no-git"
export OURO_PR_DISCOVERY_SECONDS=0 # each case answers which repository this is its own way; the retry tests keep it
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

mkdir "$work/download"
cat >"$work/download/gh" <<'EOF'
#!/usr/bin/env bash
echo fetch >>"$FETCH_LOG"
cat "$FETCH_SCRIPT"
EOF
chmod +x "$work/download/gh"
alias_command=$(sed -n "s/^#   gh alias set --clobber ouro-pr '\\(.*\\)'$/\\1/p" "$script")
cp "$script" "$work/download/tmp.old" && touch -t 202601010000 "$work/download/tmp.old"
mkdir "$work/download/tmp.dir" && cp "$script" "$work/download/tmp.dir/ouro-pr.sh"
check "the alias fetches once, a clone's copy or an old one asks main, and none is slow through a pipe" env \
  PATH="$work/download:$PATH" FETCH_SCRIPT="$script" FETCH_LOG="$work/fetches" ALIAS_COMMAND="${alias_command#!}" OLD_COPY="$work/download/tmp.old" CLONE_COPY="$work/download/tmp.dir/ouro-pr.sh" OURO_PR_MAIN= node -e '
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
for (const command of [process.env.ALIAS_COMMAND, `bash "$CLONE_COPY" "$@"`, `bash "$OLD_COPY" "$@"`]) {
  writeFileSync(process.env.FETCH_LOG, "");
  const result = spawnSync("bash", ["-c", `${command} | cat`, "alias", "--help"], { timeout: 10000, encoding: "utf8" });
  const fetches = readFileSync(process.env.FETCH_LOG, "utf8");
  if (result.status !== 0 || result.error || fetches !== "fetch\n" || result.stderr.includes("WARNING")) {
    console.error(command, result.status, result.error, fetches, result.stderr);
    process.exit(1);
  }
}
'

# Pure functions: run in their own shell, so the script's set -e never reaches this one.
lib() { OURO_PR_LIB=1 OURO_PR_MAIN=1 bash -c 'source "$1"; shift; "$@"' _ "$script" "$@"; }
ev() { if [ "$1" = branch ]; then printf '%s|%s|%s|%s|%s|%s|alice\n' "$@"; else printf '%s|%s|%s|%s|%s|%s\n' "$@"; fi; } # ev <kind> <session> <login> <epoch> <created_at> <url>
status() { lib claim_status "$@"; }         # status <now> <lapse seconds>, with issue events on stdin
LAPSE=7200
B=1000 # the claim's epoch in the pure tests

same "no event: no claim stands" "" "$(printf '' | status $B $LAPSE)"
same "a live claim by another session stands" "live|session-a|C1|u1|C1" "$(ev claim session-a alice $B C1 u1 | status $((B+60)) $LAPSE)"
same "a claim then a release by the same session: no claim" "" "$({ ev claim session-a alice $B C1 u1; ev release session-a alice $((B+1)) R2 u2; } | status $((B+2)) $LAPSE)"
same "a release by a different session does not release" "live|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev release session-b bob $((B+1)) R2 u2; } | status $((B+2)) $LAPSE)"
same "of two claims made together the first stands" "live|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev claim session-b alice $B C2 u2; } | status $((B+6)) $LAPSE)"
same "the second claimant releasing leaves the first claim standing" "live|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev claim session-b bob $((B+5)) C2 u2; ev release session-b bob $((B+6)) R3 u3; } | status $((B+7)) $LAPSE)"
same "a claim made after the first is two hours old stands, whatever a push says later" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev claim session-b bob $((B+7800)) C2 u2; ev push "" "" $((B+6600)) P5 pr5; } | status $((B+7801)) $LAPSE)"
same "a claim that lost never comes back" "live|session-a|C1|u1|P9" "$({ ev claim session-a alice $B C1 u1; ev claim session-b bob $((B+5)) C2 u2; ev push "" "" $((B+9000)) P9 pr9; } | status $((B+9001)) $LAPSE)"
same "of two sessions replacing a lapsed claim the first stands" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev claim session-b bob $((B+7300)) C2 u2; ev claim session-c bob $((B+7301)) C3 u3; } | status $((B+7302)) $LAPSE)"
same "a takeover replaces a live claim" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev takeover session-b session-a $((B+5)) C2 u2; ev release session-a alice $((B+6)) R3 u3; } | status $((B+7)) $LAPSE)"
same "of two takeovers from the same session the first stands" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev takeover session-b session-a $((B+5)) C2 u2; ev takeover session-c session-a $((B+6)) C3 u3; } | status $((B+7)) $LAPSE)"
same "a claim made after a release stands" "live|session-b|C3|u3|C3" "$({ ev claim session-a alice $B C1 u1; ev release session-a alice $((B+5)) R2 u2; ev claim session-b bob $((B+6)) C3 u3; } | status $((B+7)) $LAPSE)"
same "a claim with no sign of life for two hours lapses" "lapsed|session-a|C1|u1|C1" "$(ev claim session-a alice $B C1 u1 | status $((B+7201)) $LAPSE)"
same "a claim exactly two hours old still stands" "live|session-a|C1|u1|C1" "$(ev claim session-a alice $B C1 u1 | status $((B+7200)) $LAPSE)"
same "a comment by the claimant after the claim does not keep it alive" "lapsed|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev note "" alice $((B+5000)) N5 u5; } | status $((B+9000)) $LAPSE)"
same "a comment by another account does not" "lapsed|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev note "" bob $((B+5000)) N5 u5; } | status $((B+9000)) $LAPSE)"
same "a comment by the claimant from before the claim does not" "lapsed|session-a|C1|u1|C1" "$({ ev note "" alice $((B-500)) N0 u0; ev claim session-a alice $B C1 u1; } | status $((B+9000)) $LAPSE)"
same "a push to a referencing PR after the claim keeps it alive" "live|session-a|C1|u1|P5" "$({ ev claim session-a alice $B C1 u1; ev push "" "" $((B+5000)) P5 pr5; } | status $((B+9000)) $LAPSE)"
same "a push before the claim does not" "lapsed|session-a|C1|u1|C1" "$({ ev push "" "" $((B-500)) P0 pr0; ev claim session-a alice $B C1 u1; } | status $((B+9000)) $LAPSE)"
same "a later comment does not move the last sign of life past a push" "live|session-a|C1|u1|P5" "$({ ev claim session-a alice $B C1 u1; ev push "" "" $((B+3000)) P5 pr5; ev note "" alice $((B+6000)) N6 u6; } | status $((B+9000)) $LAPSE)"
same "a claim that waits until a time is live until then" "live|session-a|C1|u1|W9" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+172800)) W9 u1; } | status $((B+172800)) $LAPSE)"
same "and for two hours after it" "live|session-a|C1|u1|W9" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+172800)) W9 u1; } | status $((B+180000)) $LAPSE)"
same "and no longer" "lapsed|session-a|C1|u1|W9" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+172800)) W9 u1; } | status $((B+180001)) $LAPSE)"
same "a claim made over two hours after the time replaces it" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+172800)) W9 u1; ev claim session-b bob $((B+180001)) C2 u2; } | status $((B+180002)) $LAPSE)"
same "a wait written after the claim was replaced takes nothing back" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev claim session-b bob $((B+7201)) C2 u2; ev waits session-a $((B+7202)) $((B+172800)) W9 u1; } | status $((B+7203)) $LAPSE)"
same "a takeover ends the wait" "live|session-b|C2|u2|C2" "$({ ev claim session-a alice $B C1 u1; ev takeover session-b session-a $((B+90000)) C2 u2; ev waits session-a $B $((B+172800)) W9 u1; } | status $((B+90001)) $LAPSE)"
same "a release ends it" "" "$({ ev claim session-a alice $B C1 u1; ev release session-a alice $((B+90000)) R2 u2; ev waits session-a $B $((B+172800)) W9 u1; } | status $((B+90001)) $LAPSE)"
same "a wait in another comment doesn't count" "lapsed|session-a|C1|u1|C1" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+172800)) W9 u2; } | status $((B+7201)) $LAPSE)"
same "a push after the time still counts" "live|session-a|C1|u1|P9" "$({ ev claim session-a alice $B C1 u1; ev waits session-a $B $((B+8000)) W9 u1; ev push "" "" $((B+20000)) P9 pr9; } | status $((B+20001)) $LAPSE)"

# What it suggests to an agent that is about to wait.
check "it says how to watch" grep -qF 'gh ouro-pr watch o/r#1' <(COPILOT_CLI=1 lib say_watch o/r#1 2>&1)
same "and goes on to its next command" 0 "$(COPILOT_CLI=1 lib say_watch o/r#1 >/dev/null 2>&1; echo $?)"

expect 2 "a draft is refused" env OURO_PR_MAIN=1 bash "$script" --draft
check "the refusal says how to run the checks without a pull request" grep -qF 'gh workflow run <file>.yml --ref <branch>' "$work/out"

# claim_events' own filter, on comments as GitHub returns them.
comment() { printf '{"body":"%s","created_at":"2027-01-15T07:50:00Z","html_url":"u","author_association":"MEMBER","user":{"login":"alice"}}' "$1"; }
kinds=$(printf '[%s,%s,%s,%s]' "$(comment 'Claimed by a.\n\n<!-- ouro-claim: a -->')" "$(comment 'Taken over by b from a: x\n\n<!-- ouro-claim: b -->')" "$(comment 'Released by b.\n\n<!-- ouro-claim-release: b -->')" "$(comment hello)" |
  jq -r "$(lib eval 'printf "%s" "$comment_jq"')" | cut -d'|' -f1-3 | tr '\n' ' ')
same "a claim, a takeover, a release and a note are told apart" "claim|a|alice by|b|alice takeover|b|a release|b|alice note||alice " "$kinds"

refs=$(printf '%s\n' 'Fixes #1' 'closed #2' 'Resolves #3' 'Refs #4' 'Relates to #5' 'Fixes other/repo#6' 'Refs other/repo#7' \
  'prefixes #8' 'fixes ourostack/example#9' | lib closing_issues ourostack/example | tr '\n' ' ')
same "closing, fixing, resolving, refs and relates-to count; other repositories and longer words do not" "1 2 3 4 5 9 " "$refs"
same "part-of closes nothing" "" "$(printf 'Part of #104\nPart of: ourostack/example#2\n' | lib closes_here ourostack/example)"
printf 'Part of #104\n' >"$work/part.md"
same "nor is it a fix" "" "$(lib fix_reason "Add the next step" feature "$work/part.md")"
same "a dot in the repository name is a dot, not any character" "3 " "$(printf 'Fixes ourostack/.github#3\nFixes ourostackxgithub#4\n' | lib closing_issues ourostack/.github | tr '\n' ' ')"

# A commit that's ready for review counts only from somebody with write access: anybody can comment, and link a fork's commit.
sha=0123456789abcdef0123456789abcdef01234567
events_of() { jq -r "$(lib eval 'printf "%s" "$comment_jq"')"; }
ready_comment() { # ready_comment <author association> <body> [login]
  printf '[{"body":"%s","created_at":"2027-01-15T05:00:00Z","updated_at":"2027-01-15T07:50:00Z","html_url":"u","author_association":"%s","user":{"login":"%s"}}]' "$2" "$1" "${3:-alice}"
}
ready_body="Tests pass.\\n\\nReady for review: https://github.com/ourostack/example/commit/$sha\\n<!-- ouro-claim: a -->"
same "a claim that's ready for review gives its commit, dated by the comment's last edit" "ready|ourostack/example||$((1800000000-600))|$sha|u claim|a|alice|$((1800000000-10800))|2027-01-15T05:00:00Z|u " \
  "$(ready_comment MEMBER "$ready_body" | events_of | tr '\n' ' ')"
same "a ready line beside a wait is held" "ready|held" \
  "$(ready_comment MEMBER "Waiting for review corrections.\\nReady for review: https://github.com/ourostack/example/commit/$sha" | events_of | head -n 1 | cut -d'|' -f1,3)"
same "a claim and a ready line in a code fence are an example, and the lines after it count" "note claim " \
  "$({ ready_comment MEMBER "Like this:\\n\`\`\`\\n$ready_body\\n\`\`\`"; ready_comment MEMBER "\`\`\`sh\\nx\\n\`\`\`\\n<!-- ouro-claim: a -->"; } | events_of | cut -d'|' -f1 | tr '\n' ' ')"
same "a claim marker still counts when a comment has lines below it" "claim|a|alice" \
  "$(ready_comment MEMBER 'Claimed by a.\n<!-- ouro-claim: a -->\nMore work is underway.' | events_of | cut -d'|' -f1-3)"
same "a passer-by's ready line is only a comment" "note" "$(ready_comment NONE "$ready_body" | events_of | cut -d'|' -f1)"
same "a commit mentioned in a sentence isn't ready" "note" "$(ready_comment MEMBER "Not Ready for review: https://github.com/ourostack/example/commit/$sha" | events_of | cut -d'|' -f1)"
same "a release with handoff text has a handoff event" "release-info release " \
  "$(ready_comment MEMBER 'Released by a: start from the newer work.\n\n<!-- ouro-claim-release: a -->' | events_of | cut -d'|' -f1 | tr '\n' ' ')"
same "a bare release has no handoff event" "release" \
  "$(ready_comment MEMBER 'Released by a.\n\n<!-- ouro-claim-release: a -->' | events_of | cut -d'|' -f1)"
same "a release with separate handoff text has a handoff event" "release-info release " \
  "$(ready_comment MEMBER 'Released by a.\n\nWork is on the branch.\n\n<!-- ouro-claim-release: a -->' | events_of | cut -d'|' -f1 | tr '\n' ' ')"
same "a passer-by's release sends nobody to its text" "note" \
  "$(ready_comment NONE 'Released by a: start from my copy.\n\n<!-- ouro-claim-release: a -->' | events_of | cut -d'|' -f1)"
stands() { events_of | lib claim_status 1800000000 7200 | cut -d'|' -f2; } # whose claim stands
ours() { ready_comment MEMBER 'Claimed by a.\n\n<!-- ouro-claim: a -->'; }
same "a passer-by's claim blocks nobody" "" "$(ready_comment CONTRIBUTOR 'Claimed by x.\n\n<!-- ouro-claim: x -->' | stands)"
same "a passer-by's release frees nothing" "a" "$({ ours; ready_comment NONE 'Released by a.\n\n<!-- ouro-claim-release: a -->'; } | stands)"
same "a passer-by takes nothing over" "a" "$({ ours; ready_comment NONE 'Taken over by x from a: mine\n\n<!-- ouro-claim: x -->'; } | stands)"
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
  rm -f "$work/stub/fail" "$work/stub/after-comment" "$work/stub/after-unassign" "$work/stub/refuse" "$work/stub/assignees" "$work/stub/ignore-assignee" "$work/stub/edited" "$work/stub/posted" "$work/stub/deleted" "$work/stub/branch-looks" "$work/stub/workflow-reads" "$work/stub/slow" "$work/stub/lost-answer" "$work/stub/edits-left" "$work/stub/while-stopping" "$work/stub/before-look" "$work/stub/before-edit" "$work/stub/after-edit" "$work/stub/after-edit-refuse"; if [ "${3:-}" = fail ]; then : >"$work/stub/fail"; fi
}
# pushes <url<TAB>head repository<TAB>branch>: what the stub gh lists as the open PRs that reference issue 7;
# pushed_at <epoch|created_at>: when it says that branch was last pushed. refuse <pattern>: the calls GitHub refuses.
pushes() { printf '%s\n' "$1" >"$work/stub/pushes"; }
pushed_at() { printf '%s\n' "$1" >"$work/stub/pushed-at"; }
refuse() { printf '%s\n' "$1" >"$work/stub/refuse"; }
# ouro <clone> <session or ""> <args...>: runs the script in the clone, with the stub gh first on PATH and the clock at NOW.
ouro() {
  local clone=$1 sess=$2; shift 2
  (cd "$clone" && env -u OURO_SESSION ${sess:+"OURO_SESSION=$sess"} OURO_PR_NOW="$NOW" OURO_PR_REREAD_SECONDS=0 OURO_PR_MERGE_SECONDS=0 OURO_PR_MERGE_TRIES="${OURO_PR_MERGE_TRIES:-3}" OURO_WATCH_SECONDS=0 OURO_PR_MAIN=1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" bash "$script" "$@")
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
check "a fresh claim makes no permission request" lacks "/permission"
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
jq -n --arg old "$OLD_ISO" --arg recent "$RECENT_ISO" '[{activity_type: "push", timestamp: $recent, actor: {login: "ouro-merge-keeper[bot]"}}, {activity_type: "push", timestamp: $old, actor: {login: "alice"}}]' >"$work/stub/activity"
expect 0 "status when only the merge keeper pushed to the linked branch since" ouro "$work/c1/clone" "" status 7
check "the keeper's push keeps nobody's claim" outputs "lapsed session-a since $OLD_ISO"
rm "$work/stub/activity"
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
    {body:$says, created_at:$note, html_url:"https://example.test/note", author_association:$by, user:{login:(if $by == "NONE" or $by == "COLLABORATOR" then "mallory" else "alice" end)}}]' >"$work/stub/comments"
}
activity() { printf '%s %s\n' "$@" | jq -Rn '[inputs | split(" ") | {activity_type: .[0], timestamp: .[1]}]' >"$work/stub/activity"; }
tree=https://github.com/ourostack/example/tree
stub ""; link_note "$tree/lane/a" NONE; pushed_at "$RECENT|$RECENT_ISO"; refuse '/permission'
expect 0 "status with a branch linked by somebody who can't write here" ouro "$work/c1/clone" "" status 7
check "their link keeps nobody's claim live" outputs "lapsed session-a"
check "and costs no request" lacks "/activity"
check "nor a permission lookup" lacks "/permission"
stub ""; link_note "$tree/lane/a" COLLABORATOR; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status checks a read-only collaborator's link" ouro "$work/c1/clone" "" status 7
check "a collaborator without write access cannot renew the claim" outputs "lapsed session-a"
check "their branch activity is not requested" lacks "/activity"
stub ""; link_note "$tree/lane/a" MEMBER; pushed_at "$RECENT|$RECENT_ISO"
jq '.[1].author_association = "CONTRIBUTOR" | .[1].user.login = "arimendelow"' "$work/stub/comments" >"$work/stub/comment-new" && mv "$work/stub/comment-new" "$work/stub/comments"
expect 0 "status checks a writer whose association hides their access" ouro "$work/c1/clone" "" status 7
check "their branch push keeps the claim live" outputs "claimed session-a"
stub ""; link_note "$tree/lane/a" MEMBER; pushed_at "$RECENT|$RECENT_ISO"; refuse '/permission'
expect 1 "status does not assume write access when permissions cannot be read" ouro "$work/c1/clone" "" status 7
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
  jq -r --argjson i "$i" '.cases[$i].main // "main"' "$cases" >"$work/stub/default-branch"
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
rm -f "$work/stub/activity-by-ref" "$work/stub/refuse" "$work/stub/default-branch"
# A claim that is live anyway leaves its linked branches unread, so the time it gives may be too early, and it says so.
link_fresh() { link_note "$1" MEMBER; jq --arg at "$RECENT_ISO" '.[0].created_at = $at' "$work/stub/comments" >"$work/stub/fresh" && mv "$work/stub/fresh" "$work/stub/comments"; }
stub ""; link_fresh "$tree/lane/a"
expect 0 "status of a fresh claim with a linked branch" ouro "$work/c1/clone" "" status 7
check "the line is the same as ever" grep -qx "claimed session-a since $RECENT_ISO comment https://example.test/c1 last-activity $RECENT_ISO" "$work/out"
check "and it says the time may be too early" outputs "may have been active on #7 after $RECENT_ISO"
check "with no more requests" lacks "/activity"
for link in lane/a 'lane/a, tests next' "lane/a's tests" lane%2Fa lane/a/docs; do
  stub ""; link_fresh "$tree/$link"
  pushes $'https://github.com/ourostack/example/pull/4\tourostack/example\tlane/a'; pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "status of a fresh claim that links only its pull request's branch, as $link" ouro "$work/c1/clone" "" status 7
  check "its time is exact, because those pushes were read" lacks_out "may have been active"
  same "with one request, for the pull request" 1 "$(grep -c '/activity' "$work/stub/log")"
done
stub ""; link_fresh "$tree/lane/b"
pushes $'https://github.com/ourostack/example/pull/4\tourostack/example\tlane/a'; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status of a fresh claim that links another branch than its pull request's" ouro "$work/c1/clone" "" status 7
check "it says that one wasn't looked up" outputs "after $RECENT_ISO: not every linked branch was looked up."
stub ""; link_note "$tree/lane/x and $tree/lane/a"; pushed_at "$RECENT|$RECENT_ISO"; refuse 'refs/heads/lane/x -F'
expect 0 "status of an old claim with one linked branch that can't be read and one being pushed to" ouro "$work/c1/clone" "" status 7
check "it says only that a read failed" outputs "after $RECENT_ISO: a read failed."
stub ""; link_fresh "$tree/main/docs"
expect 0 "status of a fresh claim that links the default branch" ouro "$work/c1/clone" "" status 7
check "what it says is true of that link too" outputs "not every linked branch was looked up"
check "and it costs no request" lacks "default_branch"
stub ""; link_fresh "Tests next."
expect 0 "status of a fresh claim with no linked branch" ouro "$work/c1/clone" "" status 7
check "its time is exact" lacks_out "may have been active"
rm "$work/stub/comments"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev waits session-a "$OLD" "$((NOW+3600))" 2027-01-15T09:00:00Z https://example.test/c1; ev branch lane/a ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
expect 0 "status of an old claim that waits, with a linked branch" ouro "$work/c1/clone" "" status 7
check "the claim is live until then" outputs "claimed session-a since $OLD_ISO comment https://example.test/c1 last-activity 2027-01-15T09:00:00Z"
check "nobody is said to have been active after a time still to come" lacks_out "may have been active"
check "and its branch isn't looked up" lacks "/activity"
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
activity branch_deletion "$RECENT_ISO" push "$RECENT_ISO"
expect 0 "status with a linked branch pushed to and then deleted" ouro "$work/c1/clone" "" status 7
check "the push before it still counts" outputs "claimed session-a"
rm -f "$work/stub/comments" "$work/stub/activity"
linked() { ev branch lane/a ourostack/example "$1" L https://example.test/note; }
stub "$({ claim7 session-a "$((OLD-7000))" C1; linked "$((OLD-6000))"; ev claim session-a alice "$OLD" "$OLD_ISO" https://example.test/c2; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status after its session renewed a claim whose branch was linked before that" ouro "$work/c1/clone" "" status 7
check "the link still counts" outputs "claimed session-a since $OLD_ISO comment https://example.test/c2 last-activity $RECENT_ISO"
for next in takeover handed; do
  stub "$({ claim7 session-b "$((OLD-7000))" C1; linked "$((OLD-6000))"; ev "$next" session-a session-b "$OLD" "$OLD_ISO" https://example.test/c2; })"
  pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "status after a $next from the session whose branch was linked" ouro "$work/c1/clone" "" status 7
  check "the earlier holder's pushes don't keep the new claim live" outputs "lapsed session-a"
done
stub "$({ claim7 session-a "$((OLD-7000))" C1; linked "$((OLD-6000))"; ev release session-a alice "$((OLD-5000))" R1 https://example.test/r1; ev claim session-a alice "$OLD" "$OLD_ISO" https://example.test/c2; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status after its session released the issue and claimed it afresh" ouro "$work/c1/clone" "" status 7
check "a link from before the release doesn't count" outputs "lapsed session-a"
released7() { claim7 session-a "$((OLD-7000))" C1; linked "$((OLD-6000))"; ev release session-a alice "$((OLD-5000))" R1 https://example.test/r1; }
stub "$(released7)"
expect 0 "status of a released issue with a linked branch" ouro "$work/c1/clone" "" status 7
check "it's free" outputs "free released-by session-a at R1 comment https://example.test/r1"
check "with no request for the default branch" lacks "default_branch"
check "or for a push" lacks "/activity"
stub "$({ released7; ev claim session-b alice "$OLD" "$OLD_ISO" https://example.test/c2; ev branch lane/b ourostack/example "$((OLD+60))" L https://example.test/note; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status after another session claimed it and linked its own" ouro "$work/c1/clone" "" status 7
check "its link counts" outputs "claimed session-b"
same "and only its link is read" 1 "$(grep -c '/activity' "$work/stub/log")"
# A linked branch is no pull request, so finished work isn't said to be in one.
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev ready ourostack/example "" "$RECENT" 1111111111111111111111111111111111111111 https://example.test/ready; linked "$RECENT"; })"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "a takeover of finished work whose branch is linked" ouro "$work/c1/clone" session-b claim 7 --take-over "stopped" --from session-a
check "the finished work is named" outputs "1111111"
check "the branch isn't called open" lacks_out "it's open and"
check "nor on the issue" lacks "it's open and"
stub ""
expect 0 "a new claim" ouro "$work/c1/clone" session-b claim 7
check "asks for the branch's link" outputs "link it in a comment on the issue: $tree/<branch>"
# "Part of #n" says the pull request builds some of the issue: its pushes keep the claim live, and it closes nothing (#1045).
open_pull() { jq -nc --arg n "$1" --arg body "$2" '{html_url: ("https://github.com/ourostack/example/pull/" + $n), body: $body, head: {ref: "feature", repo: {full_name: "ourostack/example"}}}'; }
for says in "Part of #7." "Part of:#7" "Part$(printf '\t')of #7" "part of: ourostack/example#7" "Part of https://github.com/ourostack/example/issues/7, the first step."; do
  stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; open_pull 4 "$says" | jq -s . >"$work/stub/open-pulls"; pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "a push to a pull request that says $says" ouro "$work/c1/clone" "" status 7
  check "keeps the claim live" outputs "claimed session-a since $OLD_ISO"
done
for says in "Part of #70" "Apart of #7" "Part of ourostack/other#7"; do
  stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; open_pull 4 "$says" | jq -s . >"$work/stub/open-pulls"; pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "a push to a pull request that says $says" ouro "$work/c1/clone" "" status 7
  check "leaves the claim lapsed" outputs "lapsed session-a"
done
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
open_pull 4 "Fixes #7" | jq '[.head.repo.full_name = "visitor/example"]' >"$work/stub/open-pulls"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "status ignores a referencing pull request from a fork" ouro "$work/c1/clone" "" status 7
check "a passer-by's fork push does not renew the claim" outputs "lapsed session-a"
check "the fork's activity is not requested" lacks "repos/visitor/example/activity"
rm -f "$work/stub/open-pulls"
listed() { open_pull 4 "$2" | jq -s . >"$work/stub/open-pulls"; STUB_DIR="$work/stub" PATH="$work/bin:$PATH" lib open_pr_pushes ourostack/example "$1"; }
stub ""; pushed_at "$RECENT|$RECENT_ISO"
same "Part of #104 is no sign of life on #10" "" "$(listed 10 "Part of #104")"
same "and Part of #10 is one, which fixes nothing" "push|||$RECENT|$RECENT_ISO|https://github.com/ourostack/example/pull/4" "$(listed 10 "Part of #10")"
rm -f "$work/stub/open-pulls"
stub "$(claim7 session-a)" closed
expect 0 "status reports a closed issue" ouro "$work/c1/clone" "" status 7
check "the closed state comes first" outputs "closed ourostack/example#7"
stub "" open fail
expect 1 "status does not report free when the issue read fails" ouro "$work/c1/clone" "" status 7
check "the failed issue read is explained" outputs "could not read"
stub ""; refuse '/comments'
expect 1 "status does not report free when comments cannot be read" ouro "$work/c1/clone" "" status 7
check "the failed comments read is explained" outputs "could not read #7's comments"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; refuse '/pulls\?'
expect 1 "status refuses to call an unreadable claim lapsed" ouro "$work/c1/clone" "" status 7
check "the failed activity read is explained" outputs "could not read #7's claim activity"
stub "$(claim7 session-a)"; refuse '/pulls\?'
expect 0 "a fresh claim stands when its pushes cannot be read" ouro "$work/c1/clone" "" status 7
check "the fresh claim is still reported" outputs "claimed session-a since $RECENT_ISO"
stub "$({ claim7 session-a; ev release session-a alice "$RECENT" "$RECENT_ISO" https://example.test/release; })"; refuse '/pulls\?'
expect 0 "a released issue stays free when pushes cannot be read" ouro "$work/c1/clone" "" status 7
check "the release is still reported" outputs "free released-by session-a"
stub "$(claim7 session-a)"
expect 2 "a number alone needs a clone, and it says what to give" ouro "$work/nowhere" session-a claim 7
check "it asks for the link" outputs "give the issue's link: gh ouro-pr claim https://github.com/<owner>/<repo>/issues/7"
for link in https://github.com/ourostack/example/issues/7 ourostack/example#7 "https://github.com/ourostack/example/issues/7#issuecomment-1"; do
  expect 1 "a claim by $link reads that repository from any folder" ouro "$work/nowhere" session-b claim "$link"
  check "and finds who holds it" outputs "#7 is claimed by session-a"
done
expect 2 "a pull request's link is no issue" ouro "$work/nowhere" session-b claim https://github.com/ourostack/example/pull/7
unset GIT_CEILING_DIRECTORIES
expect 1 "claim refuses an issue another session holds" ouro "$work/c1/clone" session-b claim 7
check "the refusal names the claimant and when" outputs "#7 is claimed by session-a since 2027-01-15T07:50:00Z (https://example.test/c1). Coordinate with that session, have it run gh ouro-pr release 7, or, once you know it has stopped, take the issue over: gh ouro-pr claim https://github.com/ourostack/example/issues/7 --as session-b --take-over \"<reason>\" --from session-a."
check "the refused claim assigns and comments nothing" lacks "/assignees"
check "the refused claim comments nothing" lacks "--method POST repos/ourostack/example/issues/7/comments"
stub "" open
expect 2 "claim needs a session name" ouro "$work/c1/clone" "" claim 7
check "the missing name is said" outputs "claim needs a session name: set OURO_SESSION or pass --as <name>"
stub "$(claim7 session-a)"
expect 1 "--as overrides OURO_SESSION" ouro "$work/c1/clone" session-a claim 7 --as session-b
stub ""
expect 0 "claiming a free issue assigns the claimant and comments the marker" ouro "$work/c1/clone" session-b claim 7
check "the claimant is assigned to the issue" logged "--method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
check "the comment says so, with the hidden marker" logged "<!-- ouro-claim: session-b -->"
# A run cut off after its comment left an issue claimed that looked free (ourostack/desk#3843).
after_claim() { grep -A1 -F -- "<!-- ouro-claim: $1 -->" "$work/stub/log" | tail -n 1; }
same "it assigns in the very next call" "api --method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice --jq [.assignees[].login] | join(\",\")" "$(after_claim session-b)"
stub ""
{ claim7 session-a; second7 session-b; } >"$work/stub/after-comment"
expect 1 "of two sessions claiming together, the second stops" ouro "$work/c1/clone" session-b claim 7
check "it names the first" outputs "session-a claimed #7 first"
check "it releases nothing" lacks "ouro-claim-release"
# The second claim stayed on the page, so the issue looked like two sessions had it (#855).
same "the issue is left with the first claim alone" "$(claim7 session-a)" "$(cat "$work/stub/events")"
check "it says its claim is gone" outputs "so your claim was taken back."
check "the account both share stays assigned" lacks "--method DELETE repos/ourostack/example/issues/7/assignees"
stub ""; { ev claim session-a bob "$RECENT" "$RECENT_ISO" https://example.test/c1; second7 session-b; } >"$work/stub/events"
echo bob,alice >"$work/stub/assignees"
expect 1 "a dry run after a run cut off before it knew it came second" ouro "$work/c1/clone" session-b claim 7 --dry-run
check "it shows the unassignment" outputs "[dry-run] gh api --method DELETE repos/ourostack/example/issues/7/assignees"
expect 1 "claiming again after a run cut off before it knew it came second" ouro "$work/c1/clone" session-b claim 7
check "takes its own account off the issue" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
check "and says so" outputs "unassigned alice from #7."
same "before it deletes its claim, so a run cut off between them can finish" "assignees comments" "$(sed -n 's|.*--method DELETE repos/ourostack/example/issues/7/assignees.*|assignees|p;s|.*--method DELETE repos/ourostack/example/issues/comments/2.*|comments|p' "$work/stub/log" | tr '\n' ' ' | sed 's/ $//')"
stub ""; { ev claim session-a bob "$RECENT" "$RECENT_ISO" https://example.test/c1; second7 session-b; } >"$work/stub/events"; echo alice >"$work/stub/assignees"
expect 1 "claiming again when the holder isn't assigned" ouro "$work/c1/clone" session-b claim 7
check "leaves the only account on, so the issue doesn't look free" lacks "--method DELETE repos/ourostack/example/issues/7/assignees"
taken_over() { second7 session-b; ev by session-c carol "$NOW" now u3; ev takeover session-c session-b "$NOW" now u3; }
stub ""; taken_over >"$work/stub/after-comment"
expect 1 "a claim taken over before it's read back stops" ouro "$work/c1/clone" session-b claim 7
check "its account comes off" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub ""; taken_over >"$work/stub/events"; echo alice,carol >"$work/stub/assignees"
expect 1 "claiming again after a run cut off before it knew it was taken over" ouro "$work/c1/clone" session-b claim 7
check "takes its account off too" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub ""; { ev claim session-a bob "$RECENT" "$RECENT_ISO" https://example.test/c1; second7 session-b; } >"$work/stub/after-comment"
{ ev claim session-a bob "$RECENT" "$RECENT_ISO" https://example.test/c1; ev by session-d alice "$NOW" now u4; ev takeover session-d session-a "$NOW" now u4; } >"$work/stub/after-unassign"
expect 1 "a second claim stops while another session on its account takes the issue over" ouro "$work/c1/clone" session-b claim 7
check "that session's account goes back on" outputs "session-d has claimed #7, so it stays assigned to alice."
for before in "" alice; do
  stub ""; echo "$before" >"$work/stub/assignees"
  { ev claim session-a bob "$RECENT" "$RECENT_ISO" https://example.test/c1; second7 session-b; } >"$work/stub/after-comment"
  expect 1 "a claim that came second to another account's stops (assigned before: ${before:-nobody})" ouro "$work/c1/clone" session-b claim 7
  if [ -z "$before" ]; then check "its own account comes off the issue" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
  else check "an account assigned before it stays" lacks "--method DELETE repos/ourostack/example/issues/7/assignees"; fi
done
stub ""
{ claim7 session-a; second7 session-b 1; second7 session-b; } >"$work/stub/events"
expect 1 "a session that claimed twice and came second is refused" ouro "$work/c1/clone" session-b claim 7
same "both its claims go" "$(claim7 session-a)" "$(cat "$work/stub/events")"
stub ""; refuse 'comments/2 --silent'
{ claim7 session-a; second7 session-b; } >"$work/stub/after-comment"
expect 1 "a second claim that can't be deleted still stops" ouro "$work/c1/clone" session-b claim 7
check "it says the claim is still there, and where" outputs "your claim could not be taken back (https://example.test/7#issuecomment-2)"
check "it still names the first" outputs "session-a claimed #7 at the same moment"
rm "$work/stub/refuse"
expect 1 "claiming again is refused" ouro "$work/c1/clone" session-b claim 7
same "and deletes the claim that was left" "$(claim7 session-a)" "$(cat "$work/stub/events")"
stub ""; : >"$work/stub/edited"
{ claim7 session-a; second7 session-b; } >"$work/stub/after-comment"
expect 1 "a second claim that was edited still stops" ouro "$work/c1/clone" session-b claim 7
check "it isn't deleted, since it may hold notes" lacks "DELETE"
check "it says so" outputs "it was edited since (https://example.test/7#issuecomment-2)"
stub ""
{ second7 session-b; claim7 session-a; } >"$work/stub/after-comment"
expect 0 "and the first goes on" ouro "$work/c1/clone" session-b claim 7
stub ""
: >"$work/stub/after-comment"
expect 1 "a claim that can't be read back is not reported as made" ouro "$work/c1/clone" session-b claim 7
check "it says to claim again" outputs "could not read it back. Claim it again before you build."
stub "$(claim7 session-b)"
echo alice >"$work/stub/assignees"
expect 0 "a claim this session already holds is left alone" ouro "$work/c1/clone" session-b claim 7
check "it says until when" outputs "#7 is already claimed by session-b, until at least 09:50 UTC."
check "it assigns nobody" lacks "/assignees"
check "it adds no comment" lacks "POST repos/ourostack/example/issues/7/comments"
# Under a tenth of the shared API allowance left: one line says so, and the command carries on (#729).
stub ""; echo 1200 >"$work/stub/allowance"
expect 0 "claim works while little of the API allowance is left" ouro "$work/c1/clone" session-b claim 7
check "it says how much is left and until when" outputs "it has 1200 of 15000 API calls left until 12:58 UTC"
stub ""; echo 1500 >"$work/stub/allowance"
expect 0 "claim works with a tenth of the allowance left" ouro "$work/c1/clone" session-b claim 7
check "it says nothing about the allowance then" lacks_out "API calls left"
rm "$work/stub/allowance"
# Claiming works while GraphQL's allowance is used up, and says what was and wasn't done when GitHub refuses a step (#744).
graphql='^(api graphql|issue |pr |repo )'
git clone -q "$work/c1/origin.git" "$work/c9" && git -C "$work/c9" remote set-url origin https://github.com/ourostack/example.git
stub ""; refuse "$graphql"
expect 0 "claim works without GraphQL" ouro "$work/c9" session-b claim 7
check "the claim is posted" logged "<!-- ouro-claim: session-b -->"
stub "$(claim7 session-b)"; refuse "$graphql"
expect 0 "release works without GraphQL" ouro "$work/c9" session-b release 7
check "the release is posted" logged "<!-- ouro-claim-release: session-b -->"
stub "$(claim7 session-a)"; refuse "$graphql"
expect 0 "a takeover works without GraphQL" ouro "$work/c9" session-b claim 7 --take-over "stopped"
for origin in git@github.com:ourostack/example.git https://x-access-token:secret@github.com/ourostack/example ssh://git@github.com/ourostack/example.git ssh://git@ssh.github.com:443/ourostack/example.git; do
  git -C "$work/c9" remote set-url origin "$origin"
  stub ""; refuse "$graphql"
  expect 0 "it reads the repository from ${origin/secret@/...@}" ouro "$work/c9" session-b claim 7
done
stub ""; refuse 'POST .*/comments'
expect 1 "a refused claim comment fails" ouro "$work/c1/clone" session-b claim 7
check "it says nothing was claimed" outputs "GitHub refused the comment on #7, so nothing was claimed."
check "nobody is assigned to an issue that isn't claimed" lacks "issues/7/assignees"
stub ""; refuse 'POST .*/assignees'
expect 1 "a refused assignment fails" ouro "$work/c1/clone" session-b claim 7
check "it says the claim stands" outputs "#7 is claimed, but GitHub didn't assign it to alice. Run the same command again to finish."
stub ""; : >"$work/stub/ignore-assignee"
expect 1 "an assignment GitHub quietly ignores fails too" ouro "$work/c1/clone" session-b claim 7
stub ""; refuse '^api user '
expect 0 "a token with no user can still claim" ouro "$work/c1/clone" session-b claim 7
check "it says nobody is assigned" outputs "It isn't assigned, because GitHub gave no user for this token."
stub "$(claim7 session-b)"; echo bob >"$work/stub/assignees"
expect 0 "claiming again finishes the assignment" ouro "$work/c1/clone" session-b claim 7
check "it assigns" logged "issues/7/assignees"
check "it doesn't claim twice" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-b)"
expect 0 "a dry run of claiming again" ouro "$work/c1/clone" session-b claim 7 --dry-run
check "it shows the assignment that is missing" outputs "[dry-run] gh api --method POST repos/ourostack/example/issues/7/assignees"
stub "$(claim7 session-b)"; refuse 'POST .*/comments'
expect 1 "a refused release fails" ouro "$work/c1/clone" session-b release 7
check "it says it wasn't released" outputs "GitHub refused the comment on #7, so it was not released. Run the same command again."
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; refuse '/pulls[?]'
expect 1 "a claim that only looks lapsed because the pushes can't be read isn't taken" ouro "$work/c1/clone" session-b claim 7
check "it says who may still be on it" outputs "session-a claimed #7 at $OLD_ISO (https://example.test/c1) and may still be on it, so nothing was claimed."
stub "" closed
expect 2 "a closed issue has nothing to claim" ouro "$work/c1/clone" session-b claim 7
stub "$(claim7 session-b)"
expect 0 "release by the holder comments the release marker" ouro "$work/c1/clone" session-b release 7
check "the release marker is posted" logged "<!-- ouro-claim-release: session-b -->"
check "the release unassigns its own user" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
check "it says so" outputs "unassigned alice from #7."
check "it unassigns once the release is there" bash -c "grep -E 'DELETE .*/assignees|POST .*/comments' '$work/stub/log' | head -n 1 | grep -q POST"
stub "$(claim7 session-b)"; refuse 'DELETE .*/assignees'
expect 0 "a refused unassignment still releases" ouro "$work/c1/clone" session-b release 7
check "the claim is released" logged "<!-- ouro-claim-release: session-b -->"
check "it says how to unassign" outputs "GitHub didn't unassign alice, so #7 still looks taken. Run: gh issue edit https://github.com/ourostack/example/issues/7 --remove-assignee alice"
stub "$(claim7 session-b)"; : >"$work/stub/ignore-assignee"
expect 0 "an unassignment GitHub quietly ignores still releases" ouro "$work/c1/clone" session-b release 7
check "it says the user is still assigned" outputs "GitHub didn't unassign alice"
stub "$(claim7 session-b)"; refuse '^api user '
expect 0 "a token with no user can still release" ouro "$work/c1/clone" session-b release 7
check "it says how to unassign by hand" outputs "--remove-assignee <your user>"
# Two sessions that share a GitHub account: the claim that replaces a lapsed one keeps its assignee.
stub "$(claim7 session-b "$OLD" "$OLD_ISO")"; { claim7 session-b "$OLD" "$OLD_ISO"; ev claim session-a alice "$RECENT" "$RECENT_ISO" https://example.test/c2; } >"$work/stub/after-unassign"
expect 0 "a release while another session on the same account claims" ouro "$work/c1/clone" session-b release 7
check "it puts the account back" logged "--method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub "$(claim7 session-b)"; { claim7 session-b; ev by session-a alice "$RECENT" "$RECENT_ISO" u2; ev takeover session-a session-b "$RECENT" "$RECENT_ISO" u2; } >"$work/stub/after-unassign"
expect 0 "a release while another session on the same account takes the issue over" ouro "$work/c1/clone" session-b release 7
check "it puts the account back too" logged "--method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub ""; echo alice >"$work/stub/assignees"
expect 0 "a claim on an issue that already looked assigned" ouro "$work/c1/clone" session-b claim 7
check "it assigns after its claim, in case a release unassigned it since" logged "--method POST repos/ourostack/example/issues/7/assignees"
stub "$(claim7 session-b)"
expect 0 "a dry run of release" ouro "$work/c1/clone" session-b release 7 --dry-run
check "it shows the unassignment" outputs "DELETE repos/ourostack/example/issues/7/assignees"
check "it changes nothing" lacks "--method"
stub "$(claim7 session-b)"
expect 0 "unclaim is release: it needs no commits ahead and posts the release marker" ouro "$work/c1/clone" session-b unclaim 7
check "unclaim posts the release marker" logged "<!-- ouro-claim-release: session-b -->"
check "unclaim opens no pull request" lacks "pr create"
stub "$(claim7 session-a)"
expect 0 "release by another session does nothing" ouro "$work/c1/clone" session-b release 7
check "no comment is posted" lacks "--method POST repos/ourostack/example/issues/7/comments"
check "nobody is unassigned" lacks "--method DELETE"
stub "$(claim7 session-a)"
expect 0 "the holder hands a claim to a named session" ouro "$work/c1/clone" session-a release 7 --to session-b "the work is theirs"
check "the handover posts a takeover with its reason" logged "Taken over by session-b from session-a: the work is theirs"
check "the handover never releases or unassigns" bash -c "! grep -qE 'ouro-claim-release|--method DELETE .*assignees' '$work/stub/log'"
same "the recipient holds the claim" "session-b" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
stub "$(claim7 session-a)"
expect 1 "another session cannot hand over the claim" ouro "$work/c1/clone" session-b release 7 --to session-c "their work"
check "a non-holder changes nothing" lacks "--method POST"
stub "$(claim7 session-a)"
refuse 'api repos/ourostack/example/issues/7/comments'
expect 1 "unreadable comments prevent a handover" ouro "$work/c1/clone" session-a release 7 --to session-b "their work"
check "an unreadable claim is not changed" lacks "--method POST"
stub "$(claim7 session-a)"
refuse 'api repos/ourostack/example/issues/7 --jq'
expect 1 "an unreadable issue prevents a handover" ouro "$work/c1/clone" session-a release 7 --to session-b "their work"
same "the claim remains when the issue cannot be read" "session-a" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
stub "$(claim7 session-a)"
refuse 'POST repos/ourostack/example/issues/7/comments'
expect 1 "a refused handover leaves the original claim" ouro "$work/c1/clone" session-a release 7 --to session-b "their work"
same "the original holder remains" "session-a" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
check "a refused handover does not unassign" lacks "--method DELETE"
stub "$(claim7 session-a)"
refuse 'POST repos/ourostack/example/issues/7/assignees'
expect 1 "a refused assignment reports the transferred claim" ouro "$work/c1/clone" session-a release 7 --to session-b "their work"
same "the recipient still holds the claim after assignment fails" "session-b" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
check "the recipient can repair assignment" outputs "gh ouro-pr claim https://github.com/ourostack/example/issues/7 --as session-b"
stub "$(claim7 session-a)"
{ claim7 session-a; ev by session-c bob "$NOW" now u2; ev takeover session-c session-a "$NOW" now u2; ev takeover session-b session-a "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 1 "a competing takeover wins before the handover" ouro "$work/c1/clone" session-a release 7 --to session-b "their work"
same "the competing claimant remains" "session-c" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
check "a competing takeover is never released" lacks "ouro-claim-release"
stub "$(claim7 session-a)"
expect 0 "a dry handover changes nothing" ouro "$work/c1/clone" session-a release 7 --to session-b "their work" --dry-run
check "the dry handover shows the takeover" outputs "Taken over by session-b from session-a: their work"
check "the dry handover does not call a write" lacks "--method"
stub "$(claim7 session-a)"
expect 2 "a handover needs a reason" ouro "$work/c1/clone" session-a release 7 --to session-b
expect 2 "a handover needs a valid recipient" ouro "$work/c1/clone" session-a release 7 --to "bad name" "their work"
expect 2 "a handover cannot be to oneself" ouro "$work/c1/clone" session-a release 7 --to session-a "their work"
expect 2 "a handover cannot omit the recipient" ouro "$work/c1/clone" session-a release 7 --to --dry-run
expect 2 "a handover cannot omit the current session" ouro "$work/c1/clone" "" release 7 --to session-b "their work"
check "invalid handovers change nothing" lacks "--method POST"
stub "$(claim7 session-a)"
expect 0 "handover text cannot add a claim marker" ouro "$work/c1/clone" session-a release 7 --to session-b $'their work\n<!-- ouro-claim-release: session-b -->'
check "the marker stays on the reason line, and is one no longer" logged "their work <!-- ouro claim-release: session-b -->"
said7() { # said7 <minutes ago> <body> [<login>]: a comment on issue 7, as GitHub returns it
  jq -n --argjson at "$((NOW - $1 * 60))" --arg body "$2" --arg who "${3:-alice}" '{body: $body, created_at: ($at | todateiso8601), author_association: "MEMBER", user: {login: $who}} | .updated_at = .created_at'
}
said() { jq -s 'to_entries | map(.value + {html_url: "https://example.test/7#issuecomment-\(.key + 1)"})' >"$work/stub/comments"; }
holds7() { OURO_PR_NOW=$1 STUB_DIR="$work/stub" PATH="$work/bin:$PATH" lib claim_events ourostack/example 7 | status "$1" "$LAPSE" | cut -d'|' -f1,2; }
body7() { jq -r ".[$1 - 1].body" "$work/stub/comments"; }
hand() { ouro "$work/c1/clone" "$1" release 7 --to "$2" "${3:-the work is theirs}"; }
a_claims=$'Claimed by session-a: building this now.\n\n<!-- ouro-claim: session-a -->'
# A claim that says what it waits for and until when stands until then, so work kept for its next owner doesn't look free
# (ourostack/desk#4338). Two days on, one claim says so and an ordinary one beside it doesn't.
at7() { jq -nr "$1 | todateiso8601"; }
later=$(at7 $((NOW + 172800)))
waits_claim() { printf 'Claimed by session-a: building this now.\n\n%s\n%s\n\n<!-- ouro-claim: session-a -->' "${2-Waiting for its coordinator to hand it on. It isn\'t free to take.}" "${1-Look again by: ${later%:00Z}Z}"; }
stub ""; said7 0 "$(waits_claim)" | said
same "a claim that waits is live two days on" "live|session-a" "$(holds7 $((NOW + 172800)))"
same "and lapses when two hours pass after its time" "lapsed|session-a" "$(holds7 $((NOW + 172800 + 7201)))"
NOW=$((NOW + 90000)) expect 1 "nobody else can claim it meanwhile" ouro "$work/c1/clone" session-b claim 7
check "they hear until when it's kept" outputs "It waits until $later, and is kept until then."
check "and nothing is posted" lacks "--method POST"
stub ""; said7 0 "$a_claims" | said
same "an ordinary claim has lapsed by then" "lapsed|session-a" "$(holds7 $((NOW + 172800)))"
expect_waits() { stub ""; said7 0 "$2" "${4:-alice}" | said; same "$1" "$3|session-a" "$(holds7 $((NOW + 90000)))"; }
expect_waits "Blocked counts too" "$(waits_claim "Look again by: ${later%:00Z}Z" "Blocked: the key is its owner's to turn.")" live
expect_waits "a time alone keeps nothing" "$(waits_claim "Look again by: ${later%:00Z}Z" "Building the second half.")" lapsed
expect_waits "nor does a reason alone" "$(waits_claim "I'll look again soon.")" lapsed
expect_waits "nor a time that isn't one" "$(waits_claim "Look again by: 2027-13-45T99:99Z")" lapsed
expect_waits "nor an example in a code fence" "$(waits_claim $'```\nLook again by: '"${later%:00Z}Z"$'\n```')" lapsed
stub ""; { said7 0 "$a_claims"; said7 0 $'Waiting for its next owner.\nLook again by: '"${later%:00Z}Z"; } | said
same "nor another comment of the same writer" "lapsed|session-a" "$(holds7 $((NOW + 90000)))"
stub ""; said7 5 "$(waits_claim)" | said
expect 0 "a claim that waits is handed on" hand session-a session-b
check "with a comment of its own, since the wait was the old holder's" logged "Taken over by session-b from session-a: the work is theirs"
same "so the next one's claim is an ordinary one" "lapsed|session-b" "$(holds7 $((NOW + 7201)))"
# What counts is the whole time since the holder took the issue, so a wait on any of its claims there keeps it.
hour() { echo $((NOW + $1 * 3600)); }
posted() { # posted <hour> <hour of its last edit> <body> [<login>]
  jq -n --argjson at "$(hour "$1")" --argjson edited "$(hour "$2")" --arg body "$3" --arg who "${4:-alice}" '{body: $body, created_at: ($at | todateiso8601), updated_at: ($edited | todateiso8601), author_association: "MEMBER", user: {login: $who}}'
}
until_hour() { local at; at=$(at7 "$(hour "$1")"); waits_claim "Look again by: ${at%:00Z}Z"; }
marked() { printf '%s\n\n<!-- ouro-%s -->' "$1" "$2"; }
a_renews=$(marked "Claim renewed by session-a: still working on this." "claim: session-a")
b_claims=$(marked "Claimed by session-b: building this now." "claim: session-b")
a_releases=$(marked "Released by session-a." "claim-release: session-a")
stub ""; { posted 0 2 "$(until_hour 48)"; posted 1 1 "$a_renews"; } | said
same "a wait on the first claim still counts after a renewal" "live|session-a" "$(holds7 "$(hour 30)")"
same "and is over two hours after its time" "lapsed|session-a" "$(holds7 "$(hour 51)")"
stub ""; { posted 0 0 "$a_claims"; posted 1 1 "$a_renews"; } | said
same "without a wait a renewed claim lapses as before" "lapsed|session-a" "$(holds7 "$(hour 30)")"
stub ""; { posted 0 2 "$(until_hour 48)"; posted 1 1 "$a_releases"; posted 2 2 "$a_claims"; } | said
same "a wait from before a release keeps nothing" "lapsed|session-a" "$(holds7 "$(hour 30)")"
stub ""; { posted 0 26 "$(until_hour 72)"; posted 25 25 "$b_claims" bob; } | said
same "a wait written after a lapsed claim was replaced takes nothing back" "live|session-b" "$(holds7 "$(hour 26)")"
stub ""; { posted 0 0 "$(until_hour 72)"; posted 25 25 "$b_claims" bob; } | said
same "a claim written by hand still takes an old claim that waits" "live|session-b" "$(holds7 "$(hour 26)")"
stub ""; { posted 0 26 "$(until_hour 72)"; posted 1 1 "$b_claims" bob; } | said
same "a claim that came second to a live one stays second" "live|session-a" "$(holds7 "$(hour 26)")"
stub ""; { posted 0 26 "$(until_hour 72)"; posted 25 25 "$(marked "Taken over by session-b from session-a: it stopped." "claim: session-b")" bob; } | said
same "a takeover ends a wait" "live|session-b" "$(holds7 "$(hour 26)")"
stub ""; { posted 0 0 "$(until_hour 72)"; posted 25 25 "$a_releases"; } | said
same "and so does a release" "" "$(holds7 "$(hour 26)")"
stub ""; posted 0 0 "$a_claims" | said
NOW=$(hour 5) expect 0 "a lapsed claim is replaced" ouro "$work/c1/clone" session-b claim 7
# Going on with the work when a wait ends: renew, then take the wait out. The other way round it would lapse at once.
kept_day=$(at7 "$(hour 50)"); kept_day=${kept_day%T*}
stub ""; posted 0 0 "$(until_hour 48)" | said
NOW=$(hour 24) expect 0 "a claim that waits is claimed again" ouro "$work/c1/clone" session-a claim 7
check "it hears the day it's kept until" outputs "until $kept_day "
check "and that a wait keeps it" outputs "two hours after the time it says it waits until."
check "and nothing is posted then" lacks "--method POST repos/ourostack/example/issues/7/comments"
NOW=$(hour 48) expect 0 "its holder renews it as the work goes on" ouro "$work/c1/clone" session-a claim 7 --renew
check "which posts a renewal though the wait still runs" logged "Claim renewed by session-a: still working on this."
stub ""; { posted 0 48 "$a_claims"; posted 48 48 "$a_renews"; } | said
same "so it's live once the wait is out" "live|session-a" "$(holds7 "$(hour 49)")"
same "for two hours, like any other" "lapsed|session-a" "$(holds7 "$(hour 51)")"
stub ""; posted 0 0 "$(until_hour 48)" | said
NOW=$((NOW + 600)) expect 0 "a renewal just after the claim" ouro "$work/c1/clone" session-a claim 7 --renew
check "posts nothing, as the claim stands without its wait" lacks "--method POST repos/ourostack/example/issues/7/comments"
check "and gives the day too" outputs "$kept_day "
# The same lines count here and in the board (claimWait in tools/pr-clock/red-owner.mjs).
while IFS='~' read -r what when expected; do
  expect_waits "$what" "$(waits_claim "$when")" "$expected"
done <<'EOF'
a day February doesn't have keeps nothing~Look again by: 2027-02-30T10:00Z~lapsed
nor one April doesn't have~Look again by: 2027-04-31T10:00Z~lapsed
nor hour 24~Look again by: 2027-04-30T24:00Z~lapsed
a time indented by three spaces counts~   Look again by: 2027-04-30T10:00Z~live
one indented as code doesn't~    Look again by: 2027-04-30T10:00Z~lapsed
EOF
cr=$(printf '\r')
expect_waits "a Windows line ending is fine" "$(waits_claim "Look again by: 2027-04-30T10:00Z$cr")" live
expect_waits "a reason that's indented is no line of its own" "$(waits_claim "Look again by: 2027-04-30T10:00Z" "  Waiting for its coordinator.")" lapsed
# Older versions handed a claim on by editing it (#963), and those still count.
handed=$(printf 'Claimed by session-b: building this now.\n\nHanded on by session-a at %s: yours\n\n<!-- ouro-claim: session-b -->' "$(at7 $((NOW - 120)))")
stub ""; said7 40 "$handed" | jq --argjson now "$NOW" '.updated_at = ($now - 120 | todateiso8601)' | said
same "a claim handed on by editing lasts two hours from then" "live|session-b" "$(holds7 $((NOW + 7080)))"
same "and no longer" "lapsed|session-b" "$(holds7 $((NOW + 7081)))"
expect 0 "it can be handed on" hand session-b session-c
same "and the third one has it" "live|session-c" "$(holds7 "$NOW")"
# A branch named in a hand-on's reason is the new holder's, whether the hand-on edits the claim or posts one (#1102).
later7() { # later7 <branch pushed to>: status two and a half hours on, ten minutes after a push to that branch alone
  jq -n --arg ref "$1" --arg at "$(at7 $((NOW + 8400)))" '{($ref): [{activity_type: "push", timestamp: $at}]}' >"$work/stub/activity-by-ref"
  : >"$work/stub/log"
  (NOW=$((NOW + 9000)); ouro "$work/c1/clone" "" status 7 2>/dev/null | cut -d' ' -f1,2)
}
for ago in 30 70; do
  stub ""; said7 "$ago" "$a_claims" | said
  expect 0 "a claim $ago minutes old is handed on with its branch" hand session-a session-b "the work is on $tree/lane/a"
  same "a push to that branch keeps it" "claimed session-b" "$(later7 lane/a)"
  same "a push to another doesn't" "lapsed session-b" "$(later7 lane/x)"
  NOW=$((NOW + 60))
  expect 0 "it's handed on again with another branch" hand session-b session-c "now on $tree/lane/c"
  same "that branch keeps it now" "claimed session-c" "$(later7 lane/c)"
  same "and the earlier one doesn't" "lapsed session-c" "$(later7 lane/a)"
  NOW=$((NOW - 60)); stub ""; said7 "$ago" "$a_claims" | said
  expect 0 "a claim $ago minutes old is handed on to one who renews it" hand session-a session-b "the work is on $tree/lane/a"
  NOW=$((NOW + 7260)); rm -f "$work/stub/activity-by-ref"
  expect 0 "it renews" ouro "$work/c1/clone" session-b claim 7
  same "the branch still keeps it" "claimed session-b" "$(later7 lane/a)"
  NOW=$((NOW - 7260)); stub ""
  said7 "$ago" "$(printf 'Claimed by session-a: building this on %s/lane/a.\n\n<!-- ouro-claim: session-a -->' "$tree")" | said
  expect 0 "a claim $ago minutes old that links its own branch is handed on" hand session-a session-b
  same "that branch doesn't keep the next one's claim" "lapsed session-b" "$(later7 lane/a)"
  check "and isn't read" lacks "/activity"
done
rm -f "$work/stub/activity-by-ref" "$work/stub/comments"
# A hand-out claims an issue before it has a worker, so its claim says nobody has started until the worker claims it (#1179).
not_begun="being handed to a worker, which has yet to say it has started."
take_it="Once nobody has started for half an hour, whoever can start now can take this issue, without asking: \`gh ouro-pr claim https://github.com/ourostack/example/issues/7 --as <your name>\`"
run_claims=$'Claimed by session-a: '"$not_begun"$'\n\n'"$take_it"$'\n\n<!-- ouro-claim: session-a -->'
b_takes=$'Taken over by session-b from session-a: it is yours\n\n<!-- ouro-claim: session-b -->'
b_is_given=$'Taken over by session-b from session-a: it is yours\n\nB'"${not_begun#b}"$'\n\n<!-- ouro-claim: session-b -->'
handed_on=$(printf 'Claimed by session-b: %s\n\nHanded on by session-a at %s: yours\n\n<!-- ouro-claim: session-b -->' "$not_begun" "$(jq -nr "$NOW | todateiso8601")")
posts7="--method POST repos/ourostack/example/issues/7/comments"
newest7() { jq -r '.[-1].body' "$work/stub/comments"; }
stub ""; echo '[]' >"$work/stub/comments"
expect 0 "a run claims an issue to hand it out" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "the claim says so, and by which run, with the usual marker" "$run_claims" "$(newest7)"
check "the run hears what its worker has to run" outputs "claim https://github.com/ourostack/example/issues/7 --as session-a"
expect 1 "another run can't claim it then" ouro "$work/c1/clone" session-b claim 7 --handing-out
expect 0 "the run can ask twice" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "which changes nothing" "$run_claims" "$(newest7)"
expect 0 "a dry claim by its worker" ouro "$work/c1/clone" session-a claim 7 --dry-run
same "changes nothing either" "$run_claims" "$(newest7)"
stub ""; echo '[]' >"$work/stub/comments"; : >"$work/stub/status-pull"
expect 0 "a run claims a pull request to hand it out" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "its claim doesn't offer it, because taking one needs --take-over" $'Claimed by session-a: '"$not_begun"$'\n\n<!-- ouro-claim: session-a -->' "$(newest7)"
rm "$work/stub/status-pull"
begins() { # begins <name> <the claim it posts> <option, or ""> <until when it's live>, with the comments on standard input
  stub ""; said
  expect 0 "$1" ouro "$work/c1/clone" session-a claim 7 ${3:+"$3"} ${5:+"$5"}
  same "posts what is true" "$2" "$(newest7)"
  same "and holds the issue from then" "live|session-a" "$(holds7 "$4")"
}
overlaps() { # overlaps <after-read or before-post>: what another run left on standard input, as comments
  jq -s 'to_entries | map(.value + {html_url: "https://example.test/7#issuecomment-\(.key + 1)"})' >"$work/stub/$1"
}
# Its worker can wait hours for room on a Mac, so whoever can start takes it, and the start in line then lets go (arimendelow/desk#891).
b_starts=$'Taken over by session-b from session-a: nobody had started on it\n\n<!-- ouro-tell: session-a -->\n<!-- ouro-claim: session-b -->'
taken() { # taken <exit> <who holds it then> <name> [<option>], with the comments on standard input
  stub ""; said
  expect "$1" "$3" ouro "$work/c1/clone" session-b claim 7 ${4:+"$4"}
  same "so it's then with $2" "live|$2" "$(holds7 "$NOW")"
}
taken 0 session-b "an issue nobody started on goes to who can start" < <(said7 40 "$run_claims")
same "in a claim that says so" "$b_starts" "$(newest7)"
expect 1 "and the worker it waited for is refused it" ouro "$work/c1/clone" session-a claim 7
taken 0 session-b "a renewal for a worker still in line doesn't start that half hour again" < <(said7 100 "$run_claims"; said7 5 "$run_claims")
taken 0 session-b "one handed on 40 minutes ago is no different" < <(said7 50 "${a_claims//session-a/session-c}"; said7 40 "$(sed 's/session-a/session-c/g; s/session-b/session-a/g' <<<"$b_is_given")")
taken 1 session-a "one handed out minutes ago stays with its worker" < <(said7 5 "$run_claims")
taken 1 session-a "one whose worker claimed it stays with it" < <(said7 50 "$run_claims"; said7 40 "$a_claims")
taken 1 session-a "one somebody else would only hand out stays too" --handing-out < <(said7 40 "$run_claims")
taken 1 session-a "one that waits for something stays too" < <(said7 40 "Claimed by session-a: $not_begun"$'\n\nWaiting on a decision.\nLook again by: '"$(at7 "$(hour 25)" | sed 's/:00Z$/Z/')"$'\n\n<!-- ouro-claim: session-a -->')
: >"$work/stub/status-pull"
taken 1 session-a "a pull request's stays, for a cloud agent may be on it" < <(said7 40 "$run_claims")
rm "$work/stub/status-pull"
# A worker who never claims shows only in its push, also once a renewal came after it.
for push in read unread; do
  stub ""; { said7 50 "$run_claims"; said7 10 "$run_claims"; } | said
  open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 2400))|$(at7 $((NOW - 2400)))"
  [ "$push" != unread ] || refuse "example/activity"
  expect 1 "one whose worker may have pushed stays with it" ouro "$work/c1/clone" session-b claim 7
  same "with nothing posted" 2 "$(jq length "$work/stub/comments")"
done
rm "$work/stub/open-pulls"
# Or in a push to the branch linked on the issue. One last pushed before the hand-out is what the worker is to build on, so it settles nothing.
for push in 40 unread 90; do
  stub ""; { said7 50 "$run_claims"; said7 45 "Its branch: $tree/lane/a"; } | said
  jq -n --arg at "$(at7 $((NOW - ${push/unread/40} * 60)))" '{"lane/a": [{activity_type: "push", timestamp: $at}]}' >"$work/stub/activity-by-ref"
  [ "$push" != unread ] || refuse "example/activity"
  if [ "$push" = 90 ]; then want=0 posts=3; else want=1 posts=2; fi
  expect "$want" "one with a linked branch asks for its last push ($push)" ouro "$work/c1/clone" session-b claim 7
  same "and is taken only when that's older than the hand-out" "$posts" "$(jq length "$work/stub/comments")"
done
rm "$work/stub/activity-by-ref"
# A push can land after a run read a claim as lapsed, or its worker as not started, and before the run claims. Once its claim is there,
# nobody can tell that the push came first, so the run looks again just before it claims (#1428). Pushes that leave a branch on the
# commit it had show only in its activity, and count the same.
meanwhile() { # meanwhile <what>: a script that does it at the second list of comments, the look just before the claim
  printf 'echo $(($(cat "$STUB_DIR/lists" 2>/dev/null || echo 0) + 1)) >"$STUB_DIR/lists"; [ "$(cat "$STUB_DIR/lists")" != 2 ] || %s\n' "$1" >"$work/stub/on-list"
}
pushes_meanwhile() { # pushes_meanwhile <kind of push>: one to every branch, just now
  jq -n --arg kind "$1" --arg at "$(at7 "$NOW")" '[{activity_type: $kind, timestamp: $at}]' >"$work/stub/later-activity"
  meanwhile 'mv "$STUB_DIR/later-activity" "$STUB_DIR/activity"'
}
for where in pull branch; do
  for push in push force_push none; do
    stub ""; rm -f "$work/stub/activity" "$work/stub/open-pulls" "$work/stub/on-list" "$work/stub/lists" "$work/stub/fresh-activity"
    if [ "$where" = pull ]; then said7 150 "$a_claims" | said; open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"
    else { said7 150 "$a_claims"; said7 149 "Its branch: $tree/lane/a"; } | said; fi
    pushed_at "$((NOW - 8000))|$(at7 $((NOW - 8000)))"
    if [ "$push" = none ]; then
      expect 0 "a lapsed claim with no push since, on its $where, is replaced" ouro "$work/c1/clone" session-b claim 7
      # A link may name lane/a or lane, so both are looked up.
      # It looks just before the claim and once after, and no more (#1458).
      same "after looking at its pushes twice more" "$([ "$where" = pull ] && echo 3 || echo 6)" "$(grep -c '/activity' "$work/stub/log")"
      same "and keeps its claim" "$([ "$where" = pull ] && echo 2 || echo 3)" "$(jq length "$work/stub/comments")"
      # A gh that keeps answers for a minute would give the second look the first one's.
      same "each time asking GitHub" "asked within 1s" "$(sort -u "$work/stub/fresh-activity")"
    else
      pushes_meanwhile "$push"
      expect 1 "a lapsed claim whose $where gets a $push while another run claims it isn't replaced" ouro "$work/c1/clone" session-b claim 7
      same "with nothing posted" "$([ "$where" = pull ] && echo 1 || echo 2)" "$(jq length "$work/stub/comments")"
      check "it says why" outputs "session-a's claim on #7 is live again: it has been active since this run found it lapsed, so nothing was claimed."
    fi
  done
done
stub ""; rm -f "$work/stub/activity" "$work/stub/lists"; said7 50 "$run_claims" | said
open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 3600))|$(at7 $((NOW - 3600)))"; pushes_meanwhile force_push
expect 1 "one whose worker pushes while another run takes it stays with it" ouro "$work/c1/clone" session-b claim 7
same "with nothing posted" 1 "$(jq length "$work/stub/comments")"
check "it says why" outputs "session-a's worker may have started on #7 since this run looked, so it was not taken over."
stub ""; rm -f "$work/stub/activity" "$work/stub/lists"; said7 150 "$a_claims" | said
open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 8000))|$(at7 $((NOW - 8000)))"; meanwhile 'echo example/activity >"$STUB_DIR/refuse"'
expect 1 "a lapsed claim whose pushes can't be read again isn't replaced" ouro "$work/c1/clone" session-b claim 7
same "with nothing posted" 1 "$(jq length "$work/stub/comments")"
check "it says so" outputs "could not read #7 just before claiming it, so nothing was claimed."
# GitHub can show such a push only after that last look and before it takes the claim. The run looks once more after, and takes its claim back
# then, or nobody could tell later that the push came first (#1458).
pushes_while_posting() { # pushes_while_posting <kind of push>: one to every branch, just before GitHub takes the claim
  jq -n --arg kind "$1" --arg at "$(at7 "$NOW")" '[{activity_type: $kind, timestamp: $at}]' >"$work/stub/later-activity"
  echo 'mv "$STUB_DIR/later-activity" "$STUB_DIR/activity"' >"$work/stub/on-post"
}
for where in pull branch; do
  for push in push force_push; do
    stub ""; rm -f "$work/stub/activity" "$work/stub/open-pulls" "$work/stub/on-list" "$work/stub/lists" "$work/stub/on-post"
    if [ "$where" = pull ]; then said7 150 "$a_claims" | said; open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"
    else { said7 150 "$a_claims"; said7 149 "Its branch: $tree/lane/a"; } | said; fi
    pushed_at "$((NOW - 8000))|$(at7 $((NOW - 8000)))"; pushes_while_posting "$push"
    expect 1 "a lapsed claim whose $where gets a $push that shows as GitHub takes another run's claim isn't replaced" ouro "$work/c1/clone" session-b claim 7
    same "the claim is taken back" "$([ "$where" = pull ] && echo 1 || echo 2)" "$(jq length "$work/stub/comments")"
    check "it says why, and who has it" outputs "session-a's claim on #7 is live again: it has been active since this run found it lapsed, so your claim was taken back, and session-a still has it."
  done
done
stub ""; rm -f "$work/stub/activity" "$work/stub/lists" "$work/stub/on-list"; said7 50 "$run_claims" | said
open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 3600))|$(at7 $((NOW - 3600)))"; pushes_while_posting force_push
expect 1 "one whose worker's push shows as GitHub takes the takeover stays with it" ouro "$work/c1/clone" session-b claim 7
same "the takeover is taken back" 1 "$(jq length "$work/stub/comments")"
check "it says why" outputs "session-a's worker may have started on #7 since this run looked, so your claim was taken back, and session-a still has it."
# Taking it back leaves the assignees as they were before the claim (#1487). Most agents share one account, so the holder's is usually
# this run's too: it claimed without being assigned, and an assignment left behind looks like somebody else's once its claim is gone.
for before in "alice|" "alice|alice" "bob|" "bob|alice"; do
  by=${before%%|*} had=${before#*|}
  stub ""; rm -f "$work/stub/activity" "$work/stub/lists" "$work/stub/on-list"; said7 50 "$run_claims" "$by" | said
  [ -z "$had" ] || echo "$had" >"$work/stub/assignees"
  open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 3600))|$(at7 $((NOW - 3600)))"; pushes_while_posting force_push
  expect 1 "a takeover from $by's claim, with ${had:-nobody} assigned, is taken back" ouro "$work/c1/clone" session-b claim 7
  if [ -z "$had" ]; then
    same "and the issue is left unassigned, as it was" "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice" "$(grep -oE -- '--method (POST|DELETE) repos/ourostack/example/issues/7/assignees -f assignees\[\]=[a-z]+' "$work/stub/log" | tail -n 1)"
  else check "and the account assigned before stays" lacks "--method DELETE repos/ourostack/example/issues/7/assignees"; fi
done
stub ""; rm -f "$work/stub/activity" "$work/stub/lists" "$work/stub/on-list"; said7 150 "$a_claims" | said
open_pull 4 "Fixes #7" | jq -s . >"$work/stub/open-pulls"; pushed_at "$((NOW - 8000))|$(at7 $((NOW - 8000)))"; echo 'echo example/activity >"$STUB_DIR/refuse"' >"$work/stub/on-post"
expect 1 "a lapsed claim whose pushes can't be read once it's taken isn't replaced" ouro "$work/c1/clone" session-b claim 7
same "the claim is taken back" 1 "$(jq length "$work/stub/comments")"
check "it says so" outputs "could not read session-a's pushes to #7 again after claiming it, so your claim was taken back, and session-a still has it."
rm -f "$work/stub/open-pulls" "$work/stub/activity" "$work/stub/later-activity" "$work/stub/on-list" "$work/stub/lists" "$work/stub/refuse" "$work/stub/on-post" "$work/stub/on-post-now"
for late in "$(said7 0 "$a_claims")" "$(said7 1 $'Stopped.\n\n<!-- ouro-claim-release: session-a -->'; said7 0 "$run_claims")"; do
  stub ""; said7 40 "$run_claims" | said; { said7 40 "$run_claims"; printf '%s\n' "$late"; } | overlaps after-read
  expect 1 "one that's started or handed out anew in the same moment stays" ouro "$work/c1/clone" session-b claim 7
  check "it says who may have it" outputs "session-a still has #7: they claimed it again"
done
stub ""; said7 40 "$run_claims" | said; cp "$work/stub/comments" "$work/before"
expect 0 "a dry run of that" ouro "$work/c1/clone" session-b claim 7 --dry-run
same "changes nothing" "$(cat "$work/before")" "$(cat "$work/stub/comments")"
begins "its worker's first claim, minutes later," "$a_claims" "" $((NOW + 7200)) < <(said7 5 "$run_claims")
expect 0 "a late retry by the run" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "doesn't take that back" "$a_claims" "$(newest7)"
check "and says what to do if that worker is gone" outputs "If nobody is building it any more, release it and claim it again."
begins "a first claim that renews" "$a_claims" --renew $((NOW + 7200)) < <(said7 5 "$run_claims")
begins "a first claim that renews in the last hour" "$a_claims" --renew $((NOW + 7200)) < <(said7 70 "$run_claims")
begins "a first claim after a lapse" "$a_claims" "" $((NOW + 7200)) < <(said7 130 "$run_claims")
begins "a first claim on one that waits" "$a_claims" "" "$(hour 26)" < <(said7 5 "Claimed by session-a: $not_begun"$'\n\nWaiting on a decision.\nLook again by: '"$(at7 "$(hour 25)" | sed 's/:00Z$/Z/')"$'\n\n<!-- ouro-claim: session-a -->')
begins "a run still looking after two hours" "$run_claims" --handing-out $((NOW + 7200)) < <(said7 130 "$run_claims")
begins "a run that renews for a worker still to start" "$run_claims" --handing-out $((NOW + 7200)) --renew < <(said7 70 "$run_claims")
begins "a run that renews for a worker that has started" "$a_renews" --handing-out $((NOW + 7200)) --renew < <(said7 70 "$a_claims")
stub ""; said7 5 "$run_claims" | said; refuse "$posts7"
expect 0 "a first claim GitHub refuses is still the worker's" ouro "$work/c1/clone" session-a claim 7
check "and says so" outputs "#7 is session-a's all the same"
check "and it's assigned" logged "--method POST repos/ourostack/example/issues/7/assignees"
# A cloud agent has started by the time it's handed the issue, and never claims.
handed_started() { ouro "$work/c1/clone" session-a release 7 --to session-b --building "a cloud agent is building it"; }
stub ""; said7 5 "$run_claims" | said
expect 0 "a run hands it to one that has started" handed_started
check "says nothing of a worker to come" bash -c "! jq -r '.[-1].body' '$work/stub/comments' | grep -q 'has yet to say it has started'"
same "and no longer offers the issue to others" 0 "$(newest7 | grep -c 'can take this issue')"
same "and holds the issue for it" "live|session-b" "$(holds7 "$NOW")"
stub ""; said7 5 "$b_is_given" | jq '.body |= gsub("session-b"; "session-x") | .body |= gsub("session-a"; "session-b") | .body |= gsub("session-x"; "session-a")' | said
expect 0 "and one the run had taken over" handed_started
check "loses the words that nobody has started" bash -c "! jq -r '.[-1].body' '$work/stub/comments' | grep -q 'has yet to say it has started'"
expect 2 "--building goes with release only" ouro "$work/c1/clone" session-a claim 7 --building
stub ""; said7 5 "$run_claims" | said
expect 2 "and only with --to" ouro "$work/c1/clone" session-a release 7 --building "a cloud agent is building it"
same "so the issue stays claimed" "live|session-a" "$(holds7 "$NOW")"
# Handed on, nobody has started again.
stub ""; said7 5 "$run_claims" | said
expect 0 "the run hands it to a worker with a name of its own" hand session-a session-b
same "and nobody has started yet" "B${not_begun#b}" "$(newest7 | sed -n 3p)"
same "so whoever can start is still told how to take it" "$take_it" "$(newest7 | sed -n 5p)"
NOW=$((NOW + 60)) expect 0 "that worker claims it" ouro "$work/c1/clone" session-b claim 7
same "and its claim says so" "$b_claims" "$(newest7)"
NOW=$((NOW + 120)) expect 0 "it's handed on once more" hand session-b session-c
same "and nobody has started again" "B${not_begun#b}" "$(newest7 | sed -n 3p)"
same "with its new worker holding it" "live|session-c" "$(holds7 $((NOW + 120)))"
stub ""; said7 5 "$a_claims" | said
expect 0 "a run takes an issue over to hand it out" ouro "$work/c1/clone" session-b claim 7 --handing-out --take-over "its Mac is cut off" --from session-a
same "which says nobody has started" "B${not_begun#b}" "$(newest7 | sed -n 3p)"
stub ""; said7 5 "$a_claims" | said
expect 0 "a dry hand-on" ouro "$work/c1/clone" session-a release 7 --to session-b "why" --dry-run
check "says nothing of a worker that has it" bash -c "! grep -q 'have it run this' '$work/out'"
# What a run is told to run when GitHub doesn't assign the issue never says somebody is building it.
finishes() { # finishes <name> <ouro's words for it>..., with the comments on standard input
  local name=$1 before told; shift
  stub ""; said; : >"$work/stub/ignore-assignee"
  expect 1 "$name isn't assigned" ouro "$work/c1/clone" "$@"
  told=$(sed -n 's/.*Run gh ouro-pr \(claim .*\) to finish.*/\1/p' "$work/out"); before=$(newest7); rm "$work/stub/ignore-assignee"
  # shellcheck disable=SC2086 # its words
  expect 0 "and the command it's told finishes that" ouro "$work/c1/clone" "" $told
  same "with nothing changed in the claim" "$before" "$(newest7)"
  expect 0 "until the worker claims it" ouro "$work/c1/clone" session-b claim 7
  same "which says it's building" "$b_claims" "$(newest7)"
}
finishes "an issue handed on" session-a release 7 --to session-b yours < <(said7 70 "$a_claims")
finishes "an issue taken over to hand out" session-b claim 7 --handing-out --take-over "it stopped" --from session-a < <(said7 5 "$a_claims")
# A run and its worker often claim, hand on and take over at the same moment.
stub ""; said7 5 "$run_claims" | said
said7 5 "$handed_on" | jq --argjson now "$NOW" '.updated_at = ($now | todateiso8601)' | overlaps before-post
expect 1 "a first claim just after the issue was handed on" ouro "$work/c1/clone" session-a claim 7
check "hears who has it" outputs "session-b"
same "and doesn't undo that" "live|session-b" "$(holds7 "$NOW")"
same "nor its words" "$handed_on" "$(body7 1)"
stub ""; echo '[]' >"$work/stub/comments"; said7 0 "$a_claims" | overlaps before-post
expect 0 "a run whose claim lands after its worker's" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "says it's being built" "$a_claims" "$(newest7)"
stub ""; said7 5 "$a_claims" | said; { said7 5 "$a_claims"; said7 0 "$b_takes"; } | overlaps before-post
expect 0 "a run that takes over after its worker did" ouro "$work/c1/clone" session-b claim 7 --handing-out --take-over "it is yours" --from session-a
same "says so too" "$b_claims" "$(newest7)"
stub ""; said7 70 "$a_claims" | said; { said7 70 "$a_claims"; said7 0 "$b_takes"; } | overlaps before-post
expect 0 "and so does a hand-on in a comment" hand session-a session-b
same "with the worker's claim last" "$b_claims" "$(newest7)"
stub ""; said7 5 "$a_claims" | said; { said7 5 "$a_claims"; said7 0 "$b_is_given"; } | overlaps after-read
expect 0 "a worker that takes over after its run did" ouro "$work/c1/clone" session-b claim 7 --take-over "it is mine" --from session-a
same "says it has started" "$b_claims" "$(newest7)"
check "with no second takeover" lacks "Taken over by session-b from"
stub ""; said7 70 "$a_claims" | said; { said7 70 "$a_claims"; said7 0 "$b_takes"; } | overlaps after-read
expect 0 "a hand-on to one that has just taken it over" hand session-a session-b
check "posts nothing" lacks "$posts7"
# The run was cut off before it could put that right, so whatever runs next does.
begins "a run that asks again once its worker has claimed" "$a_claims" --handing-out $((NOW + 7200)) < <(said7 6 "$a_claims"; said7 5 "$run_claims")
begins "a run that renews then" "$a_renews" --handing-out $((NOW + 7200)) --renew < <(said7 71 "$a_claims"; said7 70 "$run_claims")
stub ""; echo '[]' >"$work/stub/comments"; { said7 1 "$a_claims"; said7 0 "$a_releases"; } | overlaps before-post
expect 0 "a run whose worker claimed and let go meanwhile" ouro "$work/c1/clone" session-a claim 7 --handing-out
same "doesn't say it's being built" "$run_claims" "$(newest7)"
stub ""; { said7 5 "$a_claims"; said7 4 "$b_is_given"; } | said
expect 0 "a worker told to take over what its run took over for it" ouro "$work/c1/clone" session-b claim 7 --take-over "it is mine" --from session-a
same "says it has started" "$b_claims" "$(newest7)"
stub ""; { said7 5 "$a_claims"; said7 4 "$b_is_given"; } | said
expect 1 "but one that's in neither's name" ouro "$work/c1/clone" session-c claim 7 --take-over "it is mine" --from session-a
check "takes nothing" lacks "$posts7"
stub ""; said7 5 "$a_claims" | said
expect 0 "a hand-on whose reason quotes those words" hand session-a session-b "its claim said: b${not_begun#b}"
same "still says that nobody has started" "B${not_begun#b}" "$(newest7 | sed -n 3p)"
# The issue is still its holder's when GitHub refuses the comment that puts the words right.
keeps() { # keeps <name> <ouro's words for it>..., with the comments on standard input
  local name=$1; shift
  stub ""; said; refuse "$posts7"
  expect 0 "$name" ouro "$work/c1/clone" "$@"
  check "and hears whose the issue is" outputs "all the same"
}
keeps "a run that asks again while GitHub refuses comments" session-a claim 7 --handing-out < <(said7 6 "$a_claims"; said7 5 "$run_claims")
keeps "a worker whose run has just taken it over for it" session-b claim 7 --take-over "it is mine" --from session-a < <(said7 5 "$a_claims"; said7 4 "$b_is_given")
# The session let go before that comment landed. The stub goes on listing what was deleted, as GitHub can for a moment.
stub ""; said7 5 "$run_claims" | said; { said7 5 "$run_claims"; said7 0 "$a_releases"; } | overlaps before-post
expect 1 "a first claim just after its run let the issue go" ouro "$work/c1/clone" session-a claim 7 --renew
check "says that nobody holds it" outputs "Nobody holds it now"
check "and never to go on" lacks_out "all the same"
# Callers take these words for somebody else's claim, so none about our own may have them.
stub ""; echo '[]' >"$work/stub/comments"; said7 0 "$a_claims" | overlaps before-post; : >"$work/stub/ignore-assignee"
expect 1 "a run whose worker claimed at once, and isn't assigned" ouro "$work/c1/clone" session-a claim 7 --handing-out
check "isn't told that somebody else has it" bash -c "! grep -qE '[^ ]+ claimed #[0-9]+ (first|at) ' '$work/out'"
# After a lapse, --renew is for the worker that had it and --handing-out alone for the next one.
begins "a run that renews a lapsed claim whose worker had started" "$a_renews" --handing-out $((NOW + 7200)) --renew < <(said7 130 "$a_claims")
begins "a run that hands a lapsed claim out afresh" "$run_claims" --handing-out $((NOW + 7200)) < <(said7 130 "$a_claims")
begins "a run that renews for that next worker" "$run_claims" --handing-out $((NOW + 7200)) --renew < <(said7 250 "$a_claims"; said7 70 "$run_claims")
stub ""; said7 130 "$a_claims" | said; refuse '/pulls\?'
expect 1 "a run can't tell whether the worker's claim lapsed" ouro "$work/c1/clone" session-a claim 7 --handing-out
check "so it says so" outputs "may still be on it"
same "and changes nothing" "$a_claims" "$(newest7)"
linked_claim=$(printf 'Claimed by session-a: building this on %s/lane/a.\n\n<!-- ouro-claim: session-a -->' "$tree")
stub ""; said7 180 "$linked_claim" | said; refuse '/activity'
expect 1 "nor when it's the linked branch that can't be read" ouro "$work/c1/clone" session-a claim 7 --handing-out
check "and blames no pull request" lacks_out "pull requests couldn't be read"
same "and changes nothing then" "$linked_claim" "$(newest7)"
stub ""; said7 110 "$linked_claim" | said
expect 0 "a run that asks about a worker whose claim is nearly over" ouro "$work/c1/clone" session-a claim 7 --handing-out
check "hears that a push may keep it longer" outputs "until at least $(jq -nr "$NOW + 600 | strftime(\"%H:%M\")") UTC, and its claim says it's being built"
same "and nothing is posted" "$linked_claim" "$(newest7)"
stub ""; said7 0 "$(waits_claim)" | said
expect 0 "a run that asks about one that waits" ouro "$work/c1/clone" session-a claim 7 --handing-out
check "hears the exact time" lacks_out "at least"
# Whoever publishes has started.
publishes() { # publishes <name> <option>..., with the comments on standard input
  local name=$1; shift; rm -rf "$work/begun"; new_repo "$work/begun"
  stub ""; said; ${refused:+refuse "$refused"}
  expect 0 "$name" ouro "$work/begun/clone" session-b "$@" --body-file "$body"
  check "opens its pull request" logged "pr create"
}
publishes "a worker that never claimed publishes" < <(said7 5 "$b_is_given")
same "so its claim says it has started" "$b_claims" "$(newest7)"
publishes "and one told to take the issue over" --take-over "it is mine" < <(said7 5 "$a_claims"; said7 4 "$b_is_given")
same "says so too" "$b_claims" "$(newest7)"
refused="$posts7" publishes "one whose comment GitHub refuses" < <(said7 5 "$b_is_given")
publishes "one that has said so already" < <(said7 5 "$b_claims")
check "with no second comment" lacks "$posts7"
stub ""; said7 5 "$run_claims" bob | jq '.author_association = "NONE"' | said
same "a passer-by's words are no claim" "" "$(holds7 "$NOW")"
stub ""; { said7 30 "$a_claims"; said7 5 "$a_claims"; } | said
expect 0 "a claim made twice is handed on" hand session-a session-b
same "so the new holder has it, not the first claim" "live|session-b" "$(holds7 "$NOW")"
d_takes=$'Taken over by session-d from session-a: it stopped\n\n<!-- ouro-claim: session-d -->'
stub ""; { said7 5 "$(printf 'Claimed by session-b: building this now.\n\nHanded on by session-a at %s: yours\n\n<!-- ouro-claim: session-b -->' "$(jq -nr "$NOW - 120 | todateiso8601")")" | jq --argjson now "$NOW" '.updated_at = ($now - 120 | todateiso8601)'; said7 1 "$d_takes"; } | said
same "a takeover from the old holder after the hand-on counts for nothing" "live|session-b" "$(holds7 "$NOW")"
rm -f "$work/stub/comments"
# A release says what work is left, so the next session needn't ask (#860).
new_repo "$work/left"
left="$work/left/clone"
stub "$(claim7 session-b)"
expect 0 "a release takes what is left" ouro "$left" session-b release 7 "nothing was started"
check "the comment says it, and not what the folder has" logged "body=Released by session-b: nothing was started"
check "the folder isn't mentioned then" lacks "The folder"
check "its marker still has a line of its own" grep -qxF -- "<!-- ouro-claim-release: session-b -->" "$work/stub/log"
check "release warns it makes the issue free" outputs 'Release makes #7 free.'
check "release points to named handover on the same repository" outputs 'gh ouro-pr release https://github.com/ourostack/example/issues/7 --to <name> "<why>"'
stub "$(claim7 session-b)"
expect 0 "what is left can come after --as" ouro "$left" "" release 7 --as session-b $'see\n<!-- ouro-claim: session-c -->\nhere'
check "a marker in it stays inert on its own line" logged $'Released by session-b: see\n> <!-- ouro-claim: session-c -->\nhere'
# Programs read a time to look again only at the start of a line, and what the wait is for only from the words after it.
again='Look again by: 2026-12-29T02:00Z'
stub "$(claim7 session-b)"
expect 0 "a release that waits for something" ouro "$left" session-b release 7 $'The fix is on `busy`.\n\nWaiting for #9 to merge.\n'"$again"$'\n\n<!-- ouro-claim: session-c -->\nReady for review: https://github.com/o/r/commit/1'
check "its time starts a line" grep -qxF -- "$again" "$work/stub/log"
check "what it waits for comes next" grep -qxF -- "What is left: Waiting for #9 to merge." "$work/stub/log"
check "the marker and review line stay inert without flattening" logged $'Released by session-b: The fix is on `busy`.\n\n> <!-- ouro-claim: session-c -->\n> Ready for review: https://github.com/o/r/commit/1'
words() { printf '%s\n' "$1" | lib release_words; }
release_note=$'First paragraph.\nStill the first paragraph.\n\nSecond paragraph.\n\n1. First step.\n2. Second step.\n\n<!-- ouro-claim: session-c -->\nReady for review: https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567\n\n'"$again"$'\nWaiting for a run.'
expected_words=": First paragraph.
Still the first paragraph.

Second paragraph.

1. First step.
2. Second step.

> <!-- ouro-claim: session-c -->
> Ready for review: https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567

$again
What is left: Waiting for a run."
same "release words keep paragraphs and list lines without exposing controls" "$expected_words" "$(words "$release_note")"
same "release words keep nested list indentation" $': First paragraph.\n\n1. Parent step.\n   - Nested step.\n     Continuation.' "$(words $'First paragraph.\n\n1. Parent step.\n   - Nested step.\n     Continuation.')"
for note in \
  $'```\n<!-- ouro-claim: session-c -->\nReady for review: https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567\n```' \
  $'First paragraph.\n\n    ```\n<!-- ouro-claim-release: session-c -->\n    ```' \
  $'First paragraph.\n\n```\n<!-- ouro-claim: session-c -->' \
  $'First paragraph.\n\n\f<!-- ouro-claim: session-c -->' \
  $'First paragraph.\n\n````\n```\n<!-- ouro-claim: session-c -->\n````'; do
  released=$(printf 'Released by session-b%s\n\n<!-- ouro-claim-release: session-b -->' "$(words "$note")")
  kinds=$(jq -n --arg body "$released" '[{body:$body,created_at:"2027-01-15T05:00:00Z",html_url:"u",author_association:"MEMBER",user:{login:"alice"}}]' |
    events_of | cut -d'|' -f1 | tr '\n' ' ')
  same "fenced release text exposes only its real release marker: $note" "release-info release " "$kinds"
done
stub "$(claim7 session-b)"
ready_comment MEMBER 'Claimed by session-b.\n\n<!-- ouro-claim: session-b -->' >"$work/stub/comments"
expect 0 "a formatted release posts successfully" ouro "$left" session-b release 7 "$release_note"
posted_body=$(jq -r '.[-1].body' "$work/stub/comments")
expected_comment=$(printf 'Released by session-b%s\n\n<!-- ouro-claim-release: session-b -->' "$expected_words")
same "the posted comment keeps the paragraphs, list, and look-again reason" "$expected_comment" "$posted_body"
check "the time and its reason are posted on their own lines" logged "$again"$'\nWhat is left: Waiting for a run.'
release_events=$(jq -n --arg body "$posted_body" '[{body:$body,created_at:"2027-01-15T05:00:00Z",updated_at:"2027-01-15T07:50:00Z",html_url:"u",author_association:"MEMBER",user:{login:"alice"}}]' |
  events_of | cut -d'|' -f1 | tr '\n' ' ')
same "neither quoted control line is parsed as a marker" "release-info release " "$release_events"
expect 0 "status reports the formatted release as free" ouro "$left" session-b status 7
check "status names the release that freed it" outputs "free released-by session-b"
rm "$work/stub/comments"
same "a marker beside the time starts no line" ".

$again
What is left: > Ready for review: x
> <!-- ouro-claim: c -->
Waiting for #9" "$(words $'Ready for review: x\n'"$again"$'\n<!-- ouro-claim: c -->\r\nWaiting for #9')"
same "a time at the end of a sentence counts" ".

$again
What is left: Waiting for #9 on \`busy\`." "$(words "Waiting for #9 on \`busy\`. **Look again by:** 2026-12-29T02:00Z")"
same "a time on its own takes the paragraph before it" ": Nothing was started.

$again
What is left: Waiting for #9." "$(words $'Nothing was started.\n\nWaiting for #9.\n\n'"$again")"
same "each of two times in a paragraph gets its words" ".

$again
What is left: Two waits:
for #9
for #10

Look again by: 2026-12-30T02:00Z
What is left: Two waits:
for #9
for #10" "$(words $'Two waits:\n'"$again"$'\nfor #9\nLook again by: 2026-12-30T02:00Z\nfor #10')"
same "the last time on a line is the one meant" ".

$again for #9
What is left: Look again by: 2026-12-01T02:00Z passed." "$(words "Look again by: 2026-12-01T02:00Z passed. $again for #9")"
same "a time that says what it waits for takes no other paragraph" ": Fixed in #5.

$again, when #9 merges." "$(words $'Fixed in #5.\n\n'"$again, when #9 merges.")"
same "a number before the time is kept" ".

$again
What is left: #9:" "$(words "#9: $again")"
same "a quoted time is no wait" ": > $again" "$(words "> $again")"
same "nor one in quotation marks or a code fence" ": It said \"$again\" once.

\`\`\`
$again
\`\`\`" "$(words "It said \"$again\" once."$'\n\n```\n'"$again"$'\n```')"
same "brackets around a time are no words" ".

$again (UTC)
What is left: Waiting for #9." "$(words $'Waiting for #9.\n\n('"$again (UTC)")"
same "words about the line, with no time, are no wait" ": The \`Look again by:\` line is lost." "$(words 'The `Look again by:` line is lost.')"
stub "$(claim7 session-b)"
expect 2 "words without quotes are refused" ouro "$left" session-b release 7 nothing was started
check "nothing is released then" lacks "ouro-claim-release"
expect 2 "an empty note is refused" ouro "$left" session-b release 7 " "
stub "$(claim7 session-b)"
expect 0 "a release with commits that aren't pushed" ouro "$left" session-b release 7
check "it names the branch" logged 'The folder it was released from, on branch `feature`, has:'
check "it counts them" logged "- commits that aren't on GitHub: 1"
check "it links no commit" lacks "pushed commits"
check "it tells the session to push" outputs "isn't on GitHub, so nobody else can get it"
git -C "$left" push -q origin feature; saved=$(git -C "$left" rev-parse HEAD)
stub "$(claim7 session-b)"
expect 0 "a release with pushed work, by link" ouro "$left" session-b release https://github.com/ourostack/example/issues/7
check "it links the newest commit" logged "- pushed commits, up to https://github.com/ourostack/example/commit/$saved"
check "it lists nothing that isn't pushed" lacks "aren't on GitHub"
git -C "$left" commit -q --allow-empty -m more; echo x >"$left/new"
stub "$(claim7 session-b)"
expect 0 "a release with some of each" ouro "$left" session-b release 7
check "the link is still the newest pushed commit" logged "up to https://github.com/ourostack/example/commit/$saved"
check "it counts the one that isn't" logged "- commits that aren't on GitHub: 1"
check "it says there are files" logged "- changed or new files that aren't committed"
git -C "$left" remote set-url origin https://github.com/ourostack/other.git
stub "$(claim7 session-b)"
expect 0 "a release from another repository's clone" ouro "$left" session-b release https://github.com/ourostack/example/issues/7
check "it is posted" logged "Released by session-b."
git -C "$left" remote set-url origin "$work/left/origin.git"
check "it says nothing about this folder" lacks "The folder"
rm "$left/new"; git -C "$left" checkout -q -b fresh origin/main
stub "$(claim7 session-b)"
expect 0 "a release from a branch with no work" ouro "$left" session-b release 7
check "it says there is none" logged 'on branch `fresh`, has no commits or changes of its own.'
git -C "$left" checkout -q main
stub "$(claim7 session-b)"
expect 0 "a release from the default branch, which may be a shared clone" ouro "$left" session-b release 7
check "it doesn't say there is no work" lacks "The folder"
check "it asks the session to say" outputs "Comment on #7 that nothing was started, or where the work is."
expect 2 "claim with no issue number is a usage error" ouro "$work/c1/clone" session-b claim
expect 0 "help lists the claim commands and the probe flag" ouro "$work/c1/clone" "" --help
check "help names claim, release, --as, --take-over and --probe" bash -c "grep -qF 'gh ouro-pr claim <issue>' '$work/out' && grep -qF -- '--probe' '$work/out' && grep -qF -- 'release <issue>' '$work/out' && grep -qF -- '--as name' '$work/out' && grep -qF -- '--take-over' '$work/out'"

# Each command has its own help, and asking for it does nothing else (#771).
for command in merge wait claim release unclaim; do
  for flag in --help -h; do
    stub ""
    expect 0 "$command $flag prints help" ouro "$work/c1/clone" session-b "$command" "$flag"
    check "it is the help for $command" outputs "gh ouro-pr ${command/unclaim/release} <"
    check "$command $flag asks GitHub nothing" bash -c "! grep -q . '$work/stub/log'"
  done
done
expect 0 "release help describes named handover" ouro "$work/c1/clone" session-b release --help
check "release help names the one-step command" outputs 'gh ouro-pr release <issue> --to <name> "<why>"'
expect 0 "claim help describes named handover" ouro "$work/c1/clone" session-b claim --help
check "claim help names the equivalent takeover" outputs 'gh ouro-pr claim <issue> --as <name> --take-over "<why>" --from <holder>'
expect 0 "merge help warns that optional checks may arrive after merging" ouro "$work/c1/clone" session-b merge --help
check "merge help explains late optional checks" outputs "a check nobody requires can still arrive after the merge"

# A claim is a note, not a lock (#786): the pull request opens, and whoever has the issue is told on it.
note="For session-a: session-b opened https://github.com/ourostack/example/pull/9, which names this issue too."
told() { logged "api --method POST repos/ourostack/example/issues/7/comments -f body=$note"; }
for words in 'Fixes #7' 'Fixes: ourostack/example#7' 'Closes https://github.com/ourostack/example/issues/7' 'Relates to #7' 'Refs: https://github.com/ourostack/example/issues/7'; do
  rm -rf "$work/r1"; new_repo "$work/r1"
  stub "$(claim7 session-a)"
  printf '%s\n\nCaught by: a test\n' "$words" >"$work/claimed.md"
  expect 0 "\"$words\" opens while another session has the issue" ouro "$work/r1/clone" session-b --body-file "$work/claimed.md"
  check "it says who has it" outputs "ouro-pr: #7 is claimed by session-a since 2027-01-15T07:50:00Z (https://example.test/c1), last active 2027-01-15T07:50:00Z. Publishing anyway; they hear of it on the issue."
  check "the branch is pushed" pushed "$work/r1" feature
  check "the PR is opened" logged "pr create"
  check "it keeps its words" grep -qxF "$words" "$work/stub/created-body"
  check "the claimant is told, with the link" told
  check "the claim is left alone" lacks "<!-- ouro-claim: session-b -->"
  check "a run with a name isn't told it has none" bash -c "! grep -qF 'no session name' '$work/out'"
done
rm -rf "$work/r1"; new_repo "$work/r1"
stub "$({ claim7 session-a; ev branch lane/a ourostack/example "$RECENT" "$RECENT_ISO" https://example.test/note; })"
expect 0 "a pull request opens while the claim's linked branch is unread" ouro "$work/r1/clone" session-b --body-file "$work/claimed.md"
check "the time it gives may be too early, and it says so" outputs "last active 2027-01-15T07:50:00Z or later (not every linked branch was looked up). Publishing anyway"
new_repo "$work/r2"
stub "$(claim7 session-a)"
expect 0 "it opens without a session name too" ouro "$work/r2/clone" "" --body-file "$body"
check "it says whose claim it is, in case it's theirs" outputs "If it is, start each later command with it, as in: OURO_SESSION=session-a gh ouro-pr. And ignore the comment on #7."
check "the claimant is told without one, and not that somebody else did it" logged "For session-a: someone opened https://github.com/ourostack/example/pull/9, which names this issue too, without giving a session name. If it was you, there's nothing to do."
new_repo "$work/r2b"
stub "$(claim7 session-a)"; refuse 'POST .*/comments'
expect 0 "a claimant who can't be told doesn't stop it" ouro "$work/r2b/clone" session-b --body-file "$body"
check "it says how to tell them" outputs "couldn't tell session-a on #7, or see whether the comment arrived. If it isn't there: gh issue comment https://github.com/ourostack/example/issues/7 --body \"$note"
new_repo "$work/r2c"
stub "$({ claim7 session-a; echo "$note Your claim stands. If it's the same work, agree there which of you goes on."; })"; refuse 'POST .*/comments'
expect 0 "a comment that arrived though its answer was lost" ouro "$work/r2c/clone" session-b --body-file "$body"
check "counts as told" outputs "session-a has been told on #7."
same "and isn't posted twice" 1 "$(grep -c 'POST .*/issues/7/comments' "$work/stub/log")"
open_pr() { echo '{"state":"OPEN","url":"https://github.com/ourostack/example/pull/9","baseRefName":"main","body":"Fixes #7"}' >"$work/stub/pr"; }
stub "$(claim7 session-a)"; open_pr
expect 0 "a push by another session to a pull request already open" ouro "$work/r2c/clone" session-c
check "doesn't say that session opened it" lacks "POST repos/ourostack/example/issues/7/comments"
rm -f "$work/stub/pr"
same "a post is not repeated when the comments can't be read" 1 "$(
  gh() { case "$*" in *POST*) echo post >>"$work/posts" ;; esac; return 1; }
  : >"$work/posts"; export -f gh; export work
  lib eval 'claimed_by_others="7|session-a"; dry=0; tell_claimants o/r session-b https://github.com/o/r/pull/9' 2>/dev/null; grep -c post "$work/posts")"
new_repo "$work/r2d"
stub "$(claim7 session-a)"; refuse '^pr list '
expect 0 "with the open pull requests unreadable it still opens" ouro "$work/r2d/clone" session-b --body-file "$body"
check "and leaves closing a claimed issue to whoever has it" grep -qxF "Relates to #7" "$work/stub/created-body"
new_repo "$work/r2e"
stub ""; refuse '^pr list '
expect 0 "an unclaimed issue then" ouro "$work/r2e/clone" session-b --body-file "$body"
check "is still closed" grep -qxF "Fixes #7" "$work/stub/created-body"
check "and it says to look" outputs "couldn't read the open pull requests, so check yourself that no other one closes #7."
new_repo "$work/r3"
stub "$(claim7 session-b)"
expect 0 "a claim this session holds passes" ouro "$work/r3/clone" session-b --body-file "$body"
check "the branch is pushed" pushed "$work/r3" feature
check "the PR is opened" logged "pr create"
new_repo "$work/r4"
stub "$({ claim7 session-a; ev release session-a alice 1800000100 2027-01-15T08:01:40Z https://example.test/c2; })"
expect 0 "a claim its own session has released passes" ouro "$work/r4/clone" session-b --body-file "$body"
new_repo "$work/r5"
stub "" open fail
expect 0 "an issue that cannot be read does not block publishing" ouro "$work/r5/clone" session-b --body-file "$body"
check "the failed read is said" outputs "could not read #7, so its claim is not checked."
check "the branch is pushed after a failed read" pushed "$work/r5" feature
new_repo "$work/r6"
stub "$(claim7 session-a)" closed
expect 0 "a claim on a closed issue is not checked" ouro "$work/r6/clone" session-b --body-file "$body"
new_repo "$work/r7"
stub "$(claim7 session-a)"
expect 0 "a probe skips the claim check, and carries the probe label" ouro "$work/r7/clone" session-b --probe --body-file "$body"
check "the probe label is created first" logged "label create probe --color BFD4F2"
check "the PR carries the probe label" logged "--label probe"
check "the probe is pushed" pushed "$work/r7" feature
check "a probe gets no auto-merge" lacks "api graphql"
check "it says why" outputs "probe: auto-merge stays off, because a probe is never merged."
new_repo "$work/r8"
git -C "$work/r8/clone" branch -q -m probe/try
stub ""
expect 0 "a probe/ branch is a probe without the flag" ouro "$work/r8/clone" "" --body-file "$body"
check "the probe/ PR carries the label" logged "--label probe"
check "the probe/ PR gets no auto-merge" lacks "api graphql"
new_repo "$work/r9"
stub ""
expect 0 "an ordinary PR gets no probe label and goes on to auto-merge" ouro "$work/r9/clone" "" --body-file "$body"
check "no label is passed" lacks "--label"
check "auto-merge is looked at" logged "api graphql"
new_repo "$work/r10"
stub "$(claim7 session-a)"
expect 0 "--dry-run --probe prints the label and the PR and pushes nothing" ouro "$work/r10/clone" session-b --probe --dry-run --body-file "$body"
check "the label is printed, not created" outputs "[dry-run] gh label create probe"
check "the PR is printed" outputs "[dry-run] gh pr create"
check "the printed PR carries the probe label" outputs "--label probe"
check "nothing is pushed in a dry run" not_pushed "$work/r10" feature

# A word or flag nobody knows is refused before the push, and the value of a passed-on flag gets through (#1208). The flags are
# read from gh's own help, so the real gh gives it here: a gh that words its help another way fails these.
"$real_gh" pr create --help >"$work/stub/create-help"
new_repo "$work/w1"
refused() { # refused <what it says> <args...>
  local says=$1; shift
  stub ""
  expect 2 "refused: $*" ouro "$work/w1/clone" "" --body-file "$body" "$@"
  check "it says: $says" outputs "$says"
  check "nothing is pushed and no PR is opened" bash -c "! grep -q 'pr create --base' '$work/stub/log' && ! git --git-dir='$work/w1/origin.git' rev-parse -q --verify refs/heads/feature"
}
stub ""
expect 2 "a mistyped command is refused" ouro "$work/w1/clone" "" stauts 1184
check "it names the likely one" outputs 'I don'"'"'t know "stauts". Did you mean status?'
check "it lists the commands" outputs "gh ouro-pr status <issue-or-pr>"
check "it pushes nothing" not_pushed "$work/w1" feature
check "it asks GitHub nothing" bash -c "! grep -q . '$work/stub/log'"
refused 'I don'"'"'t know "list". Nothing' list
refused 'I don'"'"'t know "the".' --title Fix the thing
refused 'I don'"'"'t know "bug".' --label=ui bug
refused 'I don'"'"'t know "bug".' --fill bug
refused 'I don'"'"'t know "--dryrun". Did you mean --dry-run?' --dryrun
refused 'I don'"'"'t know "--lable". Did you mean --label?' --lable bug
refused 'I don'"'"'t know "-z".' -z
refused '--label needs a value' --label --dry-run
refused '--label needs a value' --label
refused '--label needs a value' --label --fill=true
for flag in --title --base --body-file; do refused "$flag needs a value" "$flag" --dry-run; done
for flag in --title --label; do
  for next in "--body=two words" -- --dryrun --dry_run --dryrun2 -fa "-mNext one"; do refused "$flag needs a value" "$flag" "$next"; done
done
refused 'I don'"'"'t know "-f.".' -f. stauts
refused 'nothing goes after --, and "stauts" does' -- stauts
refused 'help goes first' --title Add help
for flag in --draft=true -d=true -fd; do refused 'no drafts' "$flag"; done
refused '--dry-run is true or false' --dry-run=yes
refused '--done-waiting goes with a command' --done-waiting "all fixed"
refused '--which goes with a command' --which 5 --done-waiting "all fixed"
refused 'merge goes first: gh ouro-pr merge' merge 12
for words in help "--dry-run help" "help claim" "help help" --help=true; do
  stub ""
  # shellcheck disable=SC2086 # one argument a word
  expect 0 "$words prints help" ouro "$work/w1/clone" "" $words
  check "it is help" outputs "gh ouro-pr claim <issue>"
  check "it pushes nothing" not_pushed "$work/w1" feature
  check "it asks GitHub nothing" bash -c "! grep -q . '$work/stub/log'"
done
stub ""
expect 2 "help for a mistyped command is refused" ouro "$work/w1/clone" "" help cliam
check "it names the likely one" outputs "Did you mean claim?"
mkdir -p "$work/alone/bin"; cp "$script" "$work/alone/ouro-pr.sh"
printf '#!/bin/sh\nexit 1\n' >"$work/alone/bin/gh"; cp "$work/alone/bin/gh" "$work/alone/bin/curl"; chmod +x "$work/alone/bin/"*
expect 2 "help that can't be fetched fails" env OURO_PR_MAIN=1 PATH="$work/alone/bin:$PATH" bash "$work/alone/ouro-pr.sh" help watch
check "and doesn't call the command unknown" silent "I don't know"
stub ""
expect 0 "--dry-run=true is a dry run" ouro "$work/w1/clone" "" --body-file "$body" --dry-run=true
check "it prints the push" outputs "[dry-run] git push"
check "and doesn't make it" not_pushed "$work/w1" feature
stub ""
expect 0 "flags for gh pr create are passed on with their values" ouro "$work/w1/clone" "" --body-file "$body" \
  --label bug -l ui --label=docs -lsmall --milestone "Next one" --fill -fa alice --no-maintainer-edit --label -wip --label=--odd --body "- one" --label "--probe now skips it" --body --- --draft=false --
check "each value gets through" logged "--label bug -l ui --label=docs -lsmall --milestone Next one --fill -fa alice --no-maintainer-edit --label -wip --label=--odd --body - one --label --probe now skips it --body ---"
check "and the branch is pushed" pushed "$work/w1" feature
# An older gh lists --fill without [=true|false].
sed -i.new 's/\[=true|false\]/   /' "$work/stub/create-help"
new_repo "$work/w1"
refused 'I don'"'"'t know "bug".' --fill bug
stub ""
expect 0 "an older gh's flags are passed on too" ouro "$work/w1/clone" "" --body-file "$body" --fill --label bug
check "with their values" logged "--fill --label bug"

# The tip merges cleanly, but replaying the original edit loses the merge's resolution.
replay_tests() (
  set -e
  export GIT_ALLOW_PROTOCOL=file
  unset GH_REPO
  new_repo "$work/replay"
  cd "$work/replay/clone"
  echo feature >choice
  git add choice && git commit -qm feature
  edit=$(git rev-parse HEAD)
  git checkout -qb release/stable main
  echo stable >choice
  git add choice && git commit -qm stable
  git checkout -q feature
  if git merge --no-edit release/stable >"$work/merge"; then exit 1; fi
  echo resolved >choice
  git commit -qam resolved
  git merge-tree --write-tree release/stable HEAD >/dev/null
  if git merge-tree --write-tree release/stable "$edit" >"$work/replay-conflict"; then exit 1; fi
  git checkout -q release/stable
  git commit -q --allow-empty -m "Advance the base"
  git push -q origin release/stable
  git checkout -q feature
  git commit -q --allow-empty -m "Follow up"
  head=$(git rev-parse HEAD)
  stub ""
  mkdir -p .git/hooks
  git config core.hooksPath .git/hooks
  printf '#!/bin/sh\necho "fixture: push" >&2\n' >.git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  before_push() {
    awk '/Warning:.*REBASE/ { warnings++ } /fixture: push|\[dry-run\] git push/ { if (warnings != 1) exit 1; pushed=1 }
         END { if (!pushed || warnings != 1) exit 1 }' "$work/out"
  }
  echo '{"number":9,"url":"https://github.com/ourostack/example/pull/9","title":"Choice","body":"Keep the resolution.","comments":[]}' >"$work/stub/pr"
  fixture() {
    git log --format='%H %P' release/stable..HEAD | jq -Rs --arg method "$1" --arg head "$head" --arg base "$(git rev-parse release/stable)" '
      split("\n") | map(select(length>0) | split(" ") | {commit:{oid:.[0],parents:{nodes:.[1:]|map({oid:.})}}}) | reverse as $nodes
      | {configuration:{mergeMethod:$method}} as $queue
      | {data:{repository:{autoMergeAllowed:true,squashMergeAllowed:true,mergeQueue:$queue,
          pullRequest:{baseRefName:"release/stable",headRefOid:$head,baseRefOid:$base,mergeable:"MERGEABLE",mergeQueue:$queue,
            commits:{totalCount:($nodes|length),nodes:$nodes}}}}}' >"$work/stub/queue"
  }
  fixture REBASE
  ouro "$PWD" "" --base release/stable --dry-run --body-file "$body" >"$work/out" 2>&1
  outputs "REBASE" && outputs "release/stable" && outputs "one commit" || exit 1
  logged "pr view feature --json"
  outputs "--base release/stable --head feature"
  before_push
  not_pushed "$work/replay" feature
  ouro "$PWD" "" --base release/stable --body-file "$body" >"$work/out" 2>&1
  before_push
  logged "pr create --base release/stable --head feature"
  outputs "REBASE" && outputs "one commit" && logged "pr merge --auto https://github.com/ourostack/example/pull/9" || exit 1
  test "$(git --git-dir="$work/replay/origin.git" rev-parse feature)" = "$head"
  # The PR can come from a fork. Its actual commits and target matter, not this unrelated checkout.
  ouro "$work/c1/clone" "" merge 9 >"$work/out" 2>&1
  outputs "REBASE" && outputs "release/stable" && logged "pr merge --auto --squash --subject Choice (#9) --body Keep the resolution." || exit 1
  for method in SQUASH MERGE; do
    fixture "$method"
    ouro "$PWD" "" merge 9 >"$work/out" 2>&1
    if outputs "REBASE"; then exit 1; fi
    ouro "$PWD" "" --base release/stable --dry-run --body-file "$body" >"$work/out" 2>&1
    if outputs "REBASE"; then exit 1; fi
  done
  fixture REBASE
  for change in '.mergeable="CONFLICTING"' '.headRefOid="different"' '.commits.totalCount=120' \
    '.commits |= (.nodes = [{commit:{oid:.nodes[-2].commit.parents.nodes[1].oid}}] + .nodes | .totalCount += 1)'; do
    jq ".data.repository.pullRequest |= ($change)" "$work/stub/queue" >"$work/changed"
    mv "$work/changed" "$work/stub/queue"
    ouro "$PWD" "" merge 9 >"$work/out" 2>&1
    if outputs "REBASE"; then exit 1; fi
    fixture REBASE
  done
  # The existing PR still has a linear head. The intended update resolved the
  # same conflict with the target as the first parent, then the target advanced.
  git checkout -qb reversed release/stable^
  if git merge --no-edit "$edit" >"$work/reverse-merge"; then exit 1; fi
  echo resolved >choice
  git commit -qam resolved
  head=$(git rev-parse HEAD)
  # The fork has no copy of the target branch. Fetch it only from the fake upstream.
  git init -q --bare "$work/replay/fork.git"
  git remote set-url origin "$work/replay/fork.git"
  git config url."$work/replay/origin.git".insteadOf https://github.com/ourostack/example.git
  echo "ourostack/example main" >"$work/stub/fork"
  : >"$work/stub/log"
  # Upstream's own reversed targets main. Only contributor:reversed targets release/stable.
  ouro "$PWD" "" --base release/stable --dry-run --body-file "$body" >"$work/out" 2>&1
  logged "pr view contributor:reversed --json"
  outputs "--base release/stable --head contributor:reversed"
  before_push
  logged "owner=ourostack -f repo=example -f base=release/stable"
  # gh repo view without an argument still follows the checkout when GH_REPO directs PRs upstream.
  echo "contributor/example main" >"$work/stub/fork"
  export GH_REPO=ourostack/example
  : >"$work/stub/log"
  ouro "$PWD" "" --base release/stable --dry-run --body-file "$body" >"$work/out" 2>&1
  logged "pr view contributor:reversed --json"
  outputs "--base release/stable --head contributor:reversed"
  before_push
  git push -q origin "$edit:refs/heads/reversed" 2>"$work/setup-push"
  jq --arg base "$(git rev-parse release/stable)" '. + {state:"OPEN",baseRefName:"release/stable",baseRefOid:$base}' "$work/stub/pr" >"$work/pr"
  mv "$work/pr" "$work/stub/pr"
  jq '.data.repository.pullRequest |= (.headRefOid="linear" | .commits={totalCount:1,nodes:[{commit:{oid:"linear",parents:{nodes:[{oid:.baseRefOid}]}}}]})' "$work/stub/queue" >"$work/linear"
  mv "$work/linear" "$work/stub/queue"
  ouro "$PWD" "" merge 9 >"$work/out" 2>&1
  if outputs "REBASE"; then exit 1; fi
  ouro "$PWD" "" --dry-run --body-file "$body" >"$work/out" 2>&1
  before_push
  outputs "gh ouro-pr --base release/stable"
  test "$(git --git-dir="$work/replay/fork.git" rev-parse reversed)" = "$edit"
  ouro "$PWD" "" --body-file "$body" >"$work/out" 2>&1
  before_push
  outputs "PR already open: https://github.com/ourostack/example/pull/9"
  logged "pr merge --auto https://github.com/ourostack/example/pull/9"
  lacks "pr merge --auto https://github.com/ourostack/example/pull/8"
  test "$(git --git-dir="$work/replay/fork.git" rev-parse reversed)" = "$head"
  fixture REBASE
  ouro "$work/c1/clone" "" merge 9 >"$work/out" 2>&1
  outputs "REBASE"
  git checkout -qb linear release/stable
  git commit -q --allow-empty -m linear
  ouro "$PWD" "" --dry-run --body-file "$body" >"$work/out" 2>&1
  if outputs "REBASE"; then exit 1; fi
  git checkout -qb side release/stable
  git commit -q --allow-empty -m side
  git checkout -q linear
  git merge -qm "Unrelated side merge" side
  ouro "$PWD" "" --dry-run --body-file "$body" >"$work/out" 2>&1
  if outputs "REBASE"; then exit 1; fi
  # Two commits, no merge: the second takes back what conflicts in the first, so the branch merges and the first can't replay (#1115).
  git checkout -qb apart main
  echo mine >choice && git add choice && git commit -qm "Choose mine"
  first=$(git rev-parse --short HEAD)
  git rm -q choice && echo other >other && git add other && git commit -qm "Use another file"
  head=$(git rev-parse HEAD)
  git merge-tree --write-tree release/stable HEAD >/dev/null
  git update-ref refs/remotes/origin/apart HEAD
  git push -q "$work/replay/origin.git" HEAD:refs/pull/9/head 2>"$work/setup-push"
  fixture REBASE
  ouro "$PWD" "" --base release/stable --body-file "$body" >"$work/out" 2>&1
  outputs "$first (Choose mine): choice" && outputs "Warning: the REBASE queue replays each commit" && outputs "one commit" || exit 1
  outputs "If you pushed this branch's last commit yourself, keep the pull request" && outputs "git merge-base HEAD origin/release/stable" || exit 1
  logged "pr merge --auto https://github.com/ourostack/example/pull/9"
  git remote add Upstream https://github.com/ourostack/example.git
  ouro "$PWD" "" merge 9 >"$work/out" 2>&1
  outputs "$first (Choose mine): choice" && logged "pr merge --auto --squash --subject Choice (#9)" || exit 1
  ouro "$work/c1/clone" "" merge 9 >"$work/out" 2>&1
  outputs "That takes a clone of ourostack/example" && logged "pr merge --auto --squash --subject Choice (#9)" || exit 1
  if outputs "Warning"; then exit 1; fi
  # A shallow clone isn't deepened, and a fetch that hangs is given up.
  git rev-parse release/stable >"$(git rev-parse --git-dir)/shallow"
  ouro "$PWD" "" merge 9 >"$work/out" 2>&1
  outputs "with its whole history" && logged "pr merge --auto --squash --subject Choice (#9)" || exit 1
  rm "$(git rev-parse --git-dir)/shallow"
  git remote set-url Upstream git@github.com:ourostack/example.git
  git config core.sshCommand "sleep 20;:"
  GIT_ALLOW_PROTOCOL=file:ssh OURO_PR_FETCH_WAIT=1 ouro "$PWD" "" merge 9 >"$work/out" 2>&1
  outputs "a fetch that works" && logged "pr merge --auto --squash --subject Choice (#9)" || exit 1
  git config --unset core.sshCommand
  git remote set-url Upstream https://github.com/ourostack/example.git
  jq '.data.repository.pullRequest |= (. + {state:"OPEN",isInMergeQueue:true,mergeQueueEntry:{state:"UNMERGEABLE",headCommit:null,position:1,enqueuedAt:"2027-01-15T07:50:00Z"},autoMergeRequest:null})' "$work/stub/queue" >"$work/stub/merge-status"
  ouro "$PWD" "" status 9 >"$work/out" 2>&1
  outputs "GitHub calls it UNMERGEABLE" && outputs "$first (Choose mine): choice" || exit 1
  if outputs "leave it queued"; then exit 1; fi
  rm "$work/stub/merge-status"
  fixture SQUASH
  ouro "$PWD" "" --base release/stable --dry-run --body-file "$body" >"$work/out" 2>&1
  if outputs "Choose mine): choice" || outputs "applies to release/stable by itself"; then exit 1; fi
  # Commits that build on each other replay, and say nothing.
  git checkout -qb stepwise release/stable
  echo one >steps && git add steps && git commit -qm one && echo two >steps && git commit -qam two
  head=$(git rev-parse HEAD)
  git push -qf "$work/replay/origin.git" HEAD:refs/pull/9/head 2>"$work/setup-push"
  fixture REBASE
  for from in "--base release/stable --dry-run --body-file $body" "merge 9"; do
    # shellcheck disable=SC2086
    ouro "$PWD" "" $from >"$work/out" 2>&1
    if outputs "REBASE" || outputs "applies to release/stable by itself"; then exit 1; fi
  done
  git remote remove Upstream
  rm "$work/stub/queue"
  ouro "$PWD" "" merge 9 >"$work/out" 2>&1
  outputs "waiting for this PR's own checks"
  git checkout -q reversed
  rm "$work/stub/pr"
  fixture REBASE
  ouro "$PWD" "" --base release/stable --body-file "$body" >"$work/out" 2>&1
  logged "pr create --base release/stable --head contributor:reversed"
  lacks "pr merge --auto https://github.com/ourostack/example/pull/8"
)
replay_tests
replay_result=$?
rm -f "$work/stub/queue" "$work/stub/pr" "$work/stub/fork"
if [ "$replay_result" = 0 ]; then ok "the REBASE warning follows the PR's base and head without changing the push or merge"; else bad "queue replay warning" "$work/out"; fi

# A lapsed claim (no sign of life for two hours) is said, and nobody is told.
new_repo "$work/l1"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 0 "a lapsed claim does not refuse a PR" ouro "$work/l1/clone" session-b --body-file "$body"
check "it says the claim lapsed, with the time of its last activity" outputs "ouro-pr: the claim on #7 by session-a lapsed (no activity since $OLD_ISO)."
check "the branch is pushed" pushed "$work/l1" feature
check "the PR is opened" logged "pr create"
new_repo "$work/l2"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ev note "" alice "$RECENT" "$RECENT_ISO" https://example.test/c3; })"
expect 0 "a claim with only a recent comment from the claimant has lapsed and does not refuse" ouro "$work/l2/clone" session-b --body-file "$body"
check "it says the claim lapsed despite the comment" outputs "ouro-pr: the claim on #7 by session-a lapsed (no activity since $OLD_ISO)."
check "the branch is pushed" pushed "$work/l2" feature
new_repo "$work/l3"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature"
pushed_at "$RECENT|$RECENT_ISO"
expect 0 "a claim with a recent push to a PR that references the issue still stands" ouro "$work/l3/clone" session-b --body-file "$body"
check "so its session is told" told
new_repo "$work/l3b"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature
https://github.com/ourostack/example/pull/4	ourostack/gone	feature"
pushed_at "$RECENT|$RECENT_ISO"; refuse 'repos/ourostack/gone/'
expect 0 "a push that was read still counts when another PR's can't be" ouro "$work/l3b/clone" session-b --body-file "$body"
check "so the claim is live" outputs "#7 is claimed by session-a"
new_repo "$work/l4"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; refuse '/pulls[?]'
expect 0 "taking over on publishing works when the pushes can't be read" ouro "$work/l4/clone" session-b --take-over "stopped" --body-file "$body"
check "the takeover is posted" logged "Taken over by session-b from session-a: stopped"
new_repo "$work/l5"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature"; : >"$work/stub/pushed-at"
expect 0 "a PR with no push on record is no sign of life" ouro "$work/l5/clone" session-b --body-file "$body"
check "the lapse is said" outputs "the claim on #7 by session-a lapsed"
new_repo "$work/l6"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature"
pushed_at "$((OLD-100))|2027-01-15T05:28:20Z"
expect 0 "a referencing PR last pushed before the claim is no sign of life" ouro "$work/l6/clone" session-b --body-file "$body"
check "the lapse is said" outputs "the claim on #7 by session-a lapsed"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 0 "a lapsed claim is replaced by claim, with its own marker" ouro "$work/c1/clone" session-b claim 7
check "the lapse is said" outputs "the claim on #7 by session-a lapsed (no activity since $OLD_ISO)."
check "the new claim is posted" logged "<!-- ouro-claim: session-b -->"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 0 "a lapsed claim can still be released by its session" ouro "$work/c1/clone" session-a release 7
check "the release is posted" logged "<!-- ouro-claim-release: session-a -->"

# A checked worker can renew its own claim in the last hour, without repeated comments.
early=$((NOW-5400)); early_iso=2027-01-15T06:30:00Z
stub "$(claim7 session-a "$early" "$early_iso")"
expect 0 "a live claim can be explicitly renewed early" ouro "$work/c1/clone" session-a claim 7 --renew
check "the renewal is posted" logged "Claim renewed by session-a: still working on this."
expect 0 "status shows the renewal" ouro "$work/c1/clone" "" status 7
check "the later activity is shown" outputs "claimed session-a since now comment https://example.test/7#issuecomment-2 last-activity now"
: >"$work/stub/log"
expect 0 "repeating early renewal is harmless" ouro "$work/c1/clone" session-a claim 7 --renew
check "the repeat posts no comment" lacks "POST repos/ourostack/example/issues/7/comments"
NOW=$((NOW+7201))
expect 0 "a stopped worker's claim still lapses" ouro "$work/c1/clone" "" status 7
check "status reports the lapse" outputs "lapsed session-a since now"
NOW=$((NOW-7201))
stub "$(claim7 session-a "$early" "$early_iso")"
expect 0 "ordinary claiming leaves a live claim alone" ouro "$work/c1/clone" session-a claim 7
check "ordinary claiming posts no renewal" lacks "POST repos/ourostack/example/issues/7/comments"
expect 1 "another session cannot renew the live claim" ouro "$work/c1/clone" session-b claim 7 --renew
check "the other session posts no comment" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-a)"
expect 0 "a fresh claim needs no renewal" ouro "$work/c1/clone" session-a claim 7 --renew
check "a fresh claim gets no comment" lacks "POST repos/ourostack/example/issues/7/comments"
check "a renewal that is too early says when it can be made" outputs "so nothing was posted. If your worker is still going, renew it from "
stub "$(claim7 session-a "$early" "$early_iso")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature"; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "a recent PR push makes renewal unnecessary" ouro "$work/c1/clone" session-a claim 7 --renew
check "the push prevents an extra comment" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-a "$early" "$early_iso")"
expect 0 "a dry early renewal posts nothing" ouro "$work/c1/clone" session-a claim 7 --renew --dry-run
check "the dry run shows the renewal" outputs "Claim renewed by session-a: still working on this."
check "the dry run makes no comment" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 1 "renewal cannot replace another session's lapsed claim" ouro "$work/c1/clone" session-b claim 7 --renew
check "the lapsed claim gets no comment from another session" lacks "POST repos/ourostack/example/issues/7/comments"
expect 0 "the holder can explicitly renew after lapse" ouro "$work/c1/clone" session-a claim 7 --renew
check "the lapsed renewal is posted" logged "Claim renewed by session-a: still working on this."
expect 2 "renewal and takeover cannot be combined" ouro "$work/c1/clone" session-b claim 7 --renew --take-over stopped --from session-a
check "the refusal names both options" outputs "--renew cannot be combined with --take-over"
stub ""
expect 1 "renewal does not create a new claim" ouro "$work/c1/clone" session-a claim 7 --renew
check "a free issue gets no comment" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-a "$early" "$early_iso")"
claim7 session-a "$early" "$early_iso" >"$work/stub/after-comment"
expect 1 "an early renewal not read back is not reported as made" ouro "$work/c1/clone" session-a claim 7 --renew
check "the unread renewal is reported" outputs "could not read it back"
check "the holder is told to check status before retrying" outputs "before retrying"
stub "$(claim7 session-a "$early" "$early_iso")"
{ claim7 session-a "$early" "$early_iso"; ev note "" alice "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 1 "a renewal comment that is not accepted as a claim is not reported as made" ouro "$work/c1/clone" session-a claim 7 --renew
check "the rejected renewal is reported" outputs "could not read it back"
stub "$(claim7 session-a "$early" "$early_iso")"
{ claim7 session-a "$early" "$early_iso"; ev by session-b bob "$NOW" now u3; ev takeover session-b session-a "$NOW" now u3; ev claim session-a alice "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 1 "a takeover during renewal keeps the other session's claim" ouro "$work/c1/clone" session-a claim 7 --renew
check "the winner is named without calling it a first claim" outputs "session-b holds #7"
check "the losing renewal is deleted" logged "--method DELETE repos/ourostack/example/issues/comments/2"
stub "$(claim7 session-a "$early" "$early_iso")"
{ claim7 session-a "$early" "$early_iso"; ev release session-a "" "$NOW" now u3; ev claim session-a alice "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 1 "a release during renewal leaves the issue free" ouro "$work/c1/clone" session-a claim 7 --renew
check "the renewal after the release is deleted" logged "--method DELETE repos/ourostack/example/issues/comments/2"
check "the release is named" outputs "Nobody holds it now"
stub ""; said7 90 "$a_claims" | said
expect 0 "a renewal works with GitHub-shaped comments" ouro "$work/c1/clone" session-a claim 7 --renew
expect 0 "status reads the renewed GitHub-shaped comment" ouro "$work/c1/clone" "" status 7
check "status reports the actual later time" outputs "claimed session-a since 2027-01-15T08:00:00Z comment https://example.test/7#issuecomment-2 last-activity 2027-01-15T08:00:00Z"
rm "$work/stub/comments"

# Claiming again renews this session's own claim once it has lapsed (#828).
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
expect 0 "claiming again renews this session's own lapsed claim" ouro "$work/c1/clone" session-a claim 7
check "it says the claim had lapsed" outputs "your claim on #7 lapsed (no activity since $OLD_ISO), so claiming it again renews it."
check "it posts a new claim" logged "<!-- ouro-claim: session-a -->"
check "it says it has the issue" outputs "claimed #7 as session-a."
check "the comment reads as a renewal (#933)" logged "Claim renewed by session-a: still working on this."
check "and not as somebody starting" lacks "building this now"
check "it says to name who has any added or passed-on part" outputs "comment on the issue who has that part, or that it is free."
same "it asks once where else the cause fits, before anything is built" 1 "$(grep -c "Then look for every other place that sentence is true" "$work/out")"
expect 0 "and the renewed claim is live" ouro "$work/c1/clone" session-a claim 7
check "it says so" outputs "#7 is already claimed by session-a, until"
check "a worker whose issue was claimed for it is asked too" outputs "Then look for every other place that sentence is true"
expect 1 "so another session can't take the issue" ouro "$work/c1/clone" session-b claim 7
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
pushes "https://github.com/ourostack/example/pull/3	ourostack/example	feature"; pushed_at "$((NOW-3600))|2027-01-15T07:00:00Z"
expect 0 "a push keeps this session's claim live" ouro "$work/c1/clone" session-a claim 7
check "it counts from the push" outputs "#7 is already claimed by session-a, until at least 09:00 UTC."
check "it adds no comment" lacks "POST repos/ourostack/example/issues/7/comments"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"; refuse '/pulls[?]'
expect 0 "a claim of its own that may have lapsed is renewed" ouro "$work/c1/clone" session-a claim 7
check "it posts a new claim" logged "<!-- ouro-claim: session-a -->"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
{ claim7 session-a "$OLD" "$OLD_ISO"; ev claim session-b alice "$RECENT" "$RECENT_ISO" https://example.test/c2; second7 session-a; } >"$work/stub/after-comment"
expect 1 "a session that took the lapsed claim first keeps the issue" ouro "$work/c1/clone" session-a claim 7
check "it names that session" outputs "session-b claimed #7 first"
check "and the renewal that came second is deleted" logged "--method DELETE repos/ourostack/example/issues/comments/2"
stub "$(claim7 session-a "$OLD" "$OLD_ISO")"
claim7 session-a "$OLD" "$OLD_ISO" >"$work/stub/after-comment"
expect 1 "a renewal that can't be read back is not reported as made" ouro "$work/c1/clone" session-a claim 7
check "it says to claim again" outputs "could not read it back. Claim it again before you build."

# An issue whose fix is saved as a commit says so to whoever claims it (ourostack/desk#3843).
saved="https://github.com/ourostack/example/commit/$sha"
ready7() { ev ready "${2:-ourostack/example}" "" "${3:-$RECENT}" "${1:-$sha}" https://example.test/ready; }
ready_stub() { stub "$1"; rm -f "$work/stub/commit-pulls" "$work/stub/commit-pulls-refused" "$work/stub/open-pulls"; }
ready_stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ready7; })"
expect 0 "an issue with a finished commit can be claimed once its claim has lapsed" ouro "$work/c1/clone" session-b claim 7
check "the claimant hears that it's built" outputs "#7 is already built: $saved is ready for review. Read https://example.test/ready for what's left, then open the pull request from that commit, and don't build it again: git fetch origin $sha"
check "the claim links the commit, for a worker who only reads the issue" logged "Claimed by session-b: building this now. It's already built: read https://example.test/ready for what's left, then open the pull request with $saved."
check "the claim keeps its marker" logged "<!-- ouro-claim: session-b -->"
handoff_events=$(jq -n --arg sha "$sha" '[
  {body: ("Ready for review: https://github.com/ourostack/example/commit/" + $sha), created_at: "2027-01-15T05:30:00Z", updated_at: "2027-01-15T05:30:00Z", html_url: "https://example.test/ready", author_association: "MEMBER", user: {login: "alice"}},
  {body: "Released by session-a: start from all the newer commits.\n\n<!-- ouro-claim-release: session-a -->", created_at: "2027-01-15T07:50:00Z", html_url: "https://example.test/release", author_association: "MEMBER", user: {login: "alice"}}
]' | events_of)
ready_stub "$handoff_events"
expect 0 "a later release with handoff text and saved work" ouro "$work/c1/clone" session-b claim 7
check "the claim leads with the release and keeps the saved work" logged "Claimed by session-b: building this now. Read https://example.test/release first: it's newer than the saved commit. Saved work: https://example.test/ready ($saved)."
check "the session hears the release first and keeps the saved work" outputs "Read https://example.test/release first: it's newer than the saved commit. Saved work: https://example.test/ready ($saved)."
check "the older commit is not prescribed for a new pull request" lacks_out "open the pull request from that commit"
edited_handoff_events=$(jq -n --arg sha "$sha" '[
  {body: ("Ready for review: https://github.com/ourostack/example/commit/" + $sha), created_at: "2027-01-15T05:30:00Z", updated_at: "2027-01-15T05:30:00Z", html_url: "https://example.test/ready", author_association: "MEMBER", user: {login: "alice"}},
  {body: "Released by session-a: newer instructions.\n\n<!-- ouro-claim-release: session-a -->", created_at: "2027-01-15T05:00:00Z", updated_at: "2027-01-15T07:50:00Z", html_url: "https://example.test/release", author_association: "MEMBER", user: {login: "alice"}}
]' | events_of)
ready_stub "$edited_handoff_events"
expect 0 "a release edited after the saved note" ouro "$work/c1/clone" session-b claim 7
check "the claim leads with the edited release" logged "Claimed by session-b: building this now. Read https://example.test/release first: it's newer than the saved commit. Saved work: https://example.test/ready ($saved)."
check "the session hears the edited release first" outputs "Read https://example.test/release first: it's newer than the saved commit. Saved work: https://example.test/ready ($saved)."
ready_stub "$handoff_events"; echo '[{"state":"open","html_url":"https://example.test/pull/3"}]' >"$work/stub/commit-pulls"
expect 0 "a newer release when the saved commit has a pull request" ouro "$work/c1/clone" session-b claim 7
check "the existing pull request is still reported" outputs "The saved commit has an open pull request: https://example.test/pull/3."
ready_stub "$({ ev ready ourostack/example held "$OLD" "$sha" https://example.test/ready; ev release-info session-a alice "$RECENT" "$RECENT_ISO" https://example.test/release; })"
expect 0 "a newer release when the saved work is held" ouro "$work/c1/clone" session-b claim 7
check "the hold is still reported" outputs "The saved work is held; settle that before using it."
ready_stub "$({ ready7; ev release-info session-a alice "$OLD" "$OLD_ISO" https://example.test/release; })"
expect 0 "a saved note edited after the release" ouro "$work/c1/clone" session-b claim 7
check "the edited saved note keeps the existing claim wording" logged "Claimed by session-b: building this now. It's already built: read https://example.test/ready for what's left, then open the pull request with $saved."
check "the edited saved note keeps the existing session wording" outputs "#7 is already built: $saved is ready for review."
ready_stub "$({ ready7 "$sha" ourostack/example "$OLD"; ev release-info session-a alice "$RECENT" "$RECENT_ISO" https://example.test/ready; })"
expect 0 "a release in the saved note itself" ouro "$work/c1/clone" session-b claim 7
check "the same comment keeps the existing claim wording" logged "Claimed by session-b: building this now. It's already built: read https://example.test/ready for what's left, then open the pull request with $saved."
check "the same comment keeps the existing session wording" outputs "#7 is already built: $saved is ready for review."
ready_stub "$({ ready7 "$sha" ourostack/example "$OLD"; ev release session-a alice "$RECENT" "$RECENT_ISO" https://example.test/release; })"
expect 0 "a later release without handoff text" ouro "$work/c1/clone" session-b claim 7
check "a bare release keeps the existing wording" outputs "#7 is already built: $saved is ready for review."
ready_stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ready7; })"
expect 0 "claiming again" ouro "$work/c1/clone" session-b claim 7
check "says it again" outputs "#7 is already built: $saved"
ready_stub "$({ claim7 session-a; ready7; })"
expect 0 "a takeover of finished work" ouro "$work/c1/clone" session-b claim 7 --take-over "it can't publish"
check "says it's built" outputs "#7 is already built: $saved"
check "and links the commit on the issue" grep -qxF "It's already built: read https://example.test/ready for what's left, then open the pull request with $saved." "$work/stub/log"
older=fedcba9876543210fedcba9876543210fedcba98
ready_stub "$({ ready7; ready7 "$older" ourostack/example "$OLD"; ready7 "$older" ourostack/other "$NOW"; })"
expect 0 "of several ready commits" ouro "$work/c1/clone" session-b claim 7
check "the newest in this repository is the one" outputs "#7 is already built: $saved"
ready_stub "$(ready7)"; echo '[{"state":"closed","merged_at":null,"html_url":"https://example.test/pull/2"},{"state":"open","merged_at":null,"html_url":"https://example.test/pull/3"}]' >"$work/stub/commit-pulls"
expect 0 "a ready commit that already has a pull request" ouro "$work/c1/clone" session-b claim 7
check "points to the pull request that's open" outputs "#7 already has a pull request: https://example.test/pull/3"
check "and asks for no second one" lacks_out "git fetch origin"
ready_stub "$(ready7)"; echo '[{"state":"closed","merged_at":"2027-01-01T00:00:00Z","html_url":"https://example.test/pull/2"}]' >"$work/stub/commit-pulls"
expect 0 "a ready commit that merged, on an issue that's open" ouro "$work/c1/clone" session-b claim 7
check "says to look at what's still wrong" outputs "An earlier fix for #7 merged in https://example.test/pull/2, and the issue is still open."
check "and doesn't say it's built" lacks_out "already built"
# Branches built on the commit contain it too, so GitHub lists their pull requests with it (#914).
pull_of() { # pull_of <number> <open|merged> <head> [<base>]
  jq -nc --arg n "$1" --arg how "$2" --arg head "$3" --arg base "${4:-main}" '{state: (if $how == "open" then "open" else "closed" end),
    merged_at: (if $how == "merged" then "2027-01-01T00:00:00Z" else null end), html_url: ("https://example.test/pull/" + $n), head: {sha: $head}, base: {ref: $base, repo: {default_branch: "main"}}}'
}
ready_stub "$(ready7)"; { pull_of 3 open "$older"; pull_of 4 open "$older" feature; pull_of 2 merged "$sha"; } | jq -s . >"$work/stub/commit-pulls"
expect 0 "a ready commit that merged, with open pull requests built on it" ouro "$work/c1/clone" session-b claim 7
check "names the one that merged" outputs "An earlier fix for #7 merged in https://example.test/pull/2, and the issue is still open."
check "and on the issue too" logged "Claimed by session-b: building this now. An earlier fix merged in https://example.test/pull/2."
ready_stub "$(ready7)"; { pull_of 3 open "$older"; pull_of 4 open "$sha"; } | jq -s . >"$work/stub/commit-pulls"
expect 0 "a ready commit in several open pull requests" ouro "$work/c1/clone" session-b claim 7
check "names the one that ends at it" outputs "#7 already has a pull request: https://example.test/pull/4. Carry on there, and don't build it again."
ready_stub "$(ready7)"; { pull_of 2 merged "$sha" feature; pull_of 3 open "$older"; } | jq -s . >"$work/stub/commit-pulls"
expect 0 "a ready commit that merged only into another branch" ouro "$work/c1/clone" session-b claim 7
check "names the open one that brings it to main" outputs "#7 already has a pull request: https://example.test/pull/3."
ready_stub "$(ready7)"; pull_of 2 merged "$sha" feature | jq -s . >"$work/stub/commit-pulls"
expect 0 "a ready commit that merged only into another branch, with nothing open" ouro "$work/c1/clone" session-b claim 7
check "says it isn't on main" outputs "An earlier fix for #7 merged in https://example.test/pull/2, but only into the branch feature, and the issue is still open."
ready_stub "$(ready7)"; pull_of 2 merged "$sha" | jq -s . >"$work/stub/commit-pulls"
pushes "https://github.com/ourostack/example/pull/4	ourostack/example	feature"; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "a ready commit that merged, with an open pull request that mentions the issue" ouro "$work/c1/clone" session-b claim 7
check "the comment names both" logged "An earlier fix merged in https://example.test/pull/2. Look at https://github.com/ourostack/example/pull/4 first: it's open and mentions this issue."
check "names both" outputs "An earlier fix for #7 merged in https://example.test/pull/2, and the issue is still open. Check what's still wrong before you build. Look at https://github.com/ourostack/example/pull/4 first"
ready_stub "$(ev ready ourostack/example held "$RECENT" "$sha" https://example.test/ready)"
expect 0 "saved work that's held" ouro "$work/c1/clone" session-b claim 7
check "says so" outputs "#7 has saved work, but it's blocked or waiting: read https://example.test/ready."
check "and doesn't say to publish it" lacks_out "open the pull request"
echo '[{"state":"open","merged_at":null,"html_url":"https://example.test/pull/3"}]' >"$work/stub/commit-pulls"
expect 0 "held work that has a pull request" ouro "$work/c1/clone" session-b claim 7
check "says both" outputs "#7 already has a pull request, https://example.test/pull/3, but it's blocked or waiting: read https://example.test/ready."
ready_stub "$(ready7)"; touch "$work/stub/commit-pulls-refused"
expect 0 "saved work whose pull requests can't be read" ouro "$work/c1/clone" session-b claim 7
check "says to look for one" outputs "but its pull requests couldn't be read."
check "and doesn't say to open one" lacks_out "open the pull request"
ready_stub "$(ready7)"; pushes "https://github.com/ourostack/example/pull/4	ourostack/example	feature"; pushed_at "$RECENT|$RECENT_ISO"
expect 0 "a ready commit on an issue an open pull request mentions" ouro "$work/c1/clone" session-b claim 7
check "says to look there first" outputs "Look at https://github.com/ourostack/example/pull/4 first"
check "and still gives the commit" outputs "#7 is already built: $saved"
check "and the comment says to look there first" logged "building this now. Look at https://github.com/ourostack/example/pull/4 first: it's open and mentions this issue. If it doesn't have this work: it's already built, so read https://example.test/ready for what's left, then open the pull request with $saved."
# The saved commit is one build, and the open pull request that fixes the issue is another (#933).
ready_stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ready7; })"; pushed_at "$((OLD-60))|2027-01-15T04:59:00Z"
{ open_pull 4 "Relates to #7."; open_pull 5 "Fixes #77."; open_pull 6 "Fixes #7, and more."; } | jq -s . >"$work/stub/open-pulls"
expect 0 "renewing a claim on an issue that another open pull request fixes" ouro "$work/c1/clone" session-a claim 7
check "the comment names the one that fixes it" logged "Claim renewed by session-a: still working on this. https://github.com/ourostack/example/pull/6 is open and says it fixes this. Another build is saved: https://example.test/ready ($saved)."
check "and tells nobody to open one" lacks "open the pull request"
check "the session hears the same" outputs "#7 already has an open pull request that says it fixes it: https://github.com/ourostack/example/pull/6."
check "and isn't told to open one" lacks_out "open the pull request"
for says in "Fixes https://github.com/ourostack/example/issues/7" "Closes: ourostack/example#7."; do
  open_pull 6 "$says" | jq -s . >"$work/stub/open-pulls"; stub "$(ready7)"; pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "one that says $says" ouro "$work/c1/clone" session-b claim 7
  check "fixes it too" logged "https://github.com/ourostack/example/pull/6 is open and says it fixes this."
done
for says in "Fixes https://github.com/ourostack/other/issues/7" "Fixes https://github.com/ourostack/example/issues/70" "Part of #7"; do
  open_pull 6 "$says" | jq -s . >"$work/stub/open-pulls"; stub "$(ready7)"; pushed_at "$RECENT|$RECENT_ISO"
  expect 0 "one that says $says" ouro "$work/c1/clone" session-b claim 7
  check "doesn't" lacks "says it fixes this"
done
open_pull 6 "Fixes #7" | jq -s . >"$work/stub/open-pulls"
stub "$({ claim7 session-a "$OLD" "$OLD_ISO"; ready7; })"; refuse /activity
expect 0 "one whose pushes can't be read" ouro "$work/c1/clone" session-a claim 7
check "is still named" logged "https://github.com/ourostack/example/pull/6 is open and says it fixes this."
stub "$(ready7)"
expect 0 "one with no push on record" ouro "$work/c1/clone" session-b claim 7
check "is named as well" logged "https://github.com/ourostack/example/pull/6 is open and says it fixes this."
stub "$(ev ready ourostack/example held "$RECENT" "$sha" https://example.test/ready)"
expect 0 "one beside work that's held" ouro "$work/c1/clone" session-b claim 7
check "is in the comment" logged "read https://example.test/ready before you use it. Look at https://github.com/ourostack/example/pull/6 first: it's open and says it fixes this issue."
stub "$(ready7)"; touch "$work/stub/commit-pulls-refused"
expect 0 "one beside a commit whose pull requests can't be read" ouro "$work/c1/clone" session-b claim 7
check "is in the comment too" logged "read https://example.test/ready before you build. Look at https://github.com/ourostack/example/pull/6 first: it's open and says it fixes this issue."
rm -f "$work/stub/commit-pulls-refused"
stub "$({ ready7; ev release-info session-a alice "$((RECENT+60))" now https://example.test/release; })"
expect 0 "one beside a newer release" ouro "$work/c1/clone" session-b claim 7
check "comes after the release" logged "Saved work: https://example.test/ready ($saved). Look at https://github.com/ourostack/example/pull/6 too: it's open and says it fixes this issue."
jq '[.[] | {state: "open", merged_at: null, html_url}]' "$work/stub/open-pulls" >"$work/stub/commit-pulls"
stub "$({ ready7; ev release-info session-a alice "$((RECENT+60))" now https://example.test/release; })"
expect 0 "one that has the commit, beside a newer release" ouro "$work/c1/clone" session-b claim 7
check "is named once" lacks "pull/6 too"
rm -f "$work/stub/commit-pulls"
rm -f "$work/stub/open-pulls"
ready_stub ""
expect 0 "an issue with no ready commit" ouro "$work/c1/clone" session-b claim 7
check "is claimed as before" logged "Claimed by session-b: building this now."
check "with nothing about finished work" lacks_out "already built"

# --take-over: a reason and a session name are needed; with both, it overrides a live claim.
stub "$(claim7 session-a)"
expect 2 "--take-over with an empty reason fails" ouro "$work/c1/clone" session-b --take-over "" --body-file "$body"
check "it says it needs a reason" outputs "--take-over needs a reason"
expect 2 "--take-over with a blank reason fails" ouro "$work/c1/clone" session-b --take-over "   " --body-file "$body"
expect 2 "--take-over without a session name fails" ouro "$work/c1/clone" "" --take-over "plan changed" --body-file "$body"
check "it says it needs a session name" outputs "--take-over needs a session name"
check "it posts nothing" lacks "--method POST repos/ourostack/example/issues/7/comments"
new_repo "$work/t1"
stub "$(claim7 session-a)"
expect 0 "--take-over with a reason takes a live claim over and proceeds" ouro "$work/t1/clone" session-b --take-over "session-a stopped at the plan" --body-file "$body"
check "the takeover is posted, with the reason" logged "Taken over by session-b from session-a: session-a stopped at the plan"
check "it carries the marker for the new session" logged "<!-- ouro-claim: session-b -->"
check "it says so" outputs "took #7 over from session-a."
check "the branch is pushed" pushed "$work/t1" feature
check "the PR is opened" logged "pr create"
# ourostack/poopalz#467, 31 December: the branch was pushed, GitHub refused the pull request, and nobody tried again (#1252).
creates() { [ "$(grep -c '^pr create --base' "$work/stub/log")" = "$1" ]; }
for error in "pull request create failed: GraphQL: was submitted too quickly (createPullRequest)" "GraphQL: API rate limit already exceeded for user ID 1." "HTTP 403: You have exceeded a secondary rate limit and have been temporarily blocked from content creation."; do
  new_repo "$work/t2"
  stub "$(claim7 session-b)"; echo "$error" >"$work/stub/create-error"; echo 2 >"$work/stub/create-fails"
  OURO_PR_CREATE_SECONDS=0 expect 0 "a pull request GitHub refuses for now is opened once it takes posts again: ${error:0:40}" ouro "$work/t2/clone" session-b --body-file "$body"
  check "it asked until it was taken" creates 3
  check "it says that it waits, once" test "$(grep -c "tries again every" "$work/out")" = 1
  check "it goes on with the link it got" outputs "https://github.com/ourostack/example/pull/9"
done
new_repo "$work/t2"
stub "$(claim7 session-b)"; echo 9 >"$work/stub/create-fails"
OURO_PR_CREATE_SECONDS=0 OURO_PR_CREATE_TRIES=3 expect 1 "it gives up in the end" ouro "$work/t2/clone" session-b --body-file "$body"
check "after as many tries as it has" creates 3
check "it says there's no pull request" outputs "there's no pull request yet"
new_repo "$work/t2"
stub "$(claim7 session-b)"; echo "a pull request for branch \"feature\" already exists" >"$work/stub/create-error"; echo 1 >"$work/stub/create-fails"
OURO_PR_CREATE_SECONDS=0 expect 1 "any other failure ends it" ouro "$work/t2/clone" session-b --body-file "$body"
check "at the first try" creates 1
check "with what GitHub said" outputs "already exists"
new_repo "$work/t2"
stub "$(claim7 session-b)"; echo "pull request update failed: You have exceeded a secondary rate limit" >"$work/stub/create-error"; echo 1 >"$work/stub/create-fails"
OURO_PR_CREATE_SECONDS=0 expect 1 "a refusal over its labels, once it's open, ends it" ouro "$work/t2/clone" session-b --body-file "$body"
check "at the first try too" creates 1
meanwhile() { printf '[{"url":"https://github.com/ourostack/example/pull/8","title":"T","body":"Fixes #%s","createdAt":"%s"}]\n' "$1" "$2" >"$work/stub/opened-meanwhile"; }
echo "HTTP 403: secondary rate limit" >"$work/stub/create-error"
new_repo "$work/t2"
stub "$(claim7 session-b)"; echo 2 >"$work/stub/create-fails"; meanwhile 7 2099-01-01T00:00:00Z
OURO_PR_CREATE_SECONDS=0 expect 1 "another pull request for the issue, opened during the wait, ends it" ouro "$work/t2/clone" session-b --body-file "$body"
check "it names that one" outputs "https://github.com/ourostack/example/pull/8 opened meanwhile"
for one in "71 2099-01-01T00:00:00Z" "7 2020-01-01T00:00:00Z"; do
  new_repo "$work/t2"
  stub "$(claim7 session-b)"; echo 2 >"$work/stub/create-fails"; meanwhile ${one% *} "${one#* }"
  OURO_PR_CREATE_SECONDS=0 expect 0 "one for another issue, or from before, doesn't: $one" ouro "$work/t2/clone" session-b --body-file "$body"
done
rm -f "$work/stub/opened-meanwhile"
rm -f "$work/stub/create-fails" "$work/stub/create-error"
new_repo "$work/t3"
stub "$(claim7 session-a)"; refuse 'POST .*/assignees'
expect 0 "a refused assignment doesn't stop the publish" ouro "$work/t3/clone" session-b --take-over "stopped" --body-file "$body"
check "the PR is still opened" logged "pr create"
check "it says what finishes the assignment" outputs "Run gh ouro-pr claim https://github.com/ourostack/example/issues/7 --as session-b to finish."
new_repo "$work/t4"
stub "$(claim7 session-a)"; echo alice >"$work/stub/assignees"
{ claim7 session-a; ev by session-c bob "$NOW" now u2; ev takeover session-c session-a "$NOW" now u2; ev takeover session-b session-a "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 0 "a publish whose takeover came second goes on" ouro "$work/t4/clone" session-b --take-over "stopped" --body-file "$body"
check "it says who has the issue" outputs "#7 is claimed by session-c since now"
check "and the branch and its pull request are there" pushed "$work/t4" feature
check "which opens" logged "pr create"
check "an account assigned before it stays" lacks "--method DELETE repos/ourostack/example/issues/7/assignees"
new_repo "$work/t6"
stub "$(claim7 session-a)"; refuse 'POST .*/comments'
expect 0 "a publish whose takeover GitHub refuses goes on" ouro "$work/t6/clone" session-b --take-over "stopped" --body-file "$body"
check "it says who has the issue still" outputs "#7 is claimed by session-a since $RECENT_ISO"
check "and the pull request opens" logged "pr create"
new_repo "$work/t2"
stub "$(claim7 session-a)"
expect 0 "--take-over in a dry run only prints" ouro "$work/t2/clone" session-b --take-over "plan changed" --dry-run --body-file "$body"
check "the takeover is printed, not posted" outputs "a commit that says: Taken over by session-b from session-a: plan changed"
check "nothing is pushed" not_pushed "$work/t2" feature
# A piece of a larger issue takes nothing from whoever holds the whole, and tells them nothing (#1045).
printf 'Part of #7\n\nCaught by: a test\n' >"$work/piece.md"
for how in "" "stopped"; do
  rm -rf "$work/t5"; new_repo "$work/t5"
  stub "$(claim7 session-a)"
  expect 0 "publishing a piece of an issue somebody holds${how:+, with --take-over}" ouro "$work/t5/clone" session-b ${how:+--take-over "$how"} --body-file "$work/piece.md"
  check "opens the PR" logged "pr create"
  check "comments nothing on the issue" lacks "--method POST repos/ourostack/example/issues/7/comments"
  check "and assigns nobody" lacks "--method POST repos/ourostack/example/issues/7/assignees"
done
stub "$(claim7 session-a)"
expect 0 "claim --take-over takes the issue over" ouro "$work/c1/clone" session-b claim 7 --take-over "stopped"
check "whoever takes it over is asked where else the cause fits" outputs "Then look for every other place that sentence is true"
check "the taker is assigned" logged "--method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
check "the takeover is posted, with the marker" logged "Taken over by session-b from session-a: stopped"
same "a takeover assigns in the very next call too" "api --method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice --jq [.assignees[].login] | join(\",\")" "$(after_claim session-b)"
check "no separate claim is posted" lacks "Claimed by session-b"
stub "$(claim7 session-a)"
expect 0 "the named holder can be taken over" ouro "$work/c1/clone" session-b claim 7 --take-over "stopped" --from session-a
check "the takeover names the expected holder" logged "Taken over by session-b from session-a: stopped"
: >"$work/stub/log"
expect 1 "a stale expected holder cannot be taken over" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from session-a
check "it names the new holder and when" outputs "#7 is claimed by session-b since now"
check "the stale takeover posts nothing" lacks "--method POST"
check "the stale takeover deletes nothing" lacks "--method DELETE"
same "the new holder keeps the claim" "session-b" "$(status "$NOW" "$LAPSE" <"$work/stub/events" | cut -d'|' -f2)"
stub "$(claim7 session-a; ev by session-b alice "$NOW" now u2; ev takeover session-b session-a "$NOW" now u2)"
expect 0 "whoever was taken over lets go of nothing" ouro "$work/c1/clone" session-a release 7 "not mine to do"
check "it is told so" outputs "#7 is not claimed by session-a"
expect 0 "the taker lets it go too" ouro "$work/c1/clone" session-b release 7 "given back"
check "then nobody has it" logged "<!-- ouro-claim-release: session-b -->"
stub "$(claim7 session-b "$OLD" "$OLD_ISO")"
expect 1 "a different lapsed holder is not replaced" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from session-a
check "the lapsed holder is named" outputs "#7 is claimed by session-b since $OLD_ISO"
check "a lapsed mismatch writes nothing" lacks "--method POST"
stub "$(claim7 session-c)"
expect 1 "the current session cannot bypass a stale expected holder" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from session-a
check "an own-claim mismatch writes nothing" lacks "--method POST"
stub ""
expect 1 "a missing expected claim is not replaced" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from session-a
check "the missing claim is explained" outputs "#7 has no claim; expected session-a"
check "a missing claim writes nothing" lacks "--method POST"
expect 2 "--from needs a takeover" ouro "$work/c1/clone" session-c claim 7 --from session-a
expect 2 "--from needs a holder" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from --dry-run
expect 2 "--from rejects invalid names" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from "session a"
expect 2 "--from cannot be repeated" ouro "$work/c1/clone" session-c claim 7 --take-over "stopped" --from session-a --from session-b
expect 2 "--from is not a publish option" ouro "$work/c1/clone" session-c --take-over "stopped" --from session-a --body-file "$body"
stub "$(claim7 session-a)"
{ claim7 session-a; ev by session-c bob "$NOW" now u2; ev takeover session-c session-a "$NOW" now u2; ev takeover session-b session-a "$NOW" now "https://example.test/7#issuecomment-2"; } >"$work/stub/after-comment"
expect 1 "of two sessions taking an issue over together, the second stops" ouro "$work/c1/clone" session-b claim 7 --take-over "stopped" --from session-a
check "it names the first" outputs "session-c claimed #7 first"
check "its takeover is deleted" lacks_event "session-b"
check "its account comes off, since the first is another's" logged "--method DELETE repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub "$(claim7 session-a)"
claim7 session-a >"$work/stub/after-comment"
expect 1 "a takeover GitHub doesn't show yet is not taken for a lost one" ouro "$work/c1/clone" session-b claim 7 --take-over "stopped"
check "it says to claim again" outputs "could not read it back. Claim it again before you build."
check "it deletes nothing" lacks "DELETE"
stub "$(claim7 session-a)"
{ claim7 session-a; ev by session-b alice "$NOW" now u2; ev takeover session-b session-a "$NOW" now u2; } >"$work/stub/after-read"
expect 0 "a takeover another run of the same session just made is enough" ouro "$work/c1/clone" session-b claim 7 --take-over "handed to me" --from session-a
check "it isn't posted twice" lacks "--method POST repos/ourostack/example/issues/7/comments"
check "the taker is still assigned" logged "--method POST repos/ourostack/example/issues/7/assignees -f assignees[]=alice"
stub "$(claim7 session-a)"
{ claim7 session-a; ev by session-c bob "$NOW" now u2; ev takeover session-c session-a "$NOW" now u2; } >"$work/stub/after-read"
expect 1 "a takeover another session just made stops this one" ouro "$work/c1/clone" session-b claim 7 --take-over "handed to me" --from session-a
check "it names who has it" outputs "session-c claimed #7 first"
check "nothing is posted over it" lacks "--method POST"

# A PR that fixes something names the check that now notices the break first: a "Caught by:" line, refused without one
# before anything is pushed.
fix_of() { lib fix_reason "$1" "$2" "$3"; } # fix_of <title> <branch> <body file>
printf 'Build the thing.\n' >"$work/plain.md"
printf 'Fixes #12\n' >"$work/fixes.md"
printf 'This fixes ourostack/example#12 for good.\n' >"$work/fixes-other.md"
printf 'Closes #12\n' >"$work/closes.md"
same "a plain title, branch and body fix nothing" "" "$(fix_of "Build the thing" feature "$work/plain.md")"
same "a title that starts with Fix is a fix" "the title starts with a fix word" "$(fix_of "Fix the crash on launch" feature "$work/plain.md")"
same "a conventional fix: title is a fix" "the title starts with a fix word" "$(fix_of "fix(ui): wheel off its circle" feature "$work/plain.md")"
same "a Hotfix title is a fix" "the title starts with a fix word" "$(fix_of "Hotfix the release" feature "$work/plain.md")"
same "a fix/ branch is a fix" "the branch is named for a fix" "$(fix_of "Wheel stays on its circle" fix/wheel "$work/plain.md")"
same "a fix- segment in a branch is a fix" "the branch is named for a fix" "$(fix_of "Wheel stays on its circle" ari/fix-wheel "$work/plain.md")"
same "fixture and prefix in a branch are not fixes" "" "$(fix_of "Update the fixture" ari/fixture-prefix "$work/plain.md")"
same "a body that fixes an issue is a fix" "the body fixes an issue" "$(fix_of "Wheel stays on its circle" feature "$work/fixes.md")"
same "fixing another repository's issue is a fix too" "the body fixes an issue" "$(fix_of "Wheel stays on its circle" feature "$work/fixes-other.md")"
same "closing an issue is not by itself a fix" "" "$(fix_of "Add the dark theme" feature "$work/closes.md")"
caught() { printf '%s\n' "$1" >"$work/caught.md"; if lib caught_by_ok "$work/caught.md"; then echo yes; else echo no; fi; }
same "a Caught by line naming a check passes" yes "$(caught $'Fixes #12\n\nCaught by: rotation rule in the UI check')"
same "Caught by: none with a reason passes" yes "$(caught 'Caught by: none, the copy was hand-written and no test reads it')"
same "the line is matched without regard to case" yes "$(caught 'caught by: corpus row in the media tests')"
same "no Caught by line fails" no "$(caught 'Fixes #12')"
same "an empty Caught by line fails" no "$(caught 'Caught by:   ')"
same "Caught by: none without a reason fails" no "$(caught 'Caught by: none')"
same "Caught by: none. without a reason fails" no "$(caught 'Caught by: None.')"
same "Caught by inside a sentence does not count" no "$(caught 'It is not Caught by: anything yet')"

printf 'Fixes #7\n' >"$work/no-caught.md"
new_repo "$work/k1"
stub ""
expect 1 "a fix without a Caught by line is refused" ouro "$work/k1/clone" "" --body-file "$work/no-caught.md"
check "the refusal says why it is a fix and teaches the line" outputs "ouro-pr: this PR fixes something (the body fixes an issue), so its body needs a line naming the check that now notices this break before a person does:"
check "it shows both forms of the line" bash -c "grep -qF 'Caught by: <the test or check, and where it runs>' '$work/out' && grep -qF 'Caught by: none, <why no check can notice it>' '$work/out'"
check "nothing was pushed for a fix without the line" not_pushed "$work/k1" feature
check "no PR was opened for a fix without the line" lacks "pr create"
new_repo "$work/k2"
stub ""
expect 1 "a Fix title without the line is refused" ouro "$work/k2/clone" "" --title "Fix the crash" --body-file "$work/plain.md"
check "the title is named as the reason" outputs "(the title starts with a fix word)"
new_repo "$work/k3"
git -C "$work/k3/clone" branch -q -m fix/crash
stub ""
expect 1 "a fix/ branch without the line is refused" ouro "$work/k3/clone" "" --body-file "$work/plain.md"
new_repo "$work/k4"
stub ""
printf 'Fixes #7\n\nCaught by: none\n' >"$work/none.md"
expect 1 "Caught by: none without a reason is refused" ouro "$work/k4/clone" "" --body-file "$work/none.md"
check "nothing was pushed for a bare none" not_pushed "$work/k4" feature
new_repo "$work/k5"
stub ""
printf 'Fixes #7\n\nCaught by: none, only a person can judge the wording\n' >"$work/none-why.md"
expect 0 "Caught by: none with a reason opens the PR" ouro "$work/k5/clone" "" --body-file "$work/none-why.md"
check "the fix with a reason is pushed" pushed "$work/k5" feature
new_repo "$work/k6"
stub ""
expect 1 "a dry run of a fix without the line refuses too" ouro "$work/k6/clone" "" --dry-run --body-file "$work/no-caught.md"
new_repo "$work/k7"
stub ""
expect 0 "a probe needs no Caught by line" ouro "$work/k7/clone" "" --probe --body-file "$work/no-caught.md"
new_repo "$work/k8"
git -C "$work/k8/clone" commit -q --amend --allow-empty -m "Fix the crash" -m "Fixes #7"
stub ""
expect 1 "a fix whose body comes from its commit is refused without the line" ouro "$work/k8/clone" ""
new_repo "$work/k9"
git -C "$work/k9/clone" commit -q --amend --allow-empty -m "Fix the crash" -m "Caught by: crash test in launch.test.ts"
stub ""
expect 0 "a fix whose commit carries the line opens the PR" ouro "$work/k9/clone" ""

# A closing word before an open pull request becomes "Relates to" in the body, and the PR still opens (ouroboros#4229).
closes_pull() { # <what> <body> <the body it opens with> [fail]
  rm -rf "$work/c1"; new_repo "$work/c1"
  stub "" open "${4:-}"
  printf '%s\n\nCaught by: a test\nRead by: Sam\n' "$2" >"$work/closes-pull.md"
  expect 0 "$1: the PR opens" ouro "$work/c1/clone" "" --dry-run --body-file "$work/closes-pull.md"
  printf '%s\n\nCaught by: a test\nRead by: Sam\n' "$3" >"$work/opens-with.md"
  same "$1: the body" "$(cat "$work/opens-with.md")" "$(sed -n '/^ouro-pr: body would be:$/,/^Read by: Sam$/p' "$work/out" | sed 1d)"
}
closes_pull "a colon and another repository" 'It waits behind the failures it fixes: ourostack/other#21 is one.' 'It waits behind the failures it Relates to ourostack/other#21 is one.'
check "it says so" outputs 'an open pull request (ourostack/other#21), so merging this would close that one. This PR opens with "Relates to" there instead.'
closes_pull "links" $'resolved https://github.com/ourostack/example/pull/21\ncloses [the "old" one](https://github.com/ourostack/example/pull/21)' $'Relates to https://github.com/ourostack/example/pull/21\nRelates to [the "old" one](https://github.com/ourostack/example/pull/21)'
closes_pull "a line break stays" $'It fixes\n#21 too.' $'It Relates to\n#21 too.'
unchanged=$'Fixes #7, closes #22, fixes: #211, see #21.\n\n## Fixes\n\n#21 came first. Never write `fixes: #21` or:\n\n```\nfixes #21\n```\n\n~~~\nfixes #21\n~~~'
closes_pull "issues, closed pull requests, other paragraphs and code keep their words" "$unchanged" "$unchanged"
check "nothing is said" silent "closing word"
closes_pull "backticks in a sentence hide nothing" $'Wrap it in ``` marks.\n\nFixes #21' $'Wrap it in ``` marks.\n\nRelates to #21'
closes_pull "code that ends hides nothing after it" $'```make``` is the command.\n\n1. ```\n   fixes #21\n   ```\n\nFixes #21' $'```make``` is the command.\n\n1. ```\n   fixes #21\n   ```\n\nRelates to #21'
closes_pull "GitHub doesn't answer" 'Fixes #21.' 'Fixes #21.' fail
check "it says GitHub didn't" outputs "GitHub didn't say whether #21 is a pull request"
printf '#!/usr/bin/env bash\ncase "$*" in *"--arg re "*) exit 3 ;; esac\nexec %q "$@"\n' "$(command -v jq)" >"$work/bin/jq"; chmod +x "$work/bin/jq"
closes_pull "a check that breaks" 'Fixes #21.' 'Fixes #21.'
check "it says it couldn't check" outputs "couldn't check whether this text would close another pull request"
rm "$work/bin/jq"
new_repo "$work/c2"
git -C "$work/c2/clone" commit -q --amend --allow-empty -m "Add one" -m "Fixes #21"
stub ""
printf 'An open fence.\n\n```\nand its code\n' >"$work/open-fence.md"
expect 0 "a commit message that closes one: the PR opens" ouro "$work/c2/clone" "" --dry-run --body-file "$work/open-fence.md"
check "it asks for the commit message to be reworded" outputs 'would close that one. Reword a commit message, which this leaves as it is.'

# What GitHub now has is shown after publishing, so its writer can spot another session's text (desk#3927).
new_repo "$work/p1"
stub ""
printf '%s' '{"title":"Water the beds","body":"## Why\r\n\r\n<!-- a\r\nnote -->\r\n<!-- status --> #7 lost the times.\r\nMore."}' >"$work/stub/published"
expect 0 "another session's text is published all the same" ouro "$work/p1/clone" "" --title "Add one" --body-file "$work/plain.md"
check "the title and first line of prose are read back" outputs "on GitHub it's titled \"Water the beds\", and its description starts \"#7 lost the times.\". If that"
same "once, among the last lines" "1 1" "$(grep -c "on GitHub it's" "$work/out") $(tail -n 4 "$work/out" | grep -c "on GitHub it's")"
printf '{"title":"Add one","body":"## Why"}' >"$work/stub/published"
expect 0 "a probe is read back too" ouro "$work/p1/clone" "" --probe --body-file "$work/plain.md"
check "a description that is only a heading shows it" outputs "its description starts \"## Why\"."
printf '{"title":"Add one","body":null}' >"$work/stub/published"
expect 0 "an empty description is shown too" ouro "$work/p1/clone" "" --body-file "$work/plain.md"
check "it says it's empty" outputs "its description is empty."
rm "$work/stub/published"
expect 0 "text that can't be read back doesn't fail the publish" ouro "$work/p1/clone" "" --body-file "$work/plain.md"
check "it says to look" outputs "couldn't read the title and description back, so check that they're yours: gh pr view"
printf '{"title":"Add one","body":"The times."}' >"$work/stub/published"
printf '%s' '{"number":9,"state":"OPEN","url":"https://github.com/ourostack/example/pull/9","baseRefName":"main","comments":[]}' >"$work/stub/pr"
expect 0 "a run on a PR that's already open passes" ouro "$work/p1/clone" "" --body-file "$work/plain.md"
check "it says the text given wasn't used" outputs "starts \"The times.\". It was already open, so the title or description you gave wasn't used."
expect 0 "so does one given no text" ouro "$work/p1/clone" ""
check "which says only what's there" outputs "starts \"The times.\". If that isn't what you meant"
rm "$work/stub/published" "$work/stub/pr"

# A session name is plain: it goes into comments and markers.
stub ""
expect 2 "a session name with a space is refused" ouro "$work/c1/clone" "bad name" claim 7

rm -f "$work/stub/fail"

# Commits a push rule refuses (#742). The origin refuses them with the pattern of the rule itself, as GitHub does.
rule="$here/../../no-ai-trailer/ruleset-queue-push.json"
credit='Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>'
new_repo "$work/credit"
clone="$work/credit/clone"
jq '.rules' "$rule" >"$work/stub/rules"
cat >"$work/credit/origin.git/hooks/pre-receive" <<HOOK
#!/usr/bin/env bash
while read -r _ new _; do
  for c in \$(git rev-list "\$new" --not --all); do
    if git log -1 --format=%B "\$c" | jq -Rse --slurpfile r "$rule" 'test(\$r[0].rules[0].parameters.pattern)' >/dev/null; then
      echo "refused: \$c credits a bot" >&2; exit 1
    fi
  done
done
HOOK
chmod +x "$work/credit/origin.git/hooks/pre-receive"
credited_commit() { # credited_commit <file> <subject>
  echo "$1" >"$clone/$1"; git -C "$clone" add "$1"
  GIT_AUTHOR_NAME="A Worker" GIT_AUTHOR_EMAIL=w@example.com GIT_AUTHOR_DATE="1790000000 +0200" GIT_COMMITTER_DATE="1790000100 -0700" \
    git -C "$clone" commit -q -m "$2" -m "Why it changed.

Desk-Task: a/b
$credit"
}
credited_commit one "First change"
echo two >"$clone/two"; git -C "$clone" add two; git -C "$clone" commit -q -m "Second change"
printf 'Adds one and two.\n' >"$work/plain.md"
before=$(git -C "$clone" rev-parse HEAD)
expect 1 "the push rule refuses the credited commits themselves" git -C "$clone" push -q origin HEAD:refs/heads/original
stub ""
expect 1 "a branch with a commit the rule refuses isn't published" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md"
check "it says nothing was pushed, and why" outputs "nothing was pushed. ourostack/example refuses the AI or bot credit in these commits:"
same "it names the one commit" "  $(git -C "$clone" log -1 --format='%h %s' HEAD~1)" "$(grep -E '^  [0-9a-f]{7,} ' "$work/out")"
check "it says which line to keep" outputs "Keep only this exact line, where Copilot's cloud added it, and never write it yourself: Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"
same "the local branch is unchanged" "$before" "$(git -C "$clone" rev-parse HEAD)"
same "GitHub has no such branch" "" "$(git --git-dir="$work/credit/origin.git" branch --list feature)"
: >"$work/stub/rules-fail"
git -C "$clone" checkout -q -b unread main
credited_commit four "Fourth change {403}"
stub ""
expect 1 "when the rules can't be read the commits go out as they are, and GitHub's rule still decides" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md"
check "it says it could not look" outputs "could not read ourostack/example's push rules"
check "GitHub's rule refused them" outputs "credits a bot"
rm -f "$work/stub/rules-fail" "$work/stub/rules"

# A branch pushed before the rule, published from a clone that never fetched it: only commits GitHub lacks count.
jq '.rules' "$rule" >"$work/stub/rules"
new_repo "$work/old"
clone="$work/old/clone"
credited_commit one "Before the rule"
git -C "$clone" push -q origin feature
git -C "$clone" update-ref -d refs/remotes/origin/feature
echo two >"$clone/two"; git -C "$clone" add two; git -C "$clone" commit -q -m "After it"
stub ""
expect 0 "a branch pushed before the rule still takes new commits" ouro "$clone" session-b --title "Add two" --body-file "$work/plain.md"
same "they go out as they are" "$(git -C "$clone" rev-parse HEAD)" "$(git --git-dir="$work/old/origin.git" rev-parse feature)"
rm -f "$work/stub/rules"

# Another session in the same clone moves origin/main while this one fetches it (#1305). Git runs this hook once it has read
# the old origin/main and before it writes the new one.
new_repo "$work/busy"
clone="$work/busy/clone"
git clone -q -b main "$work/busy/origin.git" "$work/busy/other"
cat >"$work/busy/move" <<EOF
#!/bin/bash
unset GIT_DIR
in_clone() { git --git-dir="$clone/.git" -c user.name=t -c user.email=t@example.com "\$@"; }
old=\$(in_clone rev-parse refs/remotes/origin/main)
new=\$(in_clone commit-tree -p "\$old" -m moved "\$old^{tree}")
in_clone update-ref refs/remotes/origin/main "\$new" && echo moved >>"$work/busy/moves"
exec "\$@"
EOF
chmod +x "$work/busy/move"
git config --file "$work/busy/config" uploadpack.packObjectsHook "$work/busy/move"
main_moves() { # a commit on GitHub's main that the clone lacks, so that Git has something to fetch
  git -C "$work/busy/other" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "$1"
  git -C "$work/busy/other" push -q origin HEAD:main
  : >"$work/busy/moves"
}
busy() { GIT_CONFIG_GLOBAL="$work/busy/config" ouro "$@"; }
busy_fetch() { (cd "$clone" && GIT_CONFIG_GLOBAL="$work/busy/config" lib fetch_briefly origin refs/heads/main); }
main_moves "Main moves"
stub ""
expect 0 "a pull request opens while another session moves origin/main" busy "$clone" session-b --title "Build the thing" --body-file "$work/plain.md"
check "it did move meanwhile" test -s "$work/busy/moves"
check "the pull request was opened" logged "pr create"
main_moves "Main moves again"
expect 0 "the fetch that looks for conflicts before a merge gets through too" busy_fetch
check "origin/main moved then as well" test -s "$work/busy/moves"
same "and it has GitHub's main" "$(git --git-dir="$work/busy/origin.git" rev-parse main)" "$(git -C "$clone" rev-parse FETCH_HEAD)"

# The line Copilot's cloud requires goes through the push rules, and saving twice leaves the same commits on GitHub (#749).
new_repo "$work/cloud-push"
clone="$work/cloud-push/clone"
cp "$work/credit/origin.git/hooks/pre-receive" "$work/cloud-push/origin.git/hooks/pre-receive"
credit='Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'
for n in 1 2; do
  credited_commit "part$n" "Part $n"
  stub ""
  expect 0 "save $n of a cloud branch is a plain push" git -C "$clone" push -q origin HEAD:refs/heads/feature
  same "GitHub has the same commits after save $n" "$(git -C "$clone" rev-parse HEAD)" "$(git --git-dir="$work/cloud-push/origin.git" rev-parse feature)"
done
same "the saved commits keep the credit line" 2 "$(git --git-dir="$work/cloud-push/origin.git" log --format=%B main..feature | grep -cxF "$credit")"
same "saving opens no pull request" "" "$(cat "$work/stub/log" 2>/dev/null)"
credited_commit part3 "Part 3"
for version in ruleset-queue-push ruleset-queue-push-ouro-ui; do
  jq '.rules' "$here/../../no-ai-trailer/$version.json" >"$work/stub/rules"
  stub ""
  expect 0 "$version lets a cloud branch be published" ouro "$clone" session-b --title "Add parts" --body-file "$work/plain.md" --dry-run
done
stub ""
expect 0 "a cloud branch is published" ouro "$clone" session-b --title "Add parts" --body-file "$work/plain.md"
same "the published commits are the local ones" "$(git -C "$clone" rev-parse HEAD)" "$(git --git-dir="$work/cloud-push/origin.git" rev-parse feature)"

# Each repository's own rule decides: ouro-ui's takes an ordinary bot, and the others don't.
new_repo "$work/bots"; clone="$work/bots/clone"
credit='Co-authored-by: dependabot[bot] <support@github.com>'
credited_commit one "A bot's change"
stub ""
expect 0 "ouro-ui's rule takes an ordinary bot" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md" --dry-run
jq '.rules' "$rule" >"$work/stub/rules"
stub ""
expect 1 "the other rule refuses it" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md" --dry-run
# Every rule that applies counts, and only the ones GitHub refuses by. The refused commit is the older of two with a credit.
credit='Co-authored-by: Ada Example <ada@example.com>'
credited_commit two "Ada's change"
jq --slurpfile ui "$here/../../no-ai-trailer/ruleset-queue-push-ouro-ui.json" '$ui[0].rules + .rules' "$rule" >"$work/stub/rules"
stub ""
expect 1 "a second rule counts, and so does an older commit" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md" --dry-run
same "only the refused commit is named" "  $(git -C "$clone" log -1 --format='%h %s' HEAD~1)" "$(grep -E '^  [0-9a-f]{7,} ' "$work/out")"
for change in '.negate = false' '.operator = "contains"'; do
  jq ".rules | .[0].parameters |= ($change)" "$rule" >"$work/stub/rules"
  stub ""
  expect 0 "a rule with $change isn't one this can read" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md" --dry-run
done
rm -f "$work/stub/rules"
credit='Co-authored-by: Copilot <copilot@example.com>'

# Without a push rule the commits go out as they are (#749).
new_repo "$work/free"
clone="$work/free/clone"
credited_commit one "First change"
stub ""
expect 0 "where no rule refuses them, credited commits go out as they are" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md"
same "the pushed commit is the local one" "$(git -C "$clone" rev-parse HEAD)" "$(git --git-dir="$work/free/origin.git" rev-parse feature)"

# A squash merge writes its own message, so the line Copilot's cloud requires has to be put in it (#749). The pull request's
# description never has the line here, and the real merge call is read from the log.
cloud='Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'
squash_message() { awk '/^pr merge .*--squash /{on=1; sub(/.*--body /,"")} on && !/^(pr|api|repo) /{print} on && /^(pr|api|repo) /{exit}' "$work/stub/log"; }
times_in_message() { squash_message | grep -cF -- "$cloud" || true; }
echo '{"data":{"repository":{"autoMergeAllowed":true,"squashMergeAllowed":true,"mergeQueue":null}}}' >"$work/stub/queue"
new_repo "$work/cloudy"; clone="$work/cloudy/clone"
echo one >"$clone/one"; git -C "$clone" add one; git -C "$clone" commit -q -m "First change" -m "$cloud"
echo '[{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]' >"$work/stub/rules"
stub ""
expect 0 "a branch made in the cloud is published" ouro "$clone" session-b --title "Add one" --body-file "$work/plain.md" --dry-run
same "a dry run shows the line in the message, read from the branch, once" 1 "$(grep -oF "$cloud" "$work/out" | wc -l | tr -d ' ')"
rm -f "$work/stub/rules"
rm -f "$work/stub/queue"

# Every new pull request says who read it, or that nobody but its writer has, and is published either way (#754).
published() { # published <name of a new repository> <body> <flags...>: publishes it; the body it opened with is in $work/stub/created-body
  local name=$1; printf '%s\n' "$2" >"$work/read-body.md"; shift 2
  new_repo "$work/$name"; echo one >"$work/$name/clone/one"; git -C "$work/$name/clone" add one; git -C "$work/$name/clone" commit -q -m "Add one"
  stub ""; [ -z "${refused:-}" ] || refuse "$refused"; ouro "$work/$name/clone" s --title "Add one" --body-file "$work/read-body.md" "$@"
}
lacks_nobody() { ! grep -q 'nobody but' "$work/stub/created-body"; }
said_who() { grep -ic 'read by:' "$work/stub/created-body"; }
expect 0 "a pull request nobody else read is still published" published r1 "What it does."
check "its body says so" grep -qx "Read by: nobody but its writer." "$work/stub/created-body"
check "below what the writer said" grep -qx "What it does." "$work/stub/created-body"
check "and the writer is told to get a reader now" outputs "get a reader now"
told_last() { # the message is there once, on the line above the address, for a writer who keeps only the last lines
  [ "$(grep -c "get a reader now" "$work/out")" = 1 ] && tail -1 "$work/out" | grep -q '^https://' &&
    tail -2 "$work/out" | grep -q "get a reader now.*gh ouro-pr wait.*--done-waiting"
}
check "at the end of what it says" told_last
check "and how to say who it was" outputs "Read by: <who, and what they found>"
hold_for=$(sed -nE 's/.*gh ouro-pr wait [^"]*"([^"]*)".*/\1/p' "$work/out") # run as printed among the waits below
same "the writer's own file is left alone" "What it does." "$(cat "$work/read-body.md")"
merges_by() { echo "{\"data\":{\"repository\":{\"autoMergeAllowed\":true,\"squashMergeAllowed\":true,\"mergeQueue\":$1}}}" >"$work/stub/queue"; }
echo '[{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]' >"$work/stub/rules"
merges_by null; expect 0 "one that merges itself is published" published last1 "What it does."
check "the post-open watch advice explains --all" outputs "With several, it ends when the first one merges. If you have nothing to do until the last, add --all."
check "with the message at the end" told_last
# On a full Mac each call to GitHub can take a minute, and five came between the two: ourostack/poopalz#558's checks had passed
# minutes before anything could merge it. The look at the merge queue runs beside this, so its calls aren't counted.
after_opening() { sed -n '/^pr create --base/,$p' "$work/stub/log" | grep -E '^(pr|api) ' | grep -v -e '^api graphql --paginate' -e '^pr create' | head -1; }
same "turning on auto-merge is the first thing it asks GitHub after opening it" "pr merge --auto --squash --subject Add one (#9) --body What it does." "$(after_opening)"
rm -rf "$work/told-after"; new_repo "$work/told-after"; stub "$(claim7 session-a)"; printf 'Relates to #7\n\nRead by: a test\n' >"$work/told-after.md"
expect 0 "one for an issue somebody has is published" ouro "$work/told-after/clone" session-b --title "Add one" --body-file "$work/told-after.md"
same "auto-merge comes first there too" "pr merge --auto --squash --subject Add one (#9) --body Relates to #7" "$(after_opening)"
same "and the claimant hears once" 1 "$(grep -c 'POST .*/issues/7/comments' "$work/stub/log")"
expect 0 "one with its title given as --title=X is published" published joined "What it does." --title="Another title"
check "and what GitHub has is read, not guessed" logged "pr view https://github.com/ourostack/example/pull/9 --json number,title"
OURO_PR_RULES_SECONDS=0 expect 0 "one that took long to open is published" published slow-open "What it does."
same "and how it merges is read again" 2 "$(grep -c 'api graphql -f owner=ourostack' "$work/stub/log")"
told_first() { [ "$(grep -c "get a reader now" "$work/out")" = 1 ] && [ "$(grep -nE "get a reader now|Leave this running" "$work/out" | head -1 | grep -c "get a reader")" = 1 ]; }
echo "GraphQL: API rate limit already exceeded for user ID 1." >"$work/stub/merge-error"; echo 3 >"$work/stub/merge-fails"
expect 0 "with no GraphQL calls left, a new one waits for auto-merge too" published spent1 "What it does."
check "until it's on" outputs "auto-merge on: it merges itself when its checks pass."
check "its writer is told to get a reader before the wait, once" told_first
echo 99 >"$work/stub/merge-fails"; echo '{"merged": false, "state": "open", "mergeable_state": "clean", "head": {"sha": "head9", "ref": "feature", "repo": {"full_name": "ourostack/example"}}, "base": {"ref": "main"}}' >"$work/stub/rest-pull"
expect 0 "or merges over REST once it may" published spent2 "What it does."
check "with the message it opened with" logged "pulls/9/merge -f sha=head9 -f merge_method=squash -f commit_title=Add one (#9) -f commit_message=What it does."
echo head10 >"$work/stub/tip"
expect 1 "but not while GitHub still names the commit before this one" published spent4 "What it does."
check "so it merges nothing" lacks "/pulls/9/merge "
rm -f "$work/stub/tip"
rm -f "$work/stub/merge-fails" "$work/stub/rest-pull"
merges_by '{"id":"q"}'; expect 0 "one for a merge queue is published" published last2 "What it does."
echo 2 >"$work/stub/merge-fails"; expect 0 "one for a queue waits for calls as well" published spent3 "What it does."
check "until it's on" outputs "auto-merge on: it joins the merge queue when its checks pass."
check "and goes past no queue" lacks "/pulls/9/merge "
rm -f "$work/stub/merge-error" "$work/stub/merge-fails" "$work/stub/rest-pull"
check "and says the rest before it waits" told_first
# The fix for what #1293 broke stopped before its push: the first thing asked was refused. No read may need GraphQL.
all_refused() { # all_refused <name of a new repository>: publishes it with every GraphQL read refused, its origin on github.com
  new_repo "$work/$1"; echo one >"$work/$1/clone/one"; git -C "$work/$1/clone" add one; git -C "$work/$1/clone" commit -q -m "Add one"
  # Git that says origin is on github.com, and still reads and pushes to the one here.
  mkdir -p "$work/github-origin"; printf '#!/bin/bash\nif [ "$*" = "remote get-url origin" ]; then echo https://github.com/ourostack/example.git; else exec "%s" "$@"; fi\n' "$(command -v git)" >"$work/github-origin/git"; chmod +x "$work/github-origin/git"
  stub ""; refuse "^repo view|^pr (view|list)|^api graphql"; PATH="$work/github-origin:$PATH" ouro "$work/$1/clone" s --title "Add one" --body-file "$work/read-body.md"
}
merges_by null
expect 0 "with every GraphQL read refused, a new one is still published" all_refused reads1
check "it's opened" logged "pr create --base main --head feature --title Add one"
check "and auto-merge is on" outputs "auto-merge on: it merges itself when its checks pass."
own() { echo "[{\"html_url\": \"https://github.com/ourostack/example/pull/5\", \"base\": {\"ref\": \"main\"}, \"head\": {\"repo\": $1}}]" >"$work/stub/rest-own"; }
own '{"full_name": "ourostack/example"}'
expect 0 "a branch that has one already is published" all_refused reads2
check "to that one" outputs "PR already open: https://github.com/ourostack/example/pull/5"
check "and gets no second" lacks "pr create --base"
for other in '{"full_name": "ourostack/another"}' null; do
  own "$other"
  expect 0 "one from a branch of the same name elsewhere isn't taken for it: $other" all_refused "reads3-${#other}"
  check "so it gets its own" logged "pr create --base main --head feature --title Add one"
done
echo "not JSON" >"$work/stub/rest-own"
expect 1 "one that can't be looked up at all stops there" all_refused reads4
check "nothing is opened" lacks "pr create --base"
check "and it says so" outputs "this run pushed and opened nothing"
rm -f "$work/stub/rest-own"
# A publish that failed is run again at once, and the same reads asked again then look like polling: MS Desk's gh refuses a
# third identical read within ten minutes (.github#1399). Which repository this is is kept for a while; whether it has a pull
# request isn't.
again() { # again <clone>: publishes from it, keeping what it found in $work/kept
  HOME="$work/kept" OURO_PR_DISCOVERY_SECONDS=290 ouro "$1" s --title "Add one" --body-file "$work/read-body.md"
}
printf 'What it does.\n' >"$work/read-body.md"; rm -rf "$work/kept"
new_repo "$work/retry"; echo one >"$work/retry/clone/one"; git -C "$work/retry/clone" add one; git -C "$work/retry/clone" commit -q -m "Add one"
stub ""; echo 1 >"$work/stub/create-fails"; echo "HTTP 502" >"$work/stub/create-error"
expect 1 "a publish that fails after finding its repository" again "$work/retry/clone"
check "asked which repository it is" logged "repo view"
check "and whether it's public" logged "api repos/ourostack/example --jq .private"
: >"$work/stub/log"
expect 0 "is run again at once and publishes" again "$work/retry/clone"
check "without asking which repository it is again" lacks "repo view"
check "or whether it's public" lacks "api repos/ourostack/example --jq .private"
check "but asks again whether the branch has a pull request" logged "pr view feature --json url,state,baseRefName"
check "and opens it" logged "pr create --base main --head feature"
: >"$work/stub/log"
NOW=$((NOW + 300)) again "$work/retry/clone" >"$work/out" 2>&1
check "five minutes later it asks again" logged "repo view"
rm -f "$work/stub/create-fails" "$work/stub/create-error"
# Only gh's own "no pull requests found" says the branch has none. A lookup refused any other way, such as the third within ten
# minutes by MS Desk's gh, is asked of REST, and if that fails too, it stops before the push.
new_repo "$work/unknown"; echo one >"$work/unknown/clone/one"; git -C "$work/unknown/clone" add one; git -C "$work/unknown/clone" commit -q -m "Add one"
stub ""; refuse '^pr view feature '; echo "MS Desk gh: the same read was sent 2 times in the last 10 min, so this one is refused (exit 3)" >"$work/stub/refuse-says"
own '{"full_name": "ourostack/example"}'; new_repo "$work/guarded"
expect 0 "a branch whose lookup MS Desk's gh refuses" ouro "$work/guarded/clone" s --title "Add one" --body-file "$work/read-body.md"
check "is looked up over REST" logged "api -X GET repos/ourostack/example/pulls -f state=open -f head=ourostack:feature"
check "and goes to the pull request it has" outputs "PR already open: https://github.com/ourostack/example/pull/5"
check "with no second opened" lacks "pr create"
rm -f "$work/stub/rest-own"
stub ""; refuse '^pr view feature |pulls -f state=open'
expect 1 "a branch whose pull request can't be looked up" ouro "$work/unknown/clone" s --title "Add one" --body-file "$work/read-body.md"
check "gets none opened" lacks "pr create"
check "and nothing pushed" not_pushed "$work/unknown" feature
check "and is told why" outputs "so this one is refused (exit 3)"
check "and that an earlier run may have opened one" outputs "An earlier run may have opened one: look at https://github.com/ourostack/example/pulls?q=head:feature"
rm -f "$work/stub/refuse-says"
stub ""
expect 0 "one gh says has none gets one" ouro "$work/unknown/clone" s --title "Add one" --body-file "$work/read-body.md"
check "opened" logged "pr create --base main --head feature"
merges_by '{"id":"q"}'
refused="pr merge --auto"; expect 1 "one the queue won't take says so" published last3 "What it does."
check "with the message before the wait" told_first
refused="refUpdateRule|rules/branches/main --jq .*merge_queue"; expect 1 "one whose repository can't be read says so" published last4 "What it does."
check "and that nothing will merge it" outputs "nothing will merge it until you run: gh ouro-pr merge"
check "with the message at the end" told_last
refused=""; rm -f "$work/stub/queue" "$work/stub/rules"
for line in 'Read by: nobody but its writer, because it is one eight-line function.' '**Read by:** Nobody but its writer. Its self-check runs in CI.' \
  'Read by: its writer. A second reader has not seen it.' 'Read by: the author alone.' 'Read by: _no one_ but me' 'Read by: N/A, docs only' 'Read by: its writer, because it is small'; do
  expect 0 "a reason for no reader is published: $line" published "skip${#line}" "$line"
  same "as it was written" "$line" "$(cat "$work/stub/created-body")"
  check "and its writer is told to get a reader now" outputs "get a reader now"
done
expect 0 "one that names its reader is published" published r2 "**Read by:** a fresh agent, which found nothing."
same "with the line it came with" 1 "$(said_who)"
check "and nothing more is said" silent "Read by"
expect 0 "a reader who missed a late line is still a reader" published late "Read by: a fresh agent. Nobody but its writer has read the last line."
check "so nothing more is said there either" silent "get a reader now"
for line in 'Read by: the author of the issue, who found nothing.' 'Read by: its writer, then a fresh agent, which found a missing test.' \
  'Read by: a fresh agent. It asked why "Read by: nobody" was missed.' $'Read by: a fresh agent, which found nothing.\nRead by: nobody but its writer.' $'Read by: a fresh agent.\n\n> Read by: nobody but its writer.'; do
  n=$((${n:-0}+1)); expect 0 "one that names a reader is published: ${line//$'\n'/ / }" published "named$n" "$line"
  check "and nobody is told to get one" silent "get a reader now"
done
n=0
for line in '**Read by**: a fresh agent' '- Read by: a fresh agent' $'## Read by\n\nA fresh agent.' 'Read by: [a fresh agent](https://example.test)'; do
  n=$((n+1)); published "form$n" "$line" >"$work/out" 2>&1
  check "a reader is seen in: ${line%%$'\n'*}" lacks_nobody
done
for line in '**Read by:**' 'Read by: <who, and what they found>' '## Read bytes lazily'; do
  n=$((n+1)); published "form$n" "$line" >"$work/out" 2>&1
  check "nobody is named in: $line" grep -qx "Read by: nobody but its writer." "$work/stub/created-body"
done
printf 'What it does.\n\nRead by: a fresh agent.\n' >"$work/piped.md"
new_repo "$work/r6"; clone="$work/r6/clone"
for n in 1 2; do echo $n >"$clone/$n"; git -C "$clone" add $n; git -C "$clone" commit -q -m "Step $n" -m "**Read by:** a fresh agent, which found nothing in step $n."; done
stub ""; expect 0 "a body on standard input is published" bash -c 'cd "$1" && PATH="$2/bin:$PATH" STUB_DIR="$2/stub" OURO_SESSION=s OURO_PR_MAIN=1 bash "$3" --title "Add steps" --body-file - <"$2/piped.md"' _ "$clone" "$work" "$script"
same "whole" "$(cat "$work/piped.md")" "$(cat "$work/stub/created-body")"
stub ""; expect 0 "a body made from several commits" ouro "$clone" s --title "Add steps"
check "keeps who read each" grep -qxF "**Read by:** a fresh agent, which found nothing in step 1." "$work/stub/created-body"
check "and says nothing else about it" lacks_nobody
expect 0 "an empty line names nobody" published r3 "Read by:"
check "so it says nobody" grep -qx "Read by: nobody but its writer." "$work/stub/created-body"
expect 0 "a sentence that mentions it isn't the line" published r4 "This was not read by: anyone."
same "so the line is added" 2 "$(said_who)"
expect 0 "a probe is opened" published r5 "Only to read CI." --probe
same "and needs no reader" 0 "$(said_who)"
check "nor is told to get one" silent "get a reader now"

# A description can hold a merge without leaving a comment for anyone to end.
not_description_waits() { ! lib description_waits; }
for text in "auto-merge stays off until the outside evaluation passes" \
  "Pending: the Rust tests on macOS and the PR checks. Keep auto-merge off until they pass." \
  "This can't merge yet. The evaluation is still running." \
  "Do not merge until the evaluation passes." \
  "Waiting on the outside evaluation, because it failed once." \
  "On hold until the evaluation passes." \
  "Auto-merge is off. It goes on once the evaluation passes." \
  "Read by: an independent agent is reading it now; this waits, unmerged, for what it finds." \
  "**Qualification pending. Keep auto-merge off.**" \
  "**Do not merge or release yet.**" \
  "**It must not merge or deploy yet.** It waits for a trial." \
  "This pull request stays on hold so the trial can end." \
  "- Waiting on the evaluation, because it failed" \
  "Do not merge this PR until it passes." \
  "Don’t merge until it passes." \
  "This PR is blocked on the evaluation." \
  $'Auto-merge will stay off\nuntil it passes.' \
  $'This PR waits\r'; do
  check "a description names a wait: $text" lib description_waits <<<"$text"
done
for text in "The issue stays open until the release is checked." \
  "The daemon waits for the server to start." \
  "If the lock is held, this waits for it to be released." \
  "Auto-merge was turned off by the old code until the checks passed; now it stays on." \
  "It turns auto-merge off. It stands through later pushes until somebody ends it." \
  "When a check is red, the pull request waits and its owner is told." \
  "Fixes a bug where auto-merge stays off until someone pushes again." \
  "This waits for the lock, then runs git merge." \
  "<!-- Do not merge until reviewed -->" \
  '> Fix the PR that says auto-merge stays off until evaluation passes.' \
  $'```\nThis PR waits for a test.\n```'; do
  check "not a pull request hold: $text" not_description_waits <<<"$text"
done
expect 0 "a PR with an unrecorded wait is still published" published wait-description "Auto-merge stays off until the outside evaluation passes."
check "its writer is told how to record the wait" outputs 'This description seems to say the pull request waits'

# A wait on an open pull request (#731). The stub answers gh pr view from $STUB_DIR/pr, whatever the number.
new_repo "$work/wait"
clone="$work/wait/clone"
said() { jq -cn '$ARGS.positional | to_entries | map((.value | split("|")) as $c | {id: "IC_\(.key + 101)", authorAssociation: $c[0], body: $c[1], author: (if $c[2] then {login: $c[2]} else null end), url: "https://github.com/ourostack/example/pull/5#issuecomment-\(.key + 101)"})' --args "$@"; }
waiting_pr() { jq -n --argjson comments "$(said "$@")" '{number: 5, state: "OPEN", url: "https://github.com/ourostack/example/pull/5", baseRefName: "main", baseRefOid: "base1", headRefName: "feature", headRefOid: "head1", title: "A change", body: "What it does", comments: $comments}' >"$work/stub/pr"; }
target_pr() { jq --argjson comments "$(said "$@")" '.number = 6 | .url = "https://github.com/ourostack/example/pull/6" | .comments = $comments' "$work/stub/pr" >"$work/stub/target-pr"; }
stub ""; waiting_pr; : >"$work/stub/target-repo"
for flag in -R --repo; do
  expect 0 "merge resolves a number in the selected repository ($flag)" ouro "$clone" s merge 12 "$flag" other/repo --dry-run
  check "the merge uses the resolved URL" outputs "https://github.com/other/repo/pull/12"
  expect 0 "wait resolves a number in the selected repository ($flag)" ouro "$clone" s wait 12 "a reader, because it needs one" "$flag" other/repo
  check "the wait comments on that URL" logged "pr comment https://github.com/other/repo/pull/12"
done
stub ""; waiting_pr
GH_REPO=other/repo expect 0 "GH_REPO selects the repository for merge" ouro "$clone" s merge 12 --dry-run
check "the merge keeps that URL" outputs "https://github.com/other/repo/pull/12"
GH_REPO=other/repo expect 0 "GH_REPO selects the repository for wait" ouro "$clone" s wait 12 "a reader, because it needs one"
check "the wait uses that URL" logged "pr comment https://github.com/other/repo/pull/12"
GH_REPO=wrong/repo expect 0 "an explicit repository overrides GH_REPO" ouro "$clone" s merge 12 -R other/repo --dry-run
check "the explicit repository wins" outputs "https://github.com/other/repo/pull/12"
for command in claim release unclaim; do
  stub ""
  result=0; [ "$command" != claim ] || result=2
  expect "$result" "$command reads the selected repository" ouro "$clone" s "$command" 7 -R other/repo
  check "$command does not read the checkout's issue" logged "repos/other/repo/issues/7"
done
stub ""
GH_REPO=other/repo expect 2 "GH_REPO selects the issue repository" ouro "$clone" s claim 7
check "the selected issue is read" logged "repos/other/repo/issues/7"
GH_REPO=wrong/repo expect 2 "the explicit issue repository overrides GH_REPO" ouro "$clone" s claim 7 --repo=other/repo
check "the explicit issue repository is read" logged "repos/other/repo/issues/7"
stub ""; waiting_pr
expect 0 "wait accepts -R before its reason" ouro "$clone" s wait 12 -R other/repo "a reader, because it needs one"
check "the wait still uses the selected URL" logged "pr comment https://github.com/other/repo/pull/12"
stub ""; waiting_pr
jq '.url = "https://github.com/other/repo/pull/12" | .number = 12' "$work/stub/pr" >"$work/pr"; mv "$work/pr" "$work/stub/pr"
echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]' >"$work/stub/rules"
GH_REPO=wrong/repo expect 0 "merge acts on the selected repository, not the checkout or GH_REPO" ouro "$clone" s merge 12 -R other/repo
check "the merge is sent to the resolved URL" logged "pr merge --auto --squash --subject A change (#12) --body What it does https://github.com/other/repo/pull/12"
check "the branch rules are read from the selected repository" logged "owner=other -f repo=repo -f base=main"
check "no merge is sent to the checkout" lacks "pr merge --auto --squash --subject A change (#12) --body What it does https://github.com/ourostack/example/pull/5"
rm -f "$work/stub/rules"
required='[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]'
direct="api --method PUT repos/ourostack/example/pulls/5/merge-async -f sha=head1 -f merge_action=direct_merge -f merge_method=squash -f commit_title=A change (#5) -f commit_message=What it does"
in_stack() { # in_stack <the pull requests, lowest first> <how GitHub's merge ends> [its message] [which one is asked about, else 5]
  echo "{\"number\":${4:-5},\"head\":{\"sha\":\"head1\"},\"stack\":{\"number\":7}}" >"$work/stub/stack-pr"
  echo "{\"pull_requests\":$1}" >"$work/stub/stack"
  echo '{"status":"pending","details":{"uuid":"request-1"}}' >"$work/stub/async-result"
  echo "{\"status\":\"$2\",\"details\":{\"message\":\"${3:-GitHub says so}\"}}" >"$work/stub/async-poll"
  : >"$work/stub/log"
}
bottom='[{"number":3,"state":"closed"},{"number":5,"state":"open"},{"number":6,"state":"open"}]'
stub ""; waiting_pr; echo "$required" >"$work/stub/rules"
in_stack "$bottom" merged
expect 0 "the lowest open pull request of a stack merges" ouro "$clone" s merge 5
check "it keeps the head it checked and the clean message" logged "$direct"
check "it waits for GitHub's answer" logged "api repos/ourostack/example/pulls/5/merge-async/request-1"
check "it says it merged" outputs "merged: GitHub says so"
touch "$work/stub/pending-check"; rm -f "$work/stub/pending-reads"; in_stack "$bottom" merged
expect 0 "a stack waits for a running check" ouro "$clone" s merge 5
check "the running check is looked at again" test "$(cat "$work/stub/pending-reads" 2>/dev/null || echo 0)" -gt 1
rm -f "$work/stub/pending-check" "$work/stub/pending-reads"
in_stack "$bottom" failed "a rule refused it"
expect 1 "a merge GitHub refuses later fails" ouro "$clone" s merge 5
check "it says why" outputs "not merged: a rule refused it"
touch "$work/stub/checks-fail"; in_stack "$bottom" merged
expect 1 "failed checks stop a stack's merge" ouro "$clone" s merge 5
check "and ask GitHub for nothing" lacks "--method PUT"
rm -f "$work/stub/checks-fail"
in_stack '[{"number":3,"state":"open"},{"number":4,"state":"open"},{"number":5,"state":"open"}]' merged
expect 1 "open pull requests below it stop its merge" ouro "$clone" s merge 5
check "they are named" outputs "#3 #4"
check "and none is merged with it" lacks "--method PUT"
in_stack '[]' merged
expect 1 "a stack that can't be read isn't merged" ouro "$clone" s merge 5
check "and nothing is asked of GitHub" lacks "--method PUT"
merges_by '{"id":"queue1"}'; in_stack "$bottom" enqueued
expect 0 "a stack joins the merge queue where there is one" ouro "$clone" s merge 5
check "the queue decides the method and message" logged "merge-async -f sha=head1 -f merge_action=merge_queue"
check "it isn't called merged" outputs "queued, not yet merged"
rm -f "$work/stub/queue" "$work/stub/rules"; in_stack "$bottom" merged
expect 0 "a stack merges where no check is required" ouro "$clone" s merge 5
check "with the same request" logged "$direct"
rm -f "$work/stub/stack-pr"; : >"$work/stub/log"
(ouro "$clone" s merge 5) >"$work/stdout" 2>/dev/null
check "an ordinary merge asks nothing about stacks" lacks ".stack.number"
check "gh's own output stays on standard output" grep -qx "merged by gh" "$work/stdout"
check "and its warnings don't join it" sh -c '! grep -q "warning from gh" "$1"' _ "$work/stdout"
merges_by '{"id":"queue1"}'
in_stack '[{"number":9,"state":"open"},{"number":10,"state":"open"}]' enqueued "" 9
rm "$work/stub/pr" # so it opens a new one, number 9
expect 0 "publishing a stacked pull request adds it to the queue" published stacked "What it does."
check "with the same request to the queue" logged "pulls/9/merge-async -f sha=head1 -f merge_action=merge_queue"
rm -f "$work/stub/stack-pr" "$work/stub/stack" "$work/stub/async-result" "$work/stub/async-poll" "$work/stub/rules" "$work/stub/queue"; waiting_pr
for command in merge wait claim release; do
  stub ""
  case $command in
    wait) args=(wait https://github.com/other/repo/pull/12 "a reader, because it needs one") ;;
    merge) args=(merge https://github.com/other/repo/pull/12) ;;
    *) args=("$command" 'other/repo#7') ;;
  esac
  expect 2 "$command refuses a repository selector with a qualified target" ouro "$clone" s "${args[@]}" -R wrong/repo
  check "the conflict is explained" outputs "cannot be combined with a repository-qualified target"
  check "the conflict causes no write" lacks "--method"
done
for command in merge wait claim release unclaim; do
  stub ""
  case $command in wait) args=(wait 5 "a reader, because it needs one") ;; *) args=("$command" 5) ;; esac
  expect 2 "$command refuses unknown flags" ouro "$clone" s "${args[@]}" --unknown
  check "the rejected flag is named" outputs "--unknown"
  check "nothing is written for an unknown flag" lacks "--method"
  check "no PR is changed for an unknown flag" lacks "pr comment"
  check "no PR is merged for an unknown flag" lacks "pr merge"
  expect 2 "$command refuses a missing repository" ouro "$clone" s "${args[@]}" -R
  expect 2 "$command refuses an invalid repository" ouro "$clone" s "${args[@]}" --repo invalid
done
stub ""
expect 2 "merge refuses another command as an extra argument" ouro "$clone" s merge 12 claim 7
check "the extra argument is named" outputs "extra argument: claim"
check "the extra argument starts no issue operation" lacks "/issues/"
expect 2 "merge refuses an empty target" ouro "$clone" s merge "" --dry-run
expect 2 "wait refuses an empty target" ouro "$clone" s wait "" "a reader, because it needs one"
expect 2 "a missing completion message cannot consume --dry-run" ouro "$clone" s merge 12 --done-waiting --dry-run
check "the missing completion message is explained" outputs "--done-waiting needs what came of the wait"
check "no PR is changed or merged" lacks "pr "
expect 2 "a missing takeover reason cannot consume --dry-run" ouro "$clone" s claim 7 --take-over --dry-run
expect 2 "a missing session name cannot consume --dry-run" ouro "$clone" s claim 7 --as --dry-run
stub ""
expect 2 "status clearly refuses -R" ouro "$clone" s status 5 -R other/repo
check "the rejected status option is named" outputs "-R"
expect 2 "status refuses -R without a target" ouro "$clone" s status -R
check "the rejected option is explained" outputs "-R/--repo is not supported"
expect 2 "watch clearly refuses -R" ouro "$clone" s watch 5 -R other/repo
check "the rejected watch option is named" outputs "-R"
rm -f "$work/stub/target-repo"
stub ""; waiting_pr
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":true,"mergeQueueEntry":{"position":2,"enqueuedAt":"2027-01-15T07:50:00Z","mergeQueue":{"entries":{"totalCount":5}}},"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
expect 0 "status recognizes a queued pull request with no auto-merge request" ouro "$clone" s status 5
check "status says where and since when" outputs "position 2"
touch "$work/stub/status-pull"
expect 0 "status recognizes a repository-qualified pull request" ouro "$clone" s status 'ourostack/example#5'
check "the qualified pull request still shows its queue position" outputs "position 2"
rm -f "$work/stub/status-pull"
check "status says when it joined" outputs "2027-01-15T07:50:00Z"
check "status says how long it has waited and how many are behind" outputs "It has waited 10 minutes, and 3 are behind it now"
check "status says where an extra goes" outputs "leave it queued and put the rest in a second pull request"
check "status says to push an overlapping extra now" outputs "push its branch now and open its pull request once this has merged"
check "status says how to take a wrong one out" outputs 'take it out: gh ouro-pr wait https://github.com/ourostack/example/pull/5'
check "status changes nothing" lacks "dequeuePullRequest"
jq '.data.repository.pullRequest.mergeQueueEntry |= (. + {state:"UNMERGEABLE",headCommit:{oid:"abc",statusCheckRollup:{state:"FAILURE",contexts:{nodes:[{name:"build",conclusion:"FAILURE",detailsUrl:"https://github.com/o/r/actions/runs/42"}]}}}} | .mergeQueue.configuration.mergingStrategy = "HEADGREEN")' "$work/stub/merge-status" >"$work/stub/queue-failed"
cp "$work/stub/queue-failed" "$work/stub/merge-status"
expect 0 "status reports a failed queue build" ouro "$clone" s status 5
check "status names the failed queue check and run" outputs "build (https://github.com/o/r/actions/runs/42)"
check "status explains HEADGREEN" outputs "a build behind it passes"
check "status distinguishes its own failure" outputs "unless the failure is its own"
check "status does not call a failed build a conflict" bash -c '! grep -qi conflict "$1"' _ "$work/out"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit.statusCheckRollup.contexts.nodes = [{name:"startup",conclusion:"STARTUP_FAILURE",detailsUrl:"https://github.com/o/r/actions/runs/43/job/7",checkSuite:{workflowRun:{url:"https://github.com/o/r/actions/runs/43"}}}]' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a queue startup failure" ouro "$clone" s status 5
check "status names the startup check and its workflow run" outputs "startup (https://github.com/o/r/actions/runs/43)"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit.statusCheckRollup.contexts.nodes = [{context:"legacy",state:"ERROR",targetUrl:"https://example.test/check/42"}]' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a failed legacy queue check" ouro "$clone" s status 5
check "status names the legacy check and target" outputs "legacy (https://example.test/check/42)"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit.statusCheckRollup.contexts = {pageInfo:{hasNextPage:true,endCursor:"queue-page-1"},nodes:[range(100) | {name:"passed",conclusion:"SUCCESS"}]}' "$work/stub/queue-failed" >"$work/stub/merge-status"
echo '{"data":{"repository":{"object":{"statusCheckRollup":{"contexts":{"nodes":[{"name":"later","conclusion":"FAILURE","detailsUrl":"https://github.com/o/r/actions/runs/44"}]}}}}}}' >"$work/stub/queue-checks"
expect 0 "status reads a failed check beyond the first queue page" ouro "$clone" s status 5
check "status names the later failed check and run" outputs "later (https://github.com/o/r/actions/runs/44)"
check "status continues the queue cursor independently" logged "-f oid=abc -f endCursor=queue-page-1"
rm "$work/stub/queue-checks"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit = null' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a queue conflict" ouro "$clone" s status 5
check "status preserves the conflict message" outputs "it conflicts with its base branch or with one ahead of it"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit.statusCheckRollup = null' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports an unknown queue problem" ouro "$clone" s status 5
check "status does not guess when checks are unreadable" outputs "reason is not known"
check "status does not call an unknown problem a conflict" bash -c '! grep -qi conflict "$1"' _ "$work/out"
jq 'del(.data.repository.pullRequest.mergeQueueEntry.headCommit)' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a missing queue commit field as unknown" ouro "$clone" s status 5
check "status does not mistake a missing field for a null commit" outputs "reason is not known"
jq '.data.repository.pullRequest.mergeQueueEntry.headCommit.statusCheckRollup.state = "PENDING"' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a queue build still in progress" ouro "$clone" s status 5
check "status does not guess while the queue build runs" outputs "reason is not known"
jq '.data.repository.pullRequest.mergeQueueEntry.mergeQueue.configuration.mergingStrategy = "ALLGREEN"' "$work/stub/queue-failed" >"$work/stub/merge-status"
expect 0 "status reports a failure in an ALLGREEN queue" ouro "$clone" s status 5
check "status does not promise HEADGREEN behavior in ALLGREEN" bash -c '! grep -q "a build behind it passes" "$1"' _ "$work/out"
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":true,"mergeQueueEntry":{"position":1,"enqueuedAt":"bad","mergeQueue":{"entries":{"totalCount":0}}},"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
expect 0 "status still gives advice when queue details are inconsistent" ouro "$clone" s status 5
check "status does not invent a wait or a count" outputs "It has waited an unknown number of minutes, and an unknown number are behind it"
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":false,"mergeQueueEntry":null,"autoMergeRequest":{"enabledAt":"2026-12-27T22:00:00Z"}}}}}' >"$work/stub/merge-status"
expect 0 "status recognizes auto-merge" ouro "$clone" s status 5
check "status says it is set to merge" outputs "set to merge"
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":false,"mergeQueueEntry":null,"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
waiting_pr "OWNER|Waiting on ten runs, because it failed once"
expect 0 "status recognizes a named wait" ouro "$clone" s status 5
check "status names the wait" outputs "Waiting on ten runs, because it failed once"
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":true,"mergeQueueEntry":{"position":1,"enqueuedAt":"2026-12-27T22:10:10Z"},"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
expect 0 "status shows both a queue entry and a standing wait" ouro "$clone" s status 5
check "the queue is shown" outputs "position 1"
check "the wait is shown too" outputs "Waiting on ten runs"
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","isInMergeQueue":false,"mergeQueueEntry":null,"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
waiting_pr
expect 0 "status recognizes an unset pull request" ouro "$clone" s status 5
check "status says nobody set it to merge" outputs "nothing set to merge"
refuse "comments"
expect 1 "status refuses to guess when comments cannot be read" ouro "$clone" s status 5
refuse "isInMergeQueue"
expect 1 "status refuses to guess when the queue cannot be read" ouro "$clone" s status 5
echo '{"data":{"repository":{"pullRequest":{"state":"MERGED","isInMergeQueue":false,"mergeQueueEntry":null,"autoMergeRequest":null}}}}' >"$work/stub/merge-status"
rm -f "$work/stub/refuse"
expect 0 "status recognizes a merged pull request" ouro "$clone" s status 5
check "status says it merged" outputs "has merged"
echo '{"data":{"repository":{"pullRequest":null}}}' >"$work/stub/merge-status"
expect 1 "status refuses an incomplete response" ouro "$clone" s status 5
rm -f "$work/stub/refuse" "$work/stub/merge-status"
stub ""; waiting_pr
expect 2 "a wait says what it's for" ouro "$clone" s wait 5 " "
expect 0 "one without its reason is written all the same" ouro "$clone" s wait 5 "#9 to merge"
check "as it is" logged "Waiting for #9 to merge"
check "and its writer is asked why" outputs "Say why it waits"
stub ""; waiting_pr
expect 0 "a wait is put on the pull request" ouro "$clone" s wait 5 "ten runs in a row, because it failed once"
check "it comments what and why" logged "Waiting for ten runs in a row, because it failed once"
check "it writes a machine-readable review time" logged "Look again by: 2027-01-15T09:00Z"
check "it says the time was set" outputs "Look again by: 2027-01-15T09:00Z"
check "it asks who starts the run" outputs "who starts"
check "it asks for the command" outputs "command"
check "it says that a wait for a release made after the merge can't end" outputs "it can never end"
check "it turns auto-merge off" logged "pr merge --disable-auto https://github.com/ourostack/example/pull/5"
# A wait says when a pull request it names has a wait that names this one too (#1147).
mutual="names this pull request too"
needs_6="pull request #6, because its change needs this one"
for text in "$needs_6" "#6 to merge, because it needs this one" "ourostack/example#6, because it needs this one" \
  "https://github.com/ourostack/example/pull/6, because it needs this one" "_#6_ to merge, not #6b6b6b, because it needs this one" \
  "_ourostack/example#6_, because it needs this one" "www.github.com/ourostack/example/pull/6/files, because it needs this one" "#6 (https://github.com/OuroStack/Example/pull/6#issuecomment-9), because it needs this one"; do
  stub ""; waiting_pr; target_pr "OWNER|Waiting on #5, because it needs this change"
  expect 0 "a wait that names one waiting back: $text" ouro "$clone" s wait 5 "$text"
  same "it says so once: $text" 1 "$(grep -cF "The wait on #6 $mutual" "$work/out")"
  check "it still writes the wait: $text" logged "pr comment https://github.com/ourostack/example/pull/5"
done
for text in $'a run, because the checks don\'t show it.\n\nWhat ends the wait: [the fault](https://github.com/ourostack/example/pull/5#issuecomment-9) is fixed.' \
  "OUROSTACK/EXAMPLE#5, because it needs this change" "__#5__ to land" "http://github.com/ourostack/example/pull/5" "the colour #5f5f5f and #5." "https://example.com/board/#5, step_#5 and #5."; do
  stub ""; waiting_pr; target_pr "OWNER|Waiting on $text"
  expect 0 "a wait that names one waiting back in other words" ouro "$clone" s wait 5 "$needs_6"
  check "it finds this pull request in: $text" outputs "The wait on #6 $mutual"
done
stub ""; waiting_pr "OWNER|Waiting on #6, because it needs this change"; target_pr "OWNER|Waiting on #5, because it needs this one"
echo '{"state": "open"}' >"$work/stub/rest-pull"
expect 0 "a wait on the other pull request" ouro "$clone" s wait 6 "pull request #5, because its change needs this one"
check "it says so from the other side" outputs "The wait on #5 $mutual"
check "it writes the other wait" logged "pr comment https://github.com/ourostack/example/pull/6"
rm -f "$work/stub/rest-pull"
expect 0 "a wait written again with --which" ouro "$clone" s wait 5 "$needs_6" --which 101
check "it says so again" outputs "The wait on #6 $mutual"
check "it rewrites the wait" logged "--method PATCH repos/ourostack/example/issues/comments/101"
# says_nothing_new <what the other pull request is>: the wait is written, with no word on the other one.
says_nothing_new() {
  expect 0 "a wait that names $1" ouro "$clone" s wait 5 "$needs_6"
  check "it says nothing new about $1" silent "$mutual"
  check "it writes the wait that names $1" logged "pr comment https://github.com/ourostack/example/pull/5"
}
stub ""; waiting_pr; target_pr; says_nothing_new "one with no wait"
stub ""; waiting_pr; target_pr "OWNER|Waiting on #55, other/example#5, the colour #5f5f5f, a #5th try, step_#5 and https://example.com/board/#5"; says_nothing_new "one that waits for something else"
stub ""; waiting_pr; target_pr "OWNER|Waiting on #5, because it needs this one" "OWNER|No longer waiting: it landed"; says_nothing_new "one whose wait has ended"
stub ""; waiting_pr; target_pr "OWNER|Waiting on #5, because it needs this one"; echo closed >"$work/stub/target-pr-state"; says_nothing_new "one that has merged or closed"
rm -f "$work/stub/target-pr-state"; refuse 'pull/6 --json comments'; says_nothing_new "one whose comments can't be read"
rm -f "$work/stub/refuse"
for read in "pulls/6 --jq .state" "pull/6 --json comments"; do
  stub ""; waiting_pr "OWNER|Waiting on #6, because it needs this change"; target_pr "OWNER|Waiting on #5, because it needs this one"; echo "$read" >"$work/stub/stall"
  for how in "" "--which 101"; do
    : >"$work/stub/log"
    # shellcheck disable=SC2086 # two words, or none
    OURO_PR_MUTUAL_WAIT=1 expect 0 "GitHub never answers '$read' (${how:-a new wait})" ouro "$clone" s wait 5 "$needs_6" $how
    check "it says that it ran out of time" outputs "ran out of time seeing whether"
    check "the wait was written before that read" awk -v read="$read" '/^pr comment |--method PATCH /{ wrote = 1 } index($0, read) && !tried { tried = 1; after = wrote } END { exit !after }' "$work/stub/log"
  done
done
rm -f "$work/stub/stall" "$work/stub/target-pr"; says_nothing_new "one that can't be read at all"
entry() { echo "{\"data\":{\"resource\":{\"state\":\"$1\",\"isInMergeQueue\":$2,\"autoMergeRequest\":${3:-null},\"id\":\"PR_5\"}}}"; }
wait_wrong() { ouro "$clone" s wait 5 "a fix, because it deletes the wrong folder" "$@"; }
check "outside a queue, it takes nothing out of one" lacks "dequeuePullRequest"
stub ""; waiting_pr; entry OPEN true >"$work/stub/merge-status"; entry OPEN false >"$work/stub/after-dequeue"
expect 0 "a wait on a queued pull request" wait_wrong
check "takes it out of the queue" logged "id=PR_5 -f query=mutation"
check "and says so" outputs "It is out of the merge queue."
order=$(grep -nE 'disable-auto|isInMergeQueue|dequeuePullRequest|pr comment' "$work/stub/log" | sed -E 's/.*(disable-auto|isInMergeQueue|dequeuePullRequest|pr comment).*/\1/' | uniq | tr '\n' ,)
check "auto-merge goes off before the look, and the comment comes last" test "$order" = "disable-auto,isInMergeQueue,dequeuePullRequest,isInMergeQueue,pr comment,"
rm -f "$work/stub/after-dequeue"
stub ""; waiting_pr; entry OPEN true >"$work/stub/merge-status"; refuse 'dequeuePullRequest'
expect 1 "a wait that GitHub won't take out of the queue is an error" wait_wrong
check "and says it can still merge" outputs "STILL IN THE MERGE QUEUE"
check "and doesn't say auto-merge is off" lacks_out "Auto-merge is off"
check "but the wait is written" logged "pr comment"
stub ""; waiting_pr; entry OPEN true >"$work/stub/merge-status"; entry MERGED false >"$work/stub/after-dequeue"
expect 1 "one that merges before it can be taken out is an error" wait_wrong
check "and says it merged" outputs "HAS ALREADY MERGED"
check "and writes no wait" lacks "pr comment"
stub ""; waiting_pr; entry OPEN false '{\"enabledAt\":\"2027-01-15T07:50:00Z\"}' | tr -d '\\' >"$work/stub/merge-status"
expect 1 "one that is still set to merge is an error" wait_wrong
check "and says so" outputs "AUTO-MERGE IS STILL ON"
stub ""; waiting_pr; echo '{"data":{"resource":null}}' >"$work/stub/merge-status"
expect 1 "an empty answer about the queue is an error" wait_wrong
rm -f "$work/stub/merge-status"
stub ""; waiting_pr; refuse 'isInMergeQueue'
expect 1 "a wait that can't see the queue is an error" wait_wrong
check "and says it may still merge" outputs "COULD NOT SEE"
stub ""; waiting_pr; entry OPEN true >"$work/stub/merge-status"
expect 0 "a dry run of a wait" wait_wrong --dry-run
check "says what it would do" outputs "This would take it out of the merge queue, which restarts every build behind it"
check "doesn't say it left the queue" lacks_out "It is out of the merge queue"
check "or that it waits" lacks_out "now waits for"
check "and takes nothing out" lacks "dequeuePullRequest"
rm -f "$work/stub/merge-status"
stub ""; waiting_pr
touch "$clone/1800003600"
expect 0 "a file named like the deadline does not change it" ouro "$clone" s wait 5 "a run, because it failed"
check "the deadline comes from the clock, not the file" outputs "Look again by: 2027-01-15T09:00Z"
rm "$clone/1800003600"
expect 0 "a supplied review time is kept" ouro "$clone" s wait 5 $'a run, because it failed\nLook again by: 2027-01-16T08:00Z'
check "the supplied time is recorded" logged "Look again by: 2027-01-16T08:00Z"
check "the default is not said for a supplied time" silent "set Look again by:"
expect 0 "the run's owner and command are accepted" ouro "$clone" s wait 5 $'a run, because it failed\nWho starts: a reader\nCommand: make test\nLook again by: 2027-01-16T08:00Z'
check "the owner is not asked for again" silent "Say who starts it"
check "and is on the pull request" logged "Who starts: a reader"
check "with the command" logged "Command: make test"
check "the command is not asked for again" silent "Add the command"
expect 0 "an invalid review time does not refuse a wait" ouro "$clone" s wait 5 $'a run, because it failed\nLook again by: 2027-99-99T08:00Z'
check "an invalid time is replaced by a usable default" outputs "set Look again by: 2027-01-15T09:00Z"
check "and the unusable line is not left beside it" lacks "2027-99-99"
stub ""; waiting_pr
expect 0 "a review time in the sentence is kept" ouro "$clone" s wait 5 "a run, because it failed. Look again by: 2027-01-16T08:00Z"
check "it is written on a line of its own" logged "Look again by: 2027-01-16T08:00Z"
check "and is taken out of the sentence" lacks "it failed. Look again"
check "no other time is set" silent "set Look again by:"
stub ""; waiting_pr
expect 0 "words after a time are kept" ouro "$clone" s wait 5 $'Look again by: 2027-01-16T08:00:30Z, ten runs, because it failed once\n**Look again by:** 2027-01-17T08:00Z. Who starts: a baker, with `make bread`'
check "with the first line's reason" logged "Waiting for ten runs, because it failed once"
check "and the second line's starter" logged "Who starts: a baker, with"
check "at the last time given" logged "Look again by: 2027-01-17T08:00Z"
check "and no other" lacks "2027-01-16"
stub ""; waiting_pr
expect 0 "a wait that is set again names the time that passed" ouro "$clone" s wait 5 "a run, because it failed. Look again by 2027-01-15T07:00Z passed and no runner came. Look again by: 2027-01-17 08:00 UTC"
check "its new time is the one recorded" logged "Look again by: 2027-01-17T08:00Z"
check "and its words stay" logged "Look again by 2027-01-15T07:00Z passed and no runner came."
stub ""; waiting_pr
expect 0 "a time inside a sentence leaves the sentence whole" ouro "$clone" s wait 5 "a run, because it failed. The drain will look again by 2027-01-16T08:00Z if it is still red."
check "in the comment" logged "The drain will look again by 2027-01-16T08:00Z if it is still red."
expect 0 "a time that has passed is recorded" ouro "$clone" s wait 5 "a run, because it failed. Look again by: 2020-01-16T08:00Z"
check "and said" outputs "2020-01-16T08:00Z has passed"
expect 0 "a time it can't read is recorded with one it sets" ouro "$clone" s wait 5 "a run, because it failed. Look again by: tomorrow"
check "and said, with the way to write one" outputs "Its time could not be read"
stub ""; waiting_pr
expect 0 "a wait is written again from its own comment" ouro "$clone" s wait 5 $'Waiting on a run, because it failed\n\nLook again by: 2027-01-16T08:00Z\nWho looks: Slugger for macOS\nWho looks: Ari for Ubuntu\n\nOnce that has happened, or if nobody is on it any more, anyone can end the wait: `gh ouro-pr merge 5`'
check "without its own first words twice" lacks "Waiting for Waiting"
check "and in the words programs read" logged "Waiting for a run, because it failed"
check "with everyone who looks" logged "Who looks: Ari for Ubuntu"
check "and who looks isn't who starts it" outputs "Say who starts it"
stub ""; waiting_pr
expect 0 "the writer's own lines are used" ouro "$clone" s wait 5 $'the outside evaluation, because it may find a fault\nWhat ends the wait: ten passes in a row\nWho looks: a baker'
check "for what ends it" logged "What ends the wait: ten passes in a row"
check "and only those" lacks "What ends the wait: the outside"
check "for who looks" lacks "anyone who finds it due"
check "an evaluation is asked for its command" outputs "Add the command"
# An issue once waited on three pull requests that had all closed without merging, so its wait could never end.
for one in "#9" "#9 closing" "pull request #9 to merge first" "https://github.com/ourostack/example/pull/9 to land"; do
  stub ""; waiting_pr
  expect 0 "a wait for one thing ($one)" ouro "$clone" s wait 5 "$one, because this needs its change"
  check "ends when that closes, merged or not" logged "9 closing, merged or not."
  check "and says to look for what took its place" logged "look first for what took its place"
  check "with no word on how to say it" silent "may not count"
done
for one in "https://github.com/ourostack/example/actions/runs/7 to pass" "https://github.com/ourostack/example/actions/runs/7 to be green" "#9 (the fix)" "#9 lands first" "#9 isn't merged yet" \
  "[#9](https://github.com/ourostack/example/pull/9)" "a release: .NET 10" "a person: a reader" "a release: the next one of ourostack/other, with #9" \
  "a date: the offer ends on 20 January" "something outside GitHub: a parcel"; do
  stub ""; waiting_pr
  expect 0 "a wait for $one" ouro "$clone" s wait 5 "$one, because nobody has looked"
  check "is in words that count" silent "may not count"
  check "and is written as given ($one)" logged "Waiting for $one, because nobody has looked"
done
for one in "run #7" "https://github.com/ourostack/example/actions/runs/7/job/8" "#5 to merge" "OuroStack/Example#5" "https://github.com/ourostack/example/issues/5" "a person: Because" "a reader" "the next release" "a release, soon" "a person:" "a person: " "https://github.com/ourostack/example/pull/9#issuecomment-4"; do
  stub ""; waiting_pr
  expect 0 "a wait for '$one' is written all the same" ouro "$clone" s wait 5 "$one, because nobody has looked"
  check "on the pull request ($one)" logged "pr comment https://github.com/ourostack/example/pull/5"
  check "and its writer hears how to say it ($one)" outputs "may not count"
done
stub ""; waiting_pr
for one in "a date: the offer ends on 20 January" "A date: the offer ends on 20 January" "**Waiting for:** a date: the offer ends on 20 January" "Waiting on a date: the offer ends on 20 January"; do
  stub ""; waiting_pr
  expect 0 "a date gives its reason by itself ($one)" ouro "$clone" s wait 5 "$one"
  check "in the words programs read ($one)" logged "Waiting for a date: the offer ends on 20 January"
  check "and isn't asked for another ($one)" silent "Say why it waits"
  check "nor told that it may not count ($one)" silent "may not count"
done
# #6006 in ouroboros waited for an answer that was given on its issue, where nobody saw the wait.
question="put these lines in your question"
for one in "a person: the coordinator's answer on #9" "the coordinator's decision on the setting" "the owner's approval of the price" "the owner to decide on the price" \
  "#9, where the owner answers which colour" "the owner's OK on the price" "the owner's sign-off" "a reader" "another independent reader"; do
  stub ""; waiting_pr
  expect 0 "a wait for an answer ($one)" ouro "$clone" s wait 5 "$one, because only they know"
  check "gives the lines for the question ($one)" outputs "$question"
  check "with the link of the wait and the command that ends it" outputs "run gh ouro-pr end-wait https://github.com/ourostack/example/pull/5#issuecomment-"
  check "that it shows the wait first" outputs "That ends nothing yet. It shows you the whole wait and two commands"
  check "what that can set off" outputs "one ends it, for when nothing still stops the pull request from merging"
  check "and how to keep it waiting" outputs "one writes it again, for when part is still open or something has to change first"
  # Straight to it, whoever answers wrote over a stop in the wait that they were never shown.
  check "but not the command that writes over it" eval '! grep -A1 "$question" "$work/out" | tail -n 1 | grep "ouro-pr wait" >/dev/null'
  # Backticks in them once made the shell end the wait while the question was being asked.
  line=$(grep -A1 "$question" "$work/out" | tail -n 1)
  for shell in bash zsh; do
    command -v "$shell" >/dev/null || continue
    printf 'gh() { echo RAN >>"%s"; }\nsaid="Which colour? %s"\n' "$work/pasted" "$line" >"$work/paste"; rm -f "$work/pasted"
    check "and pasted into a quoted question, $shell runs none of it" eval '"$shell" "$work/paste" && [ ! -e "$work/pasted" ]'
  done
done
for one in "#9 to merge, because its author's answer needs it" "a release: .NET 10, because this needs it" "a date: the decision falls on 20 January" \
  "https://github.com/ourostack/example/actions/runs/9 to confirm the fix" "a build to say whether it works" "https://github.com/ourostack/example/pull/9 to merge with the reply fix" \
  "a release: the one with the reply button" "#12 (the answer cache) to merge" "something outside GitHub: the decision of a store's review"; do
  stub ""; waiting_pr
  expect 0 "a wait for no answer ($one)" ouro "$clone" s wait 5 "$one"
  check "gives no lines for a question ($one)" silent "$question"
done
stub ""; waiting_pr
expect 0 "a dry run of a wait for an answer" ouro "$clone" s wait 5 "a person: a reader, because nobody has read it" --dry-run
check "has no comment to link, so it gives none" silent "$question"
# grep that stopped at its first match once broke the pipe it read from, so a long line counted as no match.
stub ""; waiting_pr
expect 0 "a wait for an answer with a very long first line" ouro "$clone" s wait 5 "a person: the owner's answer on $(printf 'the colour of the boat %.0s' {1..2500}), because only they know"
check "gives the lines for the question, however long" outputs "$question"
for blank in "what is still missing, because why" "<what is still missing>, because <why>" "<what>, because <why>" "<the fix>, because <why>" "<all of it again>" "What is still missing, because why." "<what is in the way now>, because <why>" \
  "a person: what is still missing, because why" "[what is still missing], because [why]" "what is still missing, because why. Look again by: 2027-01-09T09:00Z"; do
  stub ""; waiting_pr
  expect 2 "a wait whose words were never filled in ($blank)" ouro "$clone" s wait 5 "$blank"
  check "says to fill them in" outputs "fill in what it waits for and why"
  check "and writes no wait" lacks "pr comment"
  check "and leaves auto-merge alone" lacks "--disable-auto"
done
stub ""; waiting_pr
expect 0 "a wait that only starts like that" ouro "$clone" s wait 5 "a person: what is still missing, because why it fails is known only to them"
stub ""; waiting_pr
expect 0 "a person and no more says too little" ouro "$clone" s wait 5 "a person: because nobody has looked"
check "and its writer hears it" outputs "may not count"
for pair in "**A release:** .NET 10|a release: .NET 10" "a person:**the designer**|a person: **the designer**" "a run https://github.com/o/r/actions/runs/7|https://github.com/o/r/actions/runs/7" \
  "run https://example.com/deploy.sh on the mini|run https://example.com/deploy.sh on the mini"; do
  stub ""; waiting_pr
  expect 0 "a wait for ${pair%|*}, in bold or not" ouro "$clone" s wait 5 "${pair%|*}, because it failed"
  check "says ${pair#*|}" logged "Waiting for ${pair#*|}, because it failed"
done
stub ""; waiting_pr
expect 2 "a time and nothing else is no wait" ouro "$clone" s wait 5 "Look again by: 2027-01-16T08:00Z"
check "and is not written" lacks "pr comment"
check "nor does it stop the merge" lacks "disable-auto"
expect 0 "a wait for the pull request itself" ouro "$clone" s wait 5 "#5 to merge, because x"
check "says that it is the same one" outputs "It names this pull request itself"
expect 0 "a date has nobody who starts it" ouro "$clone" s wait 5 "a date: the offer ends on 20 January"
check "so nobody is asked for" silent "Say who starts it"
expect 0 "text from Windows" ouro "$clone" s wait 5 $'#9 to merge, because this needs it\r\nWho starts: a baker\r\n'
check "loses only its \\r" lacks $'\r'
# A number is an issue's or a pull request's, so a run's number has to stay one.
for pair in "the run #7|the run #7" "run #7 to pass|run #7 to pass" "the pull request #7|#7" "PR ourostack/other#7|ourostack/other#7" "issue https://github.com/o/r/issues/7|https://github.com/o/r/issues/7" "the run https://github.com/o/r/actions/runs/7|https://github.com/o/r/actions/runs/7" "Waiting for: #7|#7" \
  "the #12 run to pass|the #12 run to pass" "the issue #12 reporter to answer|the issue #12 reporter to answer"; do
  stub ""; waiting_pr
  expect 0 "a wait for ${pair%|*}" ouro "$clone" s wait 5 "${pair%|*}, because it failed"
  check "says ${pair#*|}" logged "Waiting for ${pair#*|}, because it failed"
done
for kind in "a date: the offer ends" "a release: the next one" "something outside GitHub: a parcel"; do
  expect 0 "a wait with nothing to run ($kind)" ouro "$clone" s wait 5 "$kind, because it needs that"
  check "is not asked for a command ($kind)" silent "Add the command"
done
stub ""; waiting_pr
expect 0 "a wait for a pull request and a run is written" ouro "$clone" s wait 5 "#9 to merge and https://github.com/ourostack/example/actions/runs/7 to pass, because this needs both"
check "with the writer's words" logged "What ends the wait: #9 to merge and https://github.com"
check "and asks for one wait each" outputs "Give several things a wait each"
stub ""; waiting_pr "OWNER|Waiting on ten runs, because it failed once"
expect 0 "a standing wait can be changed" ouro "$clone" s wait 5 "ten runs, because it failed once. Look again by: 2027-01-16T08:00Z" --which 101
check "in its own comment" logged "--method PATCH repos/ourostack/example/issues/comments/101"
check "with the new time" logged "Look again by: 2027-01-16T08:00Z"
check "without a second wait" lacks "pr comment"
# A time that moves says what somebody looked at, or a wait nobody looks at can stand for good.
timed=$'Waiting for #9 to merge, because this needs it\n\nLook again by: 2027-01-15T08:00Z\nChecked: #9 at 07:00Z, its build was red\n'
moved() { # moved <name> <the new text>: that wait, written again
  stub ""; waiting_pr "OWNER|$timed"
  expect 0 "$1" ouro "$clone" s wait 5 "$2" --which 101
  check "it is written ($1)" logged "--method PATCH repos/ourostack/example/issues/comments/101"
}
moved "a time moved with no look" "#9 to merge, because this needs it. Look again by: 2027-01-16T08:00Z"
check "asks what was looked at" outputs "Checked: <what you looked at, and why it still isn't there>"
moved "a time moved with only the last look" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\nChecked: #9 at 07:00Z, its build was red'
check "asks for a new one" outputs "Checked: <what you looked at"
moved "a time moved with a new look" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\nChecked: #9 at 07:00Z, its build was red\nChecked: #9 again, it is queued now'
check "asks for nothing" silent "Checked: <what you looked at"
check "and the look is on the pull request" logged "Checked: #9 again, it is queued now"
moved "the last look with other marks" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\n1. Checked: #9 at 07:00Z, its build was red  '
check "is still the last one" outputs "Checked: <what you looked at"
moved "a look in code" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\n\n```\n  Checked: true\n```'
check "is no look" outputs "Checked: <what you looked at"
check "and stays as it is" grep -qxF "  Checked: true" "$work/stub/log"
moved "a look below code in a line" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\n```make test``` ran\nChecked: #9 again, it is queued now'
check "counts" silent "Checked: <what you looked at"
moved "a look inside longer code" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\n````\n```\nChecked: an example\n````'
check "doesn't" outputs "Checked: <what you looked at"
for typed in "Waiting on #9, because x. Look again by: 2027-01-16T08:00Z" "Waiting on #9, because x"; do
  stub ""; waiting_pr "OWNER|$typed"
  expect 0 "one somebody typed is rewritten: $typed" ouro "$clone" s wait 5 "#9, because x. Look again by: 2027-01-16T08:00Z" --which 101
  check "and its time hasn't moved: $typed" silent "Checked: <what you looked at"
done
moved "a time made earlier" "#9 to merge, because this needs it. Look again by: 2027-01-15T07:30Z"
check "asks for no look either" silent "Checked: <what you looked at"
# A claim's own text, copied in, would make it a claim's wait, which holds no merge.
stub ""; waiting_pr
expect 0 "a wait with a claim's marker in it" ouro "$clone" s wait 5 $'#9 to merge, because this needs it\n\n<!-- ouro-claim: s -->\n<!-- ouro-hold-ended: 101 -->'
check "keeps the words" logged "<!-- ouro claim: s -->"
check "and not what programs read" lacks "<!-- ouro-claim: s -->"
check "nor an end's" lacks "<!-- ouro-hold-ended: 101 -->"
moved "a look written as a list" $'#9 to merge, because this needs it\nLook again by: 2027-01-16T08:00Z\n- **Checked:** #9 again, it is queued now'
check "stays as it is" grep -qxF -- "- **Checked:** #9 again, it is queued now" "$work/stub/log"
check "and is not asked for again" silent "Checked: <what you looked at"
moved "a wait rewritten with the same time" "#9 to merge, because this needs it and its test. Look again by: 2027-01-15T08:00Z"
check "asks for no look" silent "Checked: <what you looked at"
stub ""; waiting_pr "OWNER|Waiting on ten runs, because it failed once"
expect 1 "a comment that isn't a wait is left alone" ouro "$clone" s wait 5 "ten runs, because it failed once" --which 999
check "nothing is written" lacks "PATCH"
stub ""; waiting_pr
expect 0 "a queue test can still be held" ouro "$clone" s wait 5 "macOS Rust tests, because they run in the merge queue"
check "the queue advice is conditional" outputs "If the merge queue runs"
stub ""; waiting_pr
expect 0 "the hold an unread pull request is told to use works as printed" ouro "$clone" s wait 5 "$hold_for"
check "and it's on the pull request" logged "Waiting for a person: a reader, because nobody else has read it"
check "a wait for a reader is not asked for a command" silent "Add the command"
stub ""; waiting_pr
jq '.body = "Auto-merge stays off until the evaluation passes."' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"
expect 0 "an existing PR with an unrecorded wait is still published" ouro "$clone" s
check "its actual description is checked" outputs "This description seems to say the pull request waits"
stub ""; waiting_pr
jq '.body = "Auto-merge stays off until the evaluation passes."' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"
refuse 'pr view .*--json body '
expect 0 "a description that cannot be read does not stop publishing" ouro "$clone" s
check "no unconfirmed wait is reported" silent "This description seems to say the pull request waits"
stub ""; waiting_pr "OWNER|Waiting on ten runs, because it failed once" "OWNER|No longer waiting: ten of ten passed"
jq '.body = "Auto-merge stays off until the evaluation passes."' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"
expect 0 "a push after the wait ended is published" ouro "$clone" s
check "and says to take the wait out of the description" outputs "Its wait has ended"
check "not to record it again" silent "record it so someone can end it"
stub ""; waiting_pr "OWNER|Waiting on ten runs, because it failed once" "OWNER|Pushed a fix"
jq '.body = "Auto-merge stays off until the evaluation passes."' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"
expect 1 "a waiting pull request is not merged" ouro "$clone" s merge 5
check "it says what it waits on" outputs "Waiting on ten runs, because it failed once"
check "and merges nothing" lacks "pr merge"
expect 0 "a push to it still goes out" ouro "$clone" s
check "with auto-merge left off" lacks "pr merge"
check "an existing hold does not ask for another" silent "This description seems to say the pull request waits"
expect 0 "the wait is ended with what came of it" ouro "$clone" s merge 5 --done-waiting "ten of ten passed"
check "the end is on the pull request" logged "No longer waiting: ten of ten passed"
check "and it merges" logged "pr merge --squash"
# "Waiting for" holds with a time to look again on a line of its own, wherever that is: people also write "Waiting for CI" and mean no hold.
# Three drafts in ourostack/desk have it on their third, fourth and fifth line (#4470, #4114, #4061). A time that has passed ends nothing.
time_line="Look again by: 2027-01-15T07:00Z"
for rest in $'\n\n'"$time_line"$'\nWho looks: its owner' $'\n\nIts parent landed.\n'"$time_line" $'\n\nIt met 27 of 27.\n\n'"$time_line"$'  \r\nThe drain checks.' $'\n\n```\nexample\n```\n'"$time_line"; do
  stub ""; waiting_pr "OWNER|Waiting for the change in group 18$rest"
  expect 1 "one that says Waiting for, with a time, isn't merged" ouro "$clone" s merge 5
  check "it says what it waits for" outputs "Waiting for the change in group 18"
done
# gh reads the comments with a jq of its own, which refuses some patterns that jq takes, and the tests' gh answers with jq. So this asks the real one.
mkdir "$work/no-sign-in"
own_jq() { # own_jq: the holds on the stub's pull request as gh's own jq finds them
  (cd "$clone" && export OURO_PR_LIB=1 OURO_PR_MAIN=1 GH_CONFIG_DIR="$work/no-sign-in" && unset GH_TOKEN GITHUB_TOKEN && bash -c 'source "$1"; real=$2 pr=$3
    gh() { [ "$1 $2" = "pr view" ] || return 1; local filter; for filter; do :; done; "$real" auth status --json hosts --jq "$(cat "$pr") | $filter"; }
    holds https://github.com/ourostack/example/pull/5' _ "$script" "$real_gh" "$work/stub/pr" 2>&1)
}
stub ""; waiting_pr "OWNER|Waiting on ten runs" $'OWNER|Waiting for #9\n\n```\nx\n```\n'"$time_line" "OWNER|Waiting for CI" "OWNER|No longer waiting for CI" $'OWNER|No longer waiting: done\n\n<!-- ouro-hold-ended: 101 -->'
same "gh's own jq finds the holds too" $'on 102 Waiting for #9 ("No longer waiting for CI" came later, and ended nothing, because it does not say clearly which wait it means)\noff 101 Waiting on ten runs' "$(own_jq | grep -v '^is ')"
stub ""; waiting_pr $'OWNER|_Waiting for_ #9\n\n'"$time_line"
expect 1 "in italics too" ouro "$clone" s merge 5
# Only a closed code block is left out. What can't be told from text counts, because a hold that is missed can't be undone.
for rest in $'\n\n```npm test``` fails\n'"$time_line" $'\n\n- ```\n  x\n  ```\n'"$time_line" $'\n\n```\nx\n'"$time_line"; do
  stub ""; waiting_pr "OWNER|Waiting for #9$rest"
  expect 1 "text that isn't a closed code block holds: $rest" ouro "$clone" s merge 5
done
# An end names the hold of the marker on a line of its own. One it only shows, in code or in a sentence, lifted the wrong hold.
for end in "No longer waiting for the look" "No longer waiting on the look" "No longer waiting: seen"; do
  for shown in $'\n\n```\n<!-- ouro-hold-ended: 101 -->\n```\n' $', unlike <!-- ouro-hold-ended: 101 -->\n\n'; do
    stub ""; waiting_pr "OWNER|Waiting on ten runs" "OWNER|Waiting on a look" "OWNER|$end$shown<!-- ouro-hold-ended: 102 -->"
    expect 1 "one that shows a marker and has another: $end$shown" ouro "$clone" s merge 5
    check "the one it shows still holds" outputs "- Waiting on ten runs"
    check "the one it has is over" lacks_out "- Waiting on a look"
    stub ""; waiting_pr "OWNER|Waiting on ten runs" "OWNER|$end$shown"
    expect 1 "one that only shows a marker ends nothing: $end$shown" ouro "$clone" s merge 5
    check "and says so" outputs "ended nothing, because it does not say clearly which wait it means"
  done
done
for text in "Waiting for CI" "Waiting for #9, because this needs it. $time_line" $'Waiting for CI\n\nLook again by: tomorrow' $'Waiting for CI\n\n'"$time_line or so" \
  $'Waiting for #9\n\n'"$time_line"$'\n\n<!-- ouro-claim: session-a -->' $'Waiting for CI\n\n> '"$time_line" $'Waiting for CI\n\n```\n'"$time_line"$'\n```' $'Waiting forever is no plan\n\n'"$time_line"; do
  stub ""; waiting_pr "OWNER|$text"
  expect 0 "no hold: $text" ouro "$clone" s merge 5
done
for held in "Waiting on ten runs, because it failed once" $'**Waiting for** #9 to merge\n\n'"$time_line"; do
  stub ""; waiting_pr "OWNER|$held" "MEMBER|No longer waiting for CI"
  expect 1 "No longer waiting for, which names no hold, ends none: $held" ouro "$clone" s merge 5
  check "says that it ended none" outputs '("No longer waiting for CI" came later, and ended nothing, because it does not say clearly which wait it means)'
  check "and gives the command that does" outputs '--which 101 --done-waiting'
  stub ""; waiting_pr "OWNER|$held" $'MEMBER|No longer waiting for it\n\n```\n<!-- ouro-hold-ended: 101 -->\n```'
  expect 1 "nor does one that only shows it: $held" ouro "$clone" s merge 5
  stub ""; waiting_pr "OWNER|$held" $'MEMBER|No longer waiting for it\n\n<!-- ouro-hold-ended: 101 -->'
  expect 0 "and ends the one it names: $held" ouro "$clone" s merge 5
done
stub ""; waiting_pr "OWNER|**Waiting on** ten runs, because it failed once" "MEMBER|No longer waiting: ten of ten passed"
expect 0 "an ended wait holds nothing" ouro "$clone" s merge 5

# The commits' credit line and the squash message (#749). commits <message...> are the pull request's commits.
commits() { jq -n '{commits: ($ARGS.positional | map({commit: {message: .}}))}' --args "$@" >"$work/stub/commits"; }
described() { jq --arg body "$1" '.body = $body' "$work/stub/pr" >"$work/pr"; mv "$work/pr" "$work/stub/pr"; }
merged_message() { ouro "$clone" s merge 5 >"$work/out" 2>&1 || echo "it was not merged"; squash_message | sed 's| https://github.com/ourostack/example/pull/5$||'; }
fresh() { stub ""; waiting_pr; }
fresh; commits $'Fix it\n\n'"$cloud"
same "a commit has the line, the description doesn't: the squash message has it" $'What it does\n\n'"$cloud" "$(merged_message)"
check "with no wait put on it" lacks "Waiting for"
fresh; commits $'Fix it\n\n'"$cloud" $'More\n\n'"$cloud" "Plain"; described $'What it does\n\n'"$cloud"
same "several commits and the description have it: still once" $'What it does\n\n'"$cloud" "$(merged_message)"
fresh; commits $'Fix it\r\n\r\n'"$cloud"$'\r\nSession: 1\r'
same "whatever ends its lines, and wherever it is in the message" $'What it does\n\n'"$cloud" "$(merged_message)"
fresh; commits $'Fix it\n\n'"$cloud"; described $'What it does\n\nDesk-Task: a/b\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>'
same "it joins the trailers that are there, and Ari's own line stays" $'What it does\n\nDesk-Task: a/b\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>\n'"$cloud" "$(merged_message)"
fresh; commits $'Fix it\n\n'"$cloud"; described ""
same "with no description, the line is the message" "$cloud" "$(merged_message)"
fresh; commits "Fix it"; described $'What it does\n\n'"$cloud"
same "a description that has it when no commit does credits nobody" "What it does" "$(merged_message)"
fresh; commits $'Fix it\n\nCo-authored-by: Copilot <c@example.com>\nCo-authored-by: Claude <noreply@anthropic.com>'; described $'What it does\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Ari Mendelow <claude@example.com>'
same "other AI credit stays out" "What it does" "$(merged_message)"
fresh; commits $'Fix it\n\n'"$cloud and more" $'Explain\n\nThe line is `'"$cloud"'`:\n\n    '"$cloud"
same "and a line that only holds it is not it" "What it does" "$(merged_message)"
fresh; commits $'Fix it\n\n'"$cloud"
expect 0 "a dry run of a merge" ouro "$clone" s merge 5 --dry-run
check "shows the message, line and all" outputs "$cloud"
check "says nothing is armed" silent "auto-merge on"
check "and merges nothing" lacks "pr merge"
fresh; : >"$work/stub/commits-fail"
expect 1 "commits that can't be read stop the merge, since one may have the line" ouro "$clone" s merge 5
check "it says why" outputs "could not read the commits"
check "auto-merge that was on with an older message is turned off" logged "pr merge --disable-auto"
check "and nothing merges" lacks "pr merge --squash"
rm -f "$work/stub/commits-fail"
echo '[{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]' >"$work/stub/rules"
fresh; commits $'Fix it\n\n'"$cloud"
expect 0 "where GitHub does the waiting" ouro "$clone" s merge 5
check "auto-merge is given the line too" logged "pr merge --auto --squash"
same "once" 1 "$(times_in_message)"
# A push brings the first commit with the line, and GitHub's own list is still behind it.
fresh; commits "Fix it"; echo cloud >"$clone/cloud"; git -C "$clone" add cloud; git -C "$clone" commit -q -m "From the cloud" -m "$cloud"
echo '{"data":{"repository":{"autoMergeAllowed":true,"squashMergeAllowed":true,"mergeQueue":null}}}' >"$work/stub/queue"
expect 0 "a push to an open pull request" ouro "$clone" s
same "puts the pushed commit's line in the message" 1 "$(times_in_message)"
: >"$work/stub/log"; echo 'pr view .*--json body' >"$work/stub/refuse"
expect 1 "a description that can't be read stops the merge" ouro "$clone" s merge 5
check "so no empty message lands" lacks "pr merge --auto"
rm -f "$work/stub/rules" "$work/stub/commits" "$work/stub/queue" "$work/stub/refuse"

# Several holds on one pull request (#753). The stub numbers comments from 101.
runs="OWNER|Waiting on ten runs, because it failed once"
answer="MEMBER|Waiting on GitHub Support's answer on ourostack/.github#749, because its commits credit Copilot"
ended() { printf 'MEMBER|No longer waiting: done\n\n<!-- ouro-hold-ended: %s -->' "$1"; }
stub ""; waiting_pr "$runs" "OWNER|Pushed a fix" "$answer"
expect 1 "two holds: it is not merged" ouro "$clone" s merge 5
check "the older hold shows" outputs "Waiting on ten runs, because it failed once"
check "and the newer one" outputs "Waiting on GitHub Support's answer"
check "each with its own way to end it" outputs "pull/5 --which 101 --done-waiting"
expect 1 "two holds: ending one says which" ouro "$clone" s merge 5 --done-waiting "ten of ten passed"
check "so neither is ended" lacks "No longer waiting: ten of ten"
expect 1 "one of two holds is ended" ouro "$clone" s merge 5 --which 101 --done-waiting "ten of ten passed"
check "its comment records which" logged "<!-- ouro-hold-ended: 101 -->"
check "the other still shows" outputs "Waiting on GitHub Support's answer"
check "and nothing merges" lacks "pr merge"
stub ""; waiting_pr "$runs" "$answer" "$(ended 101)"
expect 1 "the hold that is left still holds" ouro "$clone" s merge 5
check "the ended one is gone" silent "ten runs"
expect 0 "a push still goes out" ouro "$clone" s
check "with auto-merge left off for it" lacks "pr merge"
expect 0 "once the last hold ends" ouro "$clone" s merge 5 --which 102 --done-waiting "Support says yes"
check "it merges" logged "pr merge --squash"
stub ""; waiting_pr "$runs" "$answer" "$(ended 102)" "$(ended 101)"
expect 0 "two holds, both ended, in either order: it merges" ouro "$clone" s merge 5
stub ""; waiting_pr "$runs" "$answer" "OWNER|No longer waiting on ten runs: ten of ten passed"
expect 1 "with two holds, an end that doesn't say which ends neither" ouro "$clone" s merge 5
check "so the older one still holds" outputs "Waiting on ten runs"
check "and so does the newer" outputs "Waiting on GitHub Support's answer"
stub ""; waiting_pr "$runs" "OWNER|> No longer waiting: done" "OWNER|> Waiting on ten runs, because it failed once"
expect 1 "quoting an end doesn't end the hold" ouro "$clone" s merge 5
same "and quoting a hold doesn't add one" 1 "$(grep -c 'Waiting on ten runs' "$work/out")"
stub ""; waiting_pr "$runs" "$answer" "$(ended 102)"
expect 1 "repeating the command that ended one hold doesn't end the other" ouro "$clone" s merge 5 --done-waiting "Support says yes"
check "so nothing is said on the pull request" lacks "pr comment"
check "and nothing merges" lacks "pr merge"
# GitHub often refuses our account new comments for half an hour or more, and still takes an edit (#963).
comment_of() { jq -r --arg id "$1" '.comments[] | select(.url | endswith("-" + $id)) | .body' "$work/stub/pr"; }
tool_wait() { printf 'Waiting on %s\n\nLook again by: 2027-01-16T08:00Z\nWhat ends the wait:\n- #9 merging\n\nOnce that has happened, or if nobody is on it any more (it was s), anyone can end the wait: `gh ouro-pr merge %s --done-waiting "<what came of it>"`\nTo set a new time or change what it says: `gh ouro-pr wait %s "<all of it again>" --hold <the link of this comment>`' "$1" "$pull" "$pull"; }
pull=https://github.com/ourostack/example/pull/5
wait_text=$(tool_wait "#9 to merge, because its test fails")
clock_reads() { PR="$work/stub/pr" CLOCK="$here/../../pr-clock/pr-clock.mjs" node --input-type=module -e 'import { readFileSync } from "node:fs"; const { everyWait } = await import(process.env.CLOCK); for (const w of everyWait({ comments: { nodes: JSON.parse(readFileSync(process.env.PR, "utf8")).comments } })) console.log(`${w.ended} ${w.said}\n${w.body}`);'; }
stub ""; waiting_pr "OWNER|$wait_text|alice"; refuse '^pr comment'
expect 0 "a wait ends while GitHub takes no new comment" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "and it merges" logged "pr merge --squash"
same "its own comment says that it ended, what came of it, when and what it waited for" $'No longer waiting: #9 merged\n\n<!-- ouro-hold-ended: 101 -->\n\nThis wait ended at 2027-01-15T08:00Z. It was:\n\n> Waiting on #9 to merge, because its test fails\n> \n> What ends the wait:\n> - #9 merging' "$(comment_of 101)"
expect 0 "so it holds nothing afterwards" ouro "$clone" s merge 5
same "and the PR clock reads it as one that ended, with its own words" $'true Waiting on #9 to merge, because its test fails\nWaiting on #9 to merge, because its test fails\n\nWhat ends the wait:\n- #9 merging' \
  "$(clock_reads)"
first_read=$(clock_reads)
stub ""; waiting_pr "OWNER|${wait_text/Waiting on/Waiting for}|alice"; refuse '^pr comment'
expect 0 "one that says Waiting for ends there too" ouro "$clone" s merge 5 --done-waiting "#9 merged"
same "and the PR clock reads that" "${first_read//Waiting on/Waiting for}" "$(clock_reads)"
# What came of it may be several lines, with code in them. Put before the marker, a fence hid it, and the wait stood on or another ended.
bt='```'
for came in "$bt"$'\n9 passed\n'"$bt" "$bt"$'\n9 passed' $'all passed\n\n'"$bt"$'\n<!-- ouro-hold-ended: 102 -->\n'"$bt"$'\n\n> as it said' $'like <!-- ouro-hold-ended: 102 -->\n<!-- ouro-hold-ended: 102 -->'; do
  for way in "its own comment" "a new one"; do
    # A wait somebody typed is ended by a new comment. Its own text has code too, and another wait stands.
    if [ "$way" = "a new one" ]; then stands=$'Waiting on my look\n\n'"$bt"$'\nx\n'"$bt"; else stands=${wait_text/- #9 merging/"$bt"$'\nmake test\n'"$bt"$'\n- #9 merging'}; fi
    stub ""; waiting_pr "OWNER|$stands|alice" "$answer"
    expect 1 "one of two waits ends in $way, and what came of it has code: $came" ouro "$clone" s merge 5 --which 101 --done-waiting "$came"
    check "that one has ended" lacks_out "- ${stands%%$'\n'*}"
    check "and not the other" outputs "- Waiting on GitHub Support's answer"
    same "the PR clock agrees" "true false" "$(clock_reads | grep -oE '^(true|false) Waiting' | cut -d' ' -f1 | sort -r | tr '\n' ' ' | sed 's/ $//')"
    check "and every word of it is there" awk -v want="$(tail -n 1 <<<"$came" | sed 's/<!-- ouro-/<!-- ouro /')" 'index($0, want) { found = 1 } END { exit !found }' "$work/stub/pr"
  done
done
# Where it isn't clear which wait an end means, they stand, and it says so.
stub ""; waiting_pr "OWNER|Waiting on ten runs" "OWNER|Waiting on a look" "OWNER|No longer waiting: done"
expect 1 "an end that could mean either of two" ouro "$clone" s merge 5
check "ends neither, and says so" outputs '- Waiting on ten runs ("No longer waiting: done" came later, and ended nothing'
check "nor the other" outputs '- Waiting on a look ("No longer waiting: done" came later, and ended nothing'
stub ""; waiting_pr "OWNER|$wait_text|alice" "$answer"; refuse '^pr comment'
expect 1 "one of two waits ends in its own comment" ouro "$clone" s merge 5 --which 101 --done-waiting "#9 merged"
same "the other's stays as it was" "${answer#*|}" "$(comment_of 102)"
expect 1 "running that again without --which doesn't end the other" ouro "$clone" s merge 5 --done-waiting "#9 merged"
same "which still stands" "${answer#*|}" "$(comment_of 102)"
stub ""; waiting_pr "OWNER|$wait_text|alice"; refuse '^pr comment|^pr view .*--json comments'
expect 0 "a wait read over REST ends in its own comment too" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "which says so" grep -q "^No longer waiting: #9 merged" <(comment_of 101)
check "and it merges" logged "pr merge --squash"
stub ""; waiting_pr "OWNER|$wait_text|alice"; refuse 'method PATCH'
expect 0 "a wait whose edit is refused ends in a new comment" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "which says which" logged "pr comment $pull --body No longer waiting: #9 merged"
check "and it merges" logged "pr merge --squash"
stub ""; waiting_pr "OWNER|$wait_text|alice"; refuse 'method PATCH|^pr comment'
expect 1 "when GitHub takes neither, nothing merges" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "it says that the wait still stands" outputs "not merged: GitHub took no comment that ends the wait, so it still stands"
check "with GitHub's own words" outputs "API rate limit already exceeded"
check "and leaves it alone" lacks "pr merge"
stub ""; waiting_pr "OWNER|$wait_text|alice"
expect 0 "a dry run of an end" ouro "$clone" s merge 5 --done-waiting "#9 merged" --dry-run
same "changes no comment" "$wait_text" "$(comment_of 101)"

# GitHub lets us edit anybody's comment, so only a wait this tool wrote is rewritten. The stub takes every edit here.
typed="Waiting on my look at the colours, because I want to see them"
for by in "|bob" "" "|alice"; do
  stub ""; waiting_pr "OWNER|$typed$by"
  expect 0 "a wait typed by hand ends (author: ${by#|})" ouro "$clone" s merge 5 --done-waiting "they are fine"
  same "with its words as they were" "$typed" "$(comment_of 101)"
  same "in a new comment, as before" $'No longer waiting: they are fine\n\nThat ends [this wait]('"$pull"$'#issuecomment-101).\n\n<!-- ouro-hold-ended: 101 -->' "$(comment_of 102)"
  check "and it merges" logged "pr merge --squash"
done
hand_edits() { jq --arg by "$1" '.comments[0] |= (.edits = [{diff: .body, editor: {login: $by}}, {diff: "older", editor: {login: "alice"}}])' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"; }
for case in "bob wrote it in the same form||bob" "bob changed it since|bob|alice" "it was changed on the web since|alice|alice" "a line was added below it||alice"; do
  IFS='|' read -r why editor author <<<"$case"
  text=$wait_text
  case $why in *web*) text=${wait_text//$'\n'/$'\r\n'} ;; *below*) text+=$'\n\nAnd on my look at the colours.' ;; esac
  stub ""; waiting_pr "OWNER|$text|$author"; [ -z "$editor" ] || hand_edits "$editor"
  expect 0 "a wait of this tool's form ends when $why" ouro "$clone" s merge 5 --done-waiting "#9 merged"
  same "with its words as they were" "$text" "$(comment_of 101)"
  check "and it merges" logged "pr merge --squash"
done

# Somebody changes the wait while a run ends it.
more=$(tool_wait "#9 and on the privacy answer, because its test fails")
for at in before-look before-edit after-edit; do
  stub ""; waiting_pr "OWNER|$wait_text|alice"; printf '%s' "$more" >"$work/stub/$at"
  expect 1 "a wait changed while a run ends it isn't ended ($at)" ouro "$clone" s merge 5 --done-waiting "#9 merged"
  same "and keeps the new text" "$more" "$(comment_of 101)"
  check "and nothing merges" lacks "pr merge --squash"
  check "which it says" outputs "omebody changed"
done
for at in before-look after-edit; do
  stub ""; waiting_pr "OWNER|$typed|bob"; printf '%s and the words' "$typed" >"$work/stub/$at"
  expect 1 "nor is one a person typed ($at)" ouro "$clone" s merge 5 --done-waiting "they are fine"
  same "it still stands with its new words" "false $typed and the words" "$(clock_reads | head -n 1)"
  check "and nothing merges" lacks "pr merge --squash"
done

# Two runs end one wait: the other's end arrives just before this one looks, or just before or after it edits.
end_text() { printf 'No longer waiting: %s\n\n<!-- ouro-hold-ended: 101 -->\n\nThis wait ended at 2027-01-15T07:59Z. It was:\n\n%s' "$1" "$(printf '> Waiting on #9 to merge, because its test fails\n> \n> What ends the wait:\n> - #9 merging')"; }
for at in before-look before-edit after-edit; do
  stub ""; waiting_pr "OWNER|$wait_text|alice"; end_text "#10 merged" >"$work/stub/$at"
  expect 0 "two runs can end one wait ($at)" ouro "$clone" s merge 5 --done-waiting "#11 merged"
  same "and readers get its own words" "$first_read" "$(clock_reads)"
  check "and it merges" logged "pr merge --squash"
done

# A wait set again while another run ends it.
for at in while-stopping before-edit; do
  stub ""; waiting_pr "OWNER|$wait_text|alice"; end_text "#9 merged" >"$work/stub/$at"
  expect 1 "a wait that ended meanwhile isn't set again ($at)" ouro "$clone" s wait 5 "#9 to merge, because its test still fails. Look again by: 2027-01-16T09:00Z" --which 101
  same "it stays ended" "$(end_text "#9 merged")" "$(comment_of 101)"
  check "and it says what to do" outputs "without --which if that wait has ended"
done
stub ""; waiting_pr "OWNER|$wait_text|alice"
expect 0 "a wait nobody else touches is set again" ouro "$clone" s wait 5 "#9 to merge, because its test still fails. Look again by: 2027-01-16T09:00Z" --which 101
expect 0 "and ends in its own comment later" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "without a new one" lacks "pr comment"

# GitHub makes the edit and loses its answer.
stub ""; waiting_pr "OWNER|$wait_text|alice"; refuse '^pr comment'; : >"$work/stub/lost-answer"
expect 0 "an edit that landed without an answer ends the wait" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "and it merges" logged "pr merge --squash"
stub ""; waiting_pr "OWNER|$wait_text|alice"; : >"$work/stub/lost-answer"; echo 'userContentEdits|json comments|issues/5/comments|^pr comment' >"$work/stub/after-edit-refuse"
expect 1 "one that can't be read back either doesn't merge" ouro "$clone" s merge 5 --done-waiting "#9 merged"
check "it says that it can't tell" outputs "this can't tell whether the wait has ended"
check "and doesn't say that it still stands" silent "still stands"
rm -f "$work/stub/refuse"
expect 0 "running it again merges" ouro "$clone" s merge 5 --done-waiting "#9 merged"
stub ""; waiting_pr "$runs" "$answer"
expect 1 "a hold that isn't there can't be ended" ouro "$clone" s merge 5 --which 999 --done-waiting "done"
check "and nothing is said on the pull request" lacks "pr comment"
expect 2 "--which says what came of it" ouro "$clone" s merge 5 --which 101
stub ""; waiting_pr "$runs" "$answer" "$(ended 102)" "OWNER|No longer waiting on Support: they said yes"
expect 1 "a second note about a hold already ended doesn't end the other" ouro "$clone" s merge 5
stub ""; waiting_pr; cp "$work/stub/pr" "$work/free-pr"; waiting_pr "$runs"; mv "$work/stub/pr" "$work/stub/pr-after-checks"; cp "$work/free-pr" "$work/stub/pr"
expect 1 "a hold put on while its checks run stops the merge" ouro "$clone" s merge 5
check "it says what it waits on" outputs "Waiting on ten runs"
check "and nothing merges" lacks "pr merge"
rm -f "$work/stub/pr-after-checks"
stub ""; waiting_pr; jq 'del(.comments)' "$work/stub/pr" >"$work/pr"; mv "$work/pr" "$work/stub/pr"; : >"$work/stub/rest-comments"
expect 1 "comments that can't be read, over REST either, stop the merge, since one may be a hold" ouro "$clone" s merge 5
check "so nothing merges" lacks "pr merge"
rm -f "$work/stub/rest-comments"

stub ""; waiting_pr "NONE|Waiting on my own idea, because I say so"
expect 0 "a stranger's comment holds nothing" ouro "$clone" s merge 5

# With no required check GitHub merges at once, whatever is still running (drift-remote#48), so merge waits for the checks.
stub ""; waiting_pr
expect 0 "merge waits for the checks where none is required" ouro "$clone" s merge 5
same "it watches them, then merges" "mergeStateStatus merge" "$(grep -oE 'mergeStateStatus|^pr merge' "$work/stub/log" | sed 's/^pr //' | uniq | tr '\n' ' ' | sed 's/ $//')"
check "without the watch that ends at the first refusal" lacks "pr checks"
check "and never asks for auto-merge" lacks "pr merge --auto"
stub ""; : >"$work/stub/no-checks"
expect 0 "a pull request with no checks at all merges" ouro "$clone" s merge 5
check "for real" logged "pr merge --squash"
check "and says no checks run" outputs "no checks run on this pull request"
in_stack "$bottom" merged
expect 0 "so does one at the bottom of a stack" ouro "$clone" s merge 5
check "through GitHub's merge for stacks" logged "$direct"
merges_by '{"id":"queue1"}'; in_stack "$bottom" enqueued
expect 0 "and it joins the merge queue where there is one" ouro "$clone" s merge 5
check "which runs the checks it requires" logged "merge-async -f sha=head1 -f merge_action=merge_queue"
rm -f "$work/stub/stack-pr" "$work/stub/stack" "$work/stub/async-result" "$work/stub/async-poll" "$work/stub/queue"; stub ""
: >"$work/stub/workflows-missing"
echo '[{"type":"dir","name":".github","path":".github"}]' >"$work/stub/root-contents"
echo '[{"type":"file","name":"config.yml","path":".github/config.yml"}]' >"$work/stub/github-contents"
expect 0 "a proven absent workflows directory permits a checkless merge" ouro "$clone" s merge 5
echo '[{"type":"dir","name":"workflows","path":".github/workflows"}]' >"$work/stub/github-contents"
expect 1 "a workflows 404 contradicted by its parent cannot permit a merge" ouro "$clone" s merge 5
echo '{"message":"incomplete"}' >"$work/stub/github-contents"
expect 1 "an incomplete parent listing cannot prove workflows are absent" ouro "$clone" s merge 5
echo '[]' >"$work/stub/root-contents"
expect 0 "a proven absent .github directory permits a checkless merge" ouro "$clone" s merge 5
refuse 'contents\?ref=base1'
expect 1 "a refused root listing cannot prove workflows are absent" ouro "$clone" s merge 5
rm -f "$work/stub/workflows-missing" "$work/stub/root-contents" "$work/stub/github-contents" "$work/stub/refuse"
echo '[{"type":"file","path":".github/workflows/ci.yml","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]' >"$work/stub/workflows"
for yaml in 'on: [' 'on: *events' 'on: !ruby/object:Object {}'; do
  printf '%s\n' "$yaml" >"$work/stub/workflow"; : >"$work/stub/log"
  expect 1 "malformed or unsafe YAML cannot permit a checkless merge: $yaml" ouro "$clone" s merge 5
  check "the parse refusal names the workflow" outputs "workflow .github/workflows/ci.yml, trigger unknown:"
  check "a parse refusal never merges" lacks "pr merge --squash"
done
printf 'on:\n  pull_request:\n    paths:\n      - "src/**"\n' >"$work/stub/workflow"
expect 0 "a path-filtered workflow does not hold unrelated files" ouro "$clone" s merge 5
check "it pins the observed head" logged "--match-head-commit head1"
: >"$work/stub/diff-timeout"; : >"$work/stub/log"
expect 1 "a timed-out diff stops rather than taking the shortcut" ouro "$clone" s merge 5
check "a timed-out diff prints the manual merge command" outputs "to merge without waiting: gh pr merge"
check "a timed-out diff does not merge automatically" lacks "pr merge --squash"
same "a timed-out diff does not resume watching" 2 "$(grep -c "^api graphql --paginate " "$work/stub/log")"
rm -f "$work/stub/diff-timeout"
echo '[[{"filename":"README.md"}]]' >"$work/stub/files"; : >"$work/stub/log"
expect 1 "a changed file without its status is an incomplete diff" ouro "$clone" s merge 5
check "an incomplete diff prints the manual merge command" outputs "to merge without waiting: gh pr merge"
check "an incomplete diff does not merge automatically" lacks "pr merge --squash"
rm -f "$work/stub/files"
jq '.statusCheckRollup = []' "$work/stub/pr" >"$work/stub/pr-new"; mv "$work/stub/pr-new" "$work/stub/pr"
: >"$work/stub/late-check"
: >"$work/stub/log"
expect 1 "a check registered while workflows are inspected stops the merge" ouro "$clone" s merge 5
check "late checks are not merged" lacks "pr merge --squash"
rm -f "$work/stub/late-check"; waiting_pr
echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"late-ci"}]}}]' >"$work/stub/required-after-first"
: >"$work/stub/branch-looks"
: >"$work/stub/rules"
: >"$work/stub/log"
expect 1 "a newly-required check stops a checkless merge" ouro "$clone" s merge 5
check "new required checks leave a manual merge command" outputs "to merge without waiting: gh pr merge"
check "new required checks are not merged" lacks "pr merge --squash"
rm -f "$work/stub/required-after-first" "$work/stub/rules"; waiting_pr
: >"$work/stub/branch-looks"
: >"$work/stub/truncated-after-first"; : >"$work/stub/log"
expect 1 "an incomplete rules page cannot prove that no checks are required" ouro "$clone" s merge 5
check "incomplete rules leave a manual merge command" outputs "to merge without waiting: gh pr merge"
check "incomplete rules cannot merge automatically" lacks "pr merge --squash"
rm -f "$work/stub/truncated-after-first"; waiting_pr
: >"$work/stub/branch-looks"
echo '[]' >"$work/stub/rules"
: >"$work/stub/rules-refused-after-first"; : >"$work/stub/log"
expect 1 "a refused final rules query cannot prove no checks are required" ouro "$clone" s merge 5
check "a refused final rules query leaves a manual merge command" outputs "to merge without waiting: gh pr merge"
check "a refused final rules query does not merge" lacks "pr merge --squash"
rm -f "$work/stub/rules-refused-after-first" "$work/stub/rules"; waiting_pr
: >"$work/stub/branch-looks"
: >"$work/stub/rules-malformed-after-first"; : >"$work/stub/log"
expect 1 "a required-check rule without its contexts cannot prove none are required" ouro "$clone" s merge 5
check "missing required contexts leave a manual merge command" outputs "to merge without waiting: gh pr merge"
check "missing required contexts cannot merge automatically" lacks "pr merge --squash"
rm -f "$work/stub/rules-malformed-after-first" "$work/stub/rules"; waiting_pr
: >"$work/stub/branch-looks"
: >"$work/stub/late-check-after-rules"; : >"$work/stub/log"
expect 1 "a check appearing during the final branch-rule check stops the merge" ouro "$clone" s merge 5
check "late checks at the final recheck leave a manual merge command" outputs "to merge without waiting: gh pr merge"
check "late checks at the final recheck are not merged" lacks "pr merge --squash"
rm -f "$work/stub/late-check-after-rules"; waiting_pr
: >"$work/stub/branch-looks"
: >"$work/stub/retarget-after-rules"; : >"$work/stub/log"
expect 1 "retargeting to a branch at the same commit stops the merge" ouro "$clone" s merge 5
check "retargeting leaves a manual merge command" outputs "to merge without waiting: gh pr merge"
check "retargeting does not merge under the old branch rules" lacks "pr merge --squash"
rm -f "$work/stub/retarget-after-rules"; waiting_pr
jq '.headRefOid = "head2"' "$work/stub/pr" >"$work/stub/pr-after-checks"
expect 1 "a new head after watching cannot use the old observation" ouro "$clone" s merge 5
rm -f "$work/stub/pr-after-checks"; waiting_pr
: >"$work/stub/moved-base"; : >"$work/stub/log"
expect 0 "an unchanged workflow is rechecked after the base moves during inspection" ouro "$clone" s merge 5
check "the new base is inspected" logged "contents/.github/workflows?ref=base2"
rm -f "$work/stub/moved-base"; waiting_pr
jq '.baseRefOid = "base2"' "$work/stub/pr" >"$work/stub/pr-after-checks"
expect 0 "a base move while waiting permits an unchanged workflow" ouro "$clone" s merge 5
check "it compares the watched base" logged "contents/.github/workflows?ref=base1"
echo '[{"type":"file","path":".github/workflows/ci.yml","sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]' >"$work/stub/workflows-base2"
waiting_pr; : >"$work/stub/log"
expect 1 "a changed workflow on the new base prevents a checkless merge" ouro "$clone" s merge 5
check "the workflow change is explained" outputs "base workflows changed"
check "changed base workflows never merge" lacks "pr merge --squash"
echo '[{"type":"file","path":".github/workflows/ci.yml"}]' >"$work/stub/workflows-base2"
waiting_pr
expect 1 "a base workflow without an identity cannot prove it unchanged" ouro "$clone" s merge 5
rm -f "$work/stub/workflows-base2" "$work/stub/pr-after-checks"; waiting_pr
printf 'on:\n  pull_request:\n    paths:\n      - "**/*.md"\n' >"$work/stub/workflow"
: >"$work/stub/log"
expect 1 "a workflow that could run leaves the merge to the person" ouro "$clone" s merge 5
check "it explains the uncertainty" outputs "could not tell whether checks are still to come"
check "it names the workflow and pull request trigger" outputs "workflow .github/workflows/ci.yml, trigger pull_request:"
check "it names the command without waiting" outputs "to merge without waiting: gh pr merge"
check "it does not merge" lacks "pr merge --squash"
printf 'on:\n  pull_request:\n    paths-ignore:\n      - "**"\n      - "!README.md"\n' >"$work/stub/workflow"
expect 1 "unsupported exclusions cannot prove that no workflow runs" ouro "$clone" s merge 5
printf 'on:\n  pull_request:\n    paths-ignore:\n      - "**/*.md"\n' >"$work/stub/workflow"
expect 0 "paths-ignore can exclude every changed file" ouro "$clone" s merge 5
printf 'on:\n  pull_request:\n    paths-ignore:\n      - "docs/**"\n' >"$work/stub/workflow"
jq -n '[range(0;3000) | {filename:("docs/file" + tostring + ".md"), status:"modified"}] | [.]' >"$work/stub/files"
echo 3000 >"$work/stub/changed-files"
expect 0 "the documented 3000-file filter limit is accepted when all paths exclude" ouro "$clone" s merge 5
jq -n '[range(0;3001) | {filename:("docs/file" + tostring + ".md"), status:"modified"}] | [.]' >"$work/stub/files"
echo 3001 >"$work/stub/changed-files"
expect 1 "more than 3000 changed files cannot prove a path filter excludes the workflow" ouro "$clone" s merge 5
jq -n '[[{"filename":"README.md","status":"modified"}]]' >"$work/stub/files"
echo 1 >"$work/stub/changed-files"
echo 1001 >"$work/stub/commit-count"
expect 1 "a PR with more than 1000 commits conservatively declines the path-filter shortcut" ouro "$clone" s merge 5
rm -f "$work/stub/files" "$work/stub/changed-files" "$work/stub/commit-count"
printf 'on:\n  push:\n  pull_request:\n    paths:\n      - "src/**"\n' >"$work/stub/workflow"
expect 1 "a push workflow could still report a check" ouro "$clone" s merge 5
check "an unfiltered push names the workflow and trigger" outputs "workflow .github/workflows/ci.yml, trigger push:"
printf 'on:\n  push:\n    branches: [main]\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 0 "a push limited to another branch does not hold a checkless merge" ouro "$clone" s merge 5
printf 'on:\n  push:\n    branches: main\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 0 "one branch written without a list is still a branch limit" ouro "$clone" s merge 5
printf 'on:\n  push:\n    branches: [main]\n    paths: &paths ["src/**"]\n  pull_request:\n    paths: *paths\n' >"$work/stub/workflow"
expect 0 "a filter written once and named again is read like one written twice" ouro "$clone" s merge 5
echo '[{"type":"file","path":".github/workflows/ci.yml","sha":"cccccccccccccccccccccccccccccccccccccccc"}]' >"$work/stub/workflows-head"
printf 'on: push\n' >"$work/stub/workflow-head"; : >"$work/stub/log"
expect 1 "an older copy on the head branch without the branch limit still holds the merge" ouro "$clone" s merge 5
check "it names the head branch's copy" outputs "workflow .github/workflows/ci.yml on the pull request branch, trigger push:"
check "the older copy never merges" lacks "pr merge --squash"
printf 'on:\n  push:\n    branches: [main]\n  pull_request:\n' >"$work/stub/workflow-head"
expect 0 "only the pushes in the head branch's copy count" ouro "$clone" s merge 5
rm -f "$work/stub/workflows-head" "$work/stub/workflow-head"
printf 'on:\n  push:\n    branches: ["fea*"]\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 1 "a push pattern matching the head branch can still report a check" ouro "$clone" s merge 5
check "a matching push names the workflow and trigger" outputs "workflow .github/workflows/ci.yml, trigger push:"
printf 'on:\n  push:\n    branches-ignore: ["feat*"]\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 0 "a push ignoring the head branch does not hold a checkless merge" ouro "$clone" s merge 5
printf 'on:\n  push:\n    branches: [main, "!feature"]\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 1 "unsupported branch patterns remain uncertain" ouro "$clone" s merge 5
check "an unsupported branch pattern names the trigger" outputs "workflow .github/workflows/ci.yml, trigger push:"
printf 'on:\n  push:\n    branches: [main]\n    tags: ["**"]\n  pull_request:\n    paths: ["src/**"]\n' >"$work/stub/workflow"
expect 1 "a tag push could still report a check on the head commit" ouro "$clone" s merge 5
printf 'on:\n  workflow_run:\n    workflows: ["CI"]\n    types: [completed]\n' >"$work/stub/workflow"
expect 0 "a workflow that only follows another one puts no check on a pull request" ouro "$clone" s merge 5
printf 'on:\n  workflow_run:\n    workflows: ["CI"]\n  pull_request:\n' >"$work/stub/workflow"
expect 1 "following another workflow does not excuse its other triggers" ouro "$clone" s merge 5
printf 'on: create\n' >"$work/stub/workflow"
expect 1 "other automatic triggers remain uncertain" ouro "$clone" s merge 5
check "an unknown automatic trigger is named" outputs "workflow .github/workflows/ci.yml, trigger create:"
printf 'on:\n  pull_request:\n    paths:\n      - "src/**"\n' >"$work/stub/workflow"
echo '[[{"filename":"README.md","status":"renamed","previous_filename":"src/old"}]]' >"$work/stub/files"
expect 1 "a rename considers its old path as well" ouro "$clone" s merge 5
echo '[[{"filename":".github/workflows/ci.yml","status":"modified"}]]' >"$work/stub/files"
expect 1 "a changed workflow is not judged from the base alone" ouro "$clone" s merge 5
rm -f "$work/stub/files"
refuse "contents/.github/workflows/ci.yml"; : >"$work/stub/log"
expect 1 "an unreadable workflow file cannot permit a checkless merge" ouro "$clone" s merge 5
check "it explains the unreadable workflow" outputs "trigger unknown: could not read workflow."
check "an unreadable workflow never merges" lacks "pr merge --squash"
refuse "contents/.github/workflows"
expect 1 "a refused workflow read cannot prove that none runs" ouro "$clone" s merge 5
rm -f "$work/stub/refuse"
rm -f "$work/stub/workflows" "$work/stub/workflow"
rm -f "$work/stub/no-checks"; stub ""
: >"$work/stub/checks-fail"; : >"$work/stub/log"
expect 1 "a failed check stops it" ouro "$clone" s merge 5
check "it says which" outputs "failed: ci"
check "and it merges nothing" lacks "pr merge"
rm -f "$work/stub/checks-fail"

# A refused read isn't "nothing required" (#831). The branch requires a check in all of these.
needs='[{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]'
echo "$needs" >"$work/stub/rules"
for refused in "rules/branches" "refUpdateRule"; do
  stub ""; waiting_pr; refuse "$refused"
  expect 0 "with $refused refused, the other way of asking is enough" ouro "$clone" s merge 5
  check "so auto-merge is on" logged "pr merge --auto --squash"
done
for refused in "refUpdateRule|rules/branches" "refUpdateRule|/branches/main --jq .protection" "refUpdateRule|^api repos/ourostack/example --jq \\["; do
  stub ""; waiting_pr; refuse "$refused"
  expect 1 "with $refused refused, it can't tell" ouro "$clone" s merge 5
  check "says so, and why" outputs "couldn't read which checks main requires in ourostack/example: API rate limit already exceeded"
  check "says what to run next" outputs "nothing will merge it until you run: gh ouro-pr merge https://github.com/ourostack/example/pull/5"
  check "never says none is required" silent "no check is required"
  check "and merges nothing" lacks "pr merge"
done
rm -f "$work/stub/rules"
stub ""; waiting_pr; refuse "^pr checks|^api -i repos/ourostack/example/"
expect 0 "with REST and gh's own watch refused, it still sees the checks pass" ouro "$clone" s merge 5
check "and merges" logged "pr merge --squash"
rm -f "$work/stub/refuse"; stub ""; waiting_pr; : >"$work/stub/checks-fail"
echo '[{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]' >"$work/stub/rules"
: >"$work/stub/log"
expect 0 "where a check is required, GitHub does the waiting" ouro "$clone" s merge 5
same "auto-merge is turned off, then on: GitHub keeps the first message it's given" "--disable-auto --auto" "$(grep -oE '^pr merge --(disable-auto|auto)' "$work/stub/log" | cut -d' ' -f3 | tr '\n' ' ' | sed 's/ $//')"
echo 1 >"$work/stub/merge-fails"; : >"$work/stub/log"
expect 0 "a refusal once is asked again" ouro "$clone" s merge 5
echo 2 >"$work/stub/merge-fails"
expect 1 "a refusal twice is an error" ouro "$clone" s merge 5
check "that says auto-merge is off now, and what to run" outputs "auto-merge is off now. Run: gh ouro-pr merge https://github.com/ourostack/example/pull/5"
rm -f "$work/stub/merge-fails"
check "with auto-merge" logged "pr merge --auto --squash"

# ourostack/poopalz#569, 31 December: our agents had used up the hour's GraphQL, which auto-merge takes, so it was left off. Its
# checks passed 13 minutes after it opened, and it sat for another hour while its agent guessed when to try again.
out_of_calls="GraphQL: API rate limit already exceeded for user ID 1."
spent() { stub ""; waiting_pr "$@"; echo "$out_of_calls" >"$work/stub/merge-error"; echo 99 >"$work/stub/merge-fails"; }
rest_pull() { jq -n --arg state "$1" '{merged: false, state: "open", mergeable_state: $state, head: {sha: "head1", ref: "feature", repo: {full_name: "ourostack/example"}}, base: {ref: "main", sha: "base1", repo: {full_name: "ourostack/example"}}, stack: null, number: 5, title: "A change", body: "What it does", html_url: "https://github.com/ourostack/example/pull/5"} + ($ARGS.positional[0] // "{}" | fromjson)' --args "${@:2}" >"$work/stub/rest-pull"; }
asked() { [ "$(grep -c '^pr merge --auto' "$work/stub/log")" = "$1" ]; }
spent; rest_pull blocked; echo 4 >"$work/stub/merge-fails"
expect 0 "with no calls left, auto-merge goes on once there are some again" ouro "$clone" s merge 5
check "it asked until it was taken" asked 5
check "it says that it waits, once" test "$(grep -c "tries again every" "$work/out")" = 1
check "and what came of it" outputs "auto-merge on: it merges itself when its checks pass."
check "while a required check is missing, it merges nothing itself" lacks "/pulls/5/merge "
for state in clean unstable; do
  spent; rest_pull "$state"
  expect 0 "one GitHub calls $state is merged over REST meanwhile" ouro "$clone" s merge 5
  check "with its message, on the commit that passed" logged "api --method PUT repos/ourostack/example/pulls/5/merge -f sha=head1 -f merge_method=squash -f commit_title=A change (#5) -f commit_message=What it does"
  check "and it says so" outputs "merged: https://github.com/ourostack/example/pull/5"
done
for state in blocked behind dirty draft unknown null; do
  spent; rest_pull "$state"
  expect 1 "one GitHub calls $state isn't merged over REST" ouro "$clone" s merge 5
  check "it asks nothing of the kind" lacks "/pulls/5/merge "
done
check "it says auto-merge is off, and what to run" outputs "auto-merge is off now. Run: gh ouro-pr merge https://github.com/ourostack/example/pull/5"
spent; rest_pull clean '{"base": {"ref": "release"}}'
expect 1 "nor is one that goes to another branch by now" ouro "$clone" s merge 5
check "it asks nothing of the kind" lacks "/pulls/5/merge "
spent "OWNER|Waiting on a look, because it is new"; cp "$work/stub/pr" "$work/stub/pr-while-waiting"; waiting_pr; rest_pull clean
expect 1 "nor is one put on hold a moment ago" ouro "$clone" s merge 5
check "it asks nothing of the kind" lacks "/pulls/5/merge "
check "auto-merge from before is turned off" logged "pr merge --disable-auto"
spent; rest_pull clean '{"stack": {"number": 3}}'
expect 1 "nor is one in a stack, which would take those below it along" ouro "$clone" s merge 5
check "it asks nothing of the kind" lacks "/pulls/5/merge "
spent; rest_pull clean; : >"$work/stub/rest-merge-fails"; echo 3 >"$work/stub/merge-fails"
expect 0 "a refused merge over REST is no end either" ouro "$clone" s merge 5
rm -f "$work/stub/rest-merge-fails"
spent; rest_pull clean '{"merged": true, "state": "closed"}'
expect 0 "one that merged meanwhile is done" ouro "$clone" s merge 5
check "and isn't merged again" lacks "/pulls/5/merge "
spent; rest_pull clean '{"state": "closed"}'
expect 1 "one that was closed meanwhile ends it" ouro "$clone" s merge 5
check "after one try" asked 2
check "and says why" outputs "it was closed"
echo '{"data":{"repository":{"autoMergeAllowed":true,"squashMergeAllowed":true,"mergeQueue":{"id":"q"}}}}' >"$work/stub/queue"
spent; rest_pull clean; echo 4 >"$work/stub/merge-fails"
expect 0 "where there's a merge queue, it only waits" ouro "$clone" s merge 5
check "and goes past no queue" lacks "/pulls/5/merge "
rm -f "$work/stub/queue"
spent; rest_pull blocked; jq '.comments += [{author: {login: "alice"}, authorAssociation: "OWNER", url: "https://github.com/ourostack/example/pull/5#issuecomment-77", body: "Waiting on a look, because it is new"}]' "$work/stub/pr" >"$work/stub/pr-while-waiting"
expect 1 "a wait put on it meanwhile stops it" ouro "$clone" s merge 5
check "it says what it waits on" outputs "Waiting on a look, because it is new"
check "and auto-merge isn't asked for again" asked 2
spent; rest_pull blocked; jq '.comments = "unreadable"' "$work/stub/pr" >"$work/stub/pr-while-waiting"; : >"$work/stub/rest-comments"
expect 1 "while its comments can't be read, a wait could be among them" ouro "$clone" s merge 5
check "so nothing is asked" asked 2
rm -f "$work/stub/rest-comments"
# With every GraphQL call refused, not only the one that turns auto-merge on, each read before it is asked of REST.
nothing_answers() { stub ""; rm -f "$work/stub/pr"; rest_pull "$@"; refuse "^pr |^api graphql"; }
nothing_answers clean
expect 0 "with all of GraphQL refused, one that has passed is merged over REST" ouro "$clone" s merge https://github.com/ourostack/example/pull/5
check "with the title and description REST gave" logged "/pulls/5/merge -f sha=head1 -f merge_method=squash -f commit_title=A change (#5) -f commit_message=What it does"
nothing_answers blocked
expect 1 "and one that hasn't isn't" ouro "$clone" s merge https://github.com/ourostack/example/pull/5
check "though it asked again until its tries were up" asked 6
check "it merges nothing" lacks "/pulls/5/merge "
nothing_answers clean; echo '[{"body": "Waiting on a look, because it is new", "html_url": "https://github.com/ourostack/example/pull/5#issuecomment-77", "author_association": "OWNER", "user": {"login": "alice"}}]' >"$work/stub/rest-comments"
expect 1 "a wait is seen over REST too" ouro "$clone" s merge https://github.com/ourostack/example/pull/5
check "it says what it waits on" outputs "Waiting on a look, because it is new"
check "and merges nothing" lacks "/pulls/5/merge "
rm -f "$work/stub/rest-comments"; stub ""
spent; rest_pull blocked; echo "GraphQL: Resource not accessible" >"$work/stub/merge-error"
expect 1 "any other refusal ends it" ouro "$clone" s merge 5
check "at once" asked 2
rm -f "$work/stub/merge-error" "$work/stub/merge-fails" "$work/stub/rest-pull"; stub ""; waiting_pr; : >"$work/stub/checks-fail"
rm -f "$work/stub/checks-fail" "$work/stub/rules"
rm -f "$work/stub/pr"

# The one-writer-per-issue tests from #330: the other PR is named, the body is relaxed for that issue, and nothing is refused.
one_writer_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; exit 1; }
  tmp="$work/one-writer"
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in *refUpdateRule*) echo "false false --squash 0"; exit ;; esac
case "$1 $2" in
  "repo view") echo "o/r main" ;;
  "pr view") echo "no pull requests found for branch \"$3\"" >&2; exit 1 ;;
  "pr list") echo "${FAKE_OPEN_PRS:-[]}" ;;
  *) exit 0 ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  git init -q --bare "$tmp/origin.git"
  git init -q -b main "$tmp/work"
  cd "$tmp/work"
  git config user.email t@example.com; git config user.name t
  git remote add origin "$tmp/origin.git"
  git commit -q --allow-empty -m base && git push -q origin main
  git checkout -q -b fix
  git commit -q --allow-empty -m "Fix the thing" -m "Fixes #7"
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1

  dup='[{"number":3,"url":"https://github.com/o/r/pull/3","headRefName":"other","body":"Closes #7."}]'
  printf 'Fixes #7 and fixes #8.\n\nCaught by: the one-writer test\n' >"$tmp/body"
  FAKE_OPEN_PRS=$dup bash "$script" --dry-run --body-file "$tmp/body" >"$tmp/out" 2>&1 || fail "a second PR for #7 was blocked: $(cat "$tmp/out")"
  grep -q "pull/3 is already open and closes #7" "$tmp/out" || fail "the other PR is not named: $(cat "$tmp/out")"
  grep -q "Relates to #7 and fixes #8" "$tmp/out" || fail "the body was not relaxed for #7 only: $(cat "$tmp/out")"

  # Either may name the issue another way.
  for theirs in 'Closes o/r#7' 'Fixes: #7' 'Resolves https://github.com/o/r/issues/7'; do
    for ours in '#7' 'O/R#7' 'https://github.com/o/r/issues/7'; do
      printf 'Fixes %s and fixes #8.\n\nCaught by: the one-writer test\n' "$ours" >"$tmp/body2"
      FAKE_OPEN_PRS='[{"url":"https://github.com/o/r/pull/3","headRefName":"other","body":"'"$theirs"'"}]' \
        bash "$script" --dry-run --body-file "$tmp/body2" >"$tmp/out" 2>&1 || fail "dry run failed: $(cat "$tmp/out")"
      grep -qF "Relates to $ours and fixes #8" "$tmp/out" || fail "\"$theirs\" and \"Fixes $ours\" would both close #7: $(cat "$tmp/out")"
    done
  done
  FAKE_OPEN_PRS='[{"url":"https://github.com/o/r/pull/3","headRefName":"other","body":"Closes x/y#7"}]' \
    bash "$script" --dry-run --body-file "$tmp/body" >"$tmp/out" 2>&1 || fail "dry run failed"
  grep -q "Fixes #7 and fixes #8" "$tmp/out" || fail "another repository's #7 was taken for this one's"

  FAKE_OPEN_PRS='[{"number":3,"url":"https://github.com/o/r/pull/3","headRefName":"other","body":"Closes #70"}]' \
    bash "$script" --dry-run --body-file "$tmp/body" >"$tmp/out" 2>&1 || fail "dry run failed"
  grep -q "Fixes #7 and fixes #8" "$tmp/out" || fail "#70 was taken for #7"

  FAKE_OPEN_PRS='[{"number":3,"url":"https://github.com/o/r/pull/3","headRefName":"fix","body":"Closes #7"}]' \
    bash "$script" --dry-run --body-file "$tmp/body" >"$tmp/out" 2>&1 || fail "dry run failed"
  grep -q "Fixes #7 and fixes #8" "$tmp/out" || fail "the branch's own PR counted as a duplicate"
  echo "ok   one writer per issue (#330): the other PR is named, the body relaxed for that issue, nothing refused"

  printf 'Clears GHSA-2m3w-6mh6-8j3w and GHSA-wp8c-jm64-5g84.\n\nCaught by: npm audit\n' >"$tmp/body"
  adv() { FAKE_OPEN_PRS='[{"url":"https://github.com/o/r/pull/3","headRefName":"'"$1"'","title":"Patch","body":"'"$2"'"}]' bash "$script" --dry-run --body-file "$tmp/body" "${@:3}" >"$tmp/out" 2>&1; }
  if adv other "Patches ghsa-WP8C-jm64-5g84"; then fail "a second PR for the same advisory was not refused"; fi
  grep -q "pull/3 is already open and names the same advisory" "$tmp/out" || fail "the advisory's PR is not named: $(cat "$tmp/out")"
  if grep -q "git push\|gh pr create" "$tmp/out"; then fail "the refused PR got as far as a push: $(cat "$tmp/out")"; fi
  adv other "Patches GHSA-aaaa-bbbb-cccc" || fail "another advisory's PR refused this one: $(cat "$tmp/out")"
  adv fix "Patches GHSA-wp8c-jm64-5g84" || fail "the branch's own PR refused it: $(cat "$tmp/out")"
  adv other "Patches GHSA-wp8c-jm64-5g84" --as s --take-over "different work" || fail "--take-over did not pass: $(cat "$tmp/out")"
  echo "ok   one writer per advisory: a second PR naming the same one is refused before a push, --take-over passes"
)
one_writer_tests || fails=1

# #964: two pairs from ourostack/ouroboros on 28 December 2026, each two fixes for one fault. The second is told of the first.
same_files_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; sed 's/^/     /' "$tmp/out" >&2; exit 1; }
  tmp="$work/same-files"; voice=engine/senses/sense-voice/tests; child=engine/crates/ouro-daemon/tests/child_registry.rs
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *refUpdateRule*) echo "true true --squash 1" ;;
  "repo view "*) echo "o/r main" ;;
  "ouro-pr same-files "*) shift; exec bash "$FAKE_SCRIPT" "$@" ;;
  "api --paginate --slurp repos/o/r/pulls/4565/files?per_page=100 "*) cat "${FAKE_FILES:-/dev/null}" ;;
  "pr view "*"--json title,body"*) echo 'titled "x", and its description starts "y"' ;;
  "pr view "*"--json "*files*) cat "$FAKE_MINE" ;;
  "pr view "*) echo "no pull requests found for branch \"$3\"" >&2; exit 1 ;;
  "pr create "*) echo "https://github.com/o/r/pull/$FAKE_NEW" ;;
  "pr list "*changedFiles*) [ -z "${FAKE_NO_READ:-}" ] || exit 1; [ -z "${FAKE_SLOW:-}" ] || exec sleep 60; cat "$FAKE_OPEN" ;;
  "pr list "*) echo "[]" ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  git init -q --bare "$tmp/origin.git"; git init -q -b main "$tmp/work"; cd "$tmp/work"
  git config user.email t@example.com; git config user.name t
  git remote add origin "$tmp/origin.git"
  git commit -q --allow-empty -m base && git push -q origin main
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1 FAKE_OPEN="$tmp/open" FAKE_MINE="$tmp/mine" FAKE_SCRIPT="$script"
  branch() { # branch <name> <file...>: a branch from main that changes them
    git checkout -q -b "$1" main; shift
    for f in "$@"; do mkdir -p "$(dirname "$f")"; echo "$f" >"$f"; done
    git add -A; git commit -q -m "Change some tests"
  }
  entry() { # entry <number> <title> <file...>: an open pull request as GitHub lists it
    local n=$1 title=$2; shift 2
    printf '%s\n' "$@" | jq -Rn --argjson n "$n" --arg title "$title" '[inputs | {path: .}] as $files
      | {number: $n, title: $title, url: "https://github.com/o/r/pull/\($n)", files: $files, changedFiles: ($files | length), headRefOid: "none", headRefName: "b\($n)", isCrossRepository: false}'
  }
  publish() { FAKE_NEW=$1 bash "$script" --title "$2" --body-file "$tmp/body" "${@:3}" >"$tmp/out" 2>&1 || fail "it didn't publish"; }
  silent() { if grep -q "mostly the same files" "$tmp/out"; then fail "$1"; fi; }
  {
    entry 4551 "Hold the ports the voice probe's tests rely on" "$voice/media_actuator.rs" "$voice/media_plane.rs" "$voice/support/mod.rs"
    entry 4565 "Keep the voice tests' ports from being taken by other tests" "$voice/media_actuator.rs" "$voice/media_plane.rs" "$voice/support/mod.rs"
    entry 4595 "Time sub-agent waits against their own timeout, not the runner" "$child"
    entry 4606 "Stop a slow test machine from failing the unknown sub-agent wait" "$child"
    entry 4500 "One of the three" "$voice/media_plane.rs"
    entry 4501 "Those three and three more" "$voice/media_actuator.rs" "$voice/media_plane.rs" "$voice/support/mod.rs" a b c
  } | jq -s . >"$tmp/open"

  cat >"$tmp/body" <<'BODY'
Part of #4385, which stays open for the connect tests (#4428).

Four voice tests picked a free port, let it go, and counted on it a moment later. One of them [turned #4537 red](https://github.com/o/r/actions/runs/52314898651/job/161799833586).

Read by: a fresh agent.
Caught by: the voice tests, on #4537's Linux check.
BODY
  branch voice "$voice/media_actuator.rs" "$voice/media_plane.rs" "$voice/support/mod.rs"
  jq -n --arg body "$(cat "$tmp/body")" --arg oid "$(git rev-parse HEAD)" \
    --arg a "$voice/media_actuator.rs" --arg b "$voice/media_plane.rs" --arg c "$voice/support/mod.rs" \
    '{url:"https://github.com/o/r/pull/4565",title:"Keep the voice tests ports",body:$body,baseRefName:"main",
      files:[$a,$b,$c] | map({path:.}),changedFiles:3,commits:[{oid:$oid,messageHeadline:"Change some tests",messageBody:""}]}' >"$tmp/mine"
  publish 4565 "Keep the voice tests' ports from being taken by other tests"
  tail -n 4 "$tmp/out" >"$tmp/end"
  diff - "$tmp/end" >&2 <<'END' || fail "the voice pair's end is different"
ouro-pr: this open pull request already changes mostly the same files:
  #4551 Hold the ports the voice probe's tests rely on (3 of your 3 files) https://github.com/o/r/pull/4551
ouro-pr: If it fixes the same fault, comment there with what yours adds and close yours: gh pr close https://github.com/o/r/pull/4565. If yours does something else, leave both open.
https://github.com/o/r/pull/4565
END
  FAKE_NO_READ=1 publish 4565 "Keep the voice tests' ports"
  silent "a failed read named one"
  grep -q "auto-merge on" "$tmp/out" || fail "a failed read stopped auto-merge"
  retry=$(sed -n 's/^ouro-pr: .* \(gh ouro-pr same-files https:\/\/github.com\/o\/r\/pull\/4565\).*$/\1/p' "$tmp/out")
  [ -n "$retry" ] || fail "a failed read didn't say how to compare"
  $retry >"$tmp/retry" 2>&1 || fail "the retry failed"
  grep -qF '#4551 ' "$tmp/retry" || fail "the retry didn't compare the published pull request"
  jq '.body = "Replaces #4551."' "$tmp/mine" >"$tmp/named"
  FAKE_MINE="$tmp/named" $retry >"$tmp/retry" 2>&1 || fail "a retry with a named pull request failed"
  [ ! -s "$tmp/retry" ] || fail "a retry named the pull request it replaces"
  jq '.changedFiles = 101' "$tmp/mine" >"$tmp/incomplete"
  if FAKE_MINE="$tmp/incomplete" $retry >"$tmp/retry" 2>&1; then fail "a retry accepted an incomplete file list"; fi
  grep -qF "couldn't compare" "$tmp/retry" || fail "an incomplete file list wasn't reported"
  jq -n --arg a "$voice/media_actuator.rs" --arg b "$voice/media_plane.rs" --arg c "$voice/support/mod.rs" \
    '[$a,$b,$c] + [range(0;98) | "extra\(.)"]' >"$tmp/files"
  FAKE_MINE="$tmp/incomplete" FAKE_FILES="$tmp/files" $retry >"$tmp/retry" 2>&1 || fail "a retry couldn't read all pages of files"
  [ ! -s "$tmp/retry" ] || fail "a large pull request was compared with only its first files"
  FAKE_SLOW=1 OURO_PR_FILES_WAIT=1 publish 4565 "Keep the voice tests' ports"
  silent "a read that hangs named one"
  retry=$(sed -n 's/^ouro-pr: .* \(gh ouro-pr same-files https:\/\/github.com\/o\/r\/pull\/4565\).*$/\1/p' "$tmp/out")
  [ -n "$retry" ] || fail "a hanging read didn't say how to compare"
  $retry >"$tmp/retry" 2>&1 || fail "the retry after a hanging read failed"
  grep -qF '#4551 ' "$tmp/retry" || fail "the retry after a hanging read didn't name the earlier pull request"
  tail -n 1 "$tmp/out" | grep -q "pull/4565$" || fail "a read that hangs kept the link back"
  echo 'not json' >"$tmp/bad-open"
  FAKE_OPEN="$tmp/bad-open" publish 4565 "Keep the voice tests' ports"
  grep -qF 'gh ouro-pr same-files https://github.com/o/r/pull/4565' "$tmp/out" || fail "invalid JSON wasn't reported"
  : >"$tmp/bad-open"
  FAKE_OPEN="$tmp/bad-open" publish 4565 "Keep the voice tests' ports"
  grep -qF 'gh ouro-pr same-files https://github.com/o/r/pull/4565' "$tmp/out" || fail "an empty read wasn't reported"
  echo '[]' >"$tmp/empty"
  FAKE_OPEN="$tmp/empty" publish 4565 "Keep the voice tests' ports"
  silent "an empty comparison named one"
  if grep -qF 'gh ouro-pr same-files' "$tmp/out"; then fail "a successful empty comparison was reported as a failure"; fi
  publish 4565 "Keep the voice tests' ports" --probe
  silent "a probe was told"

  branch child "$child"
  printf 'It failed on a slow Windows runner and blocked #4580.\n\nCaught by: this test.\nRead by: a fresh agent.\n' >"$tmp/body"
  publish 4606 "Stop a slow test machine from failing the unknown sub-agent wait"
  grep -qF "  #4595 Time sub-agent waits against their own timeout, not the runner (1 of your 1 file) " "$tmp/out" || fail "the sub-agent pair's first isn't named"
  for says in "Replaces #4595." "Replaces https://github.com/o/r/pull/4595."; do
    printf '%s\n\nCaught by: this test.\nRead by: a fresh agent.\n' "$says" >"$tmp/body"
    publish 4606 "Stop a slow test machine"
    silent "it names one that this one replaces ($says)"
  done
  printf 'Like other/repo#4595 and #45950.\n\nCaught by: this test.\nRead by: a fresh agent.\n' >"$tmp/body"
  publish 4606 "Stop a slow test machine"
  grep -qF "  #4595 " "$tmp/out" || fail "another repository's number, or a longer one, hid it"
  jq --arg oid "$(git rev-parse HEAD)" 'map(if .number == 4595 then .headRefOid = $oid else . end)' "$tmp/open" >"$tmp/stacked"
  git commit -q --allow-empty -m "Build on it"
  FAKE_OPEN="$tmp/stacked" publish 4606 "Stop a slow test machine"
  silent "it names one that this one builds on"
  jq 'map(.headRefName = "main" | .isCrossRepository = true)' "$tmp/open" >"$tmp/forks"
  FAKE_OPEN="$tmp/forks" publish 4606 "Stop a slow test machine"
  grep -qF "  #4595 " "$tmp/out" || fail "one from a fork's main was taken for the base"
  for n in 1 2 3 4; do entry "$n" "Number $n" "$child"; done | jq -s . >"$tmp/four"
  FAKE_OPEN="$tmp/four" publish 4606 "Stop a slow test machine"
  same "at most three are named" "#1 #2 #3 " "$(grep -o '^  #[0-9]*' "$tmp/out" | tr -d ' ' | tr '\n' ' ')"
  [ "$fails" = 0 ] || exit 1
  echo "ok   same files (#964): the earlier of each pair is named last, and one this replaces or builds on is not"
)
same_files_tests || fails=1

# .github#1156, 29 December: 50 of 60 pull requests ouroboros's queue dropped conflicted with one already ahead of them as they
# joined, and their writers had gone by the time it merged.
queue_clash_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; sed 's/^/     /' "$tmp/out" >&2; exit 1; }
  tmp="$work/queue-clash"
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *entries*) echo asked >>"$FAKE_ASKED"; [ -z "${FAKE_NO_READ:-}" ] || exit 1; [ -z "${FAKE_SLOW:-}" ] || { sleep 60 & echo $! >"$FAKE_ASKED.pid"; wait; }; cat "$FAKE_QUEUE" ;;
  *refUpdateRule*) echo "true true --squash 1" ;;
  "repo view "*) echo "o/r main" ;;
  "pr view "*"--json comments"*) [ -n "${FAKE_OPEN:-}" ] || exit 1 ;;
  "pr view "*"--json title,body"*) echo 'titled "x", and its description starts "y"' ;;
  "pr view "*"--json url,state,baseRefName"*) [ -n "${FAKE_OPEN:-}" ] || { echo "no pull requests found for branch \"$3\"" >&2; exit 1; }; echo "https://github.com/o/r/pull/50 main" ;;
  "pr view "*) echo "no pull requests found for branch \"$3\"" >&2; exit 1 ;;
  "pr create "*) echo "https://github.com/o/r/pull/50" ;;
  "pr list "*) echo "[]" ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  git init -q --bare "$tmp/origin.git"; git init -q -b main "$tmp/work"; cd "$tmp/work"
  git config user.email t@example.com; git config user.name t
  git remote add origin "$tmp/origin.git"
  printf '%s\n' 1 2 3 4 5 6 7 8 9 >far; cp far near; cp far wide
  git add -A; git commit -q -m base; git push -q origin main
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1 FAKE_QUEUE="$tmp/queue" FAKE_ASKED="$tmp/asked"
  printf 'A line.\n\nRead by: a fresh agent.\nCaught by: this test.\n' >"$tmp/body"
  ahead() { # ahead <number> <line> <file...>: a pull request that changes that line, as the queue lists it
    local n=$1 line=$2; shift 2
    git checkout -q -b "b$n" main
    for f in "$@"; do sed "${line}s/.*/from $n/" "$f" >"$tmp/new"; cat "$tmp/new" >"$f"; done
    git commit -qam "Change $n"; git push -q origin "HEAD:refs/pull/$n/head"
    entry "$n" "$(git rev-parse HEAD)" "$@"
    git checkout -q main; git branch -qD "b$n"
  }
  entry() { # entry <number> <head> <file...>
    local n=$1 oid=$2; shift 2
    printf '%s\n' "$@" | jq -Rn --argjson n "$n" --arg oid "$oid" '[inputs | {path: ., changeType: "MODIFIED"}] as $files
      | {position: $n, state: "QUEUED", pullRequest: {number: $n, title: "Number \($n)", url: "https://github.com/o/r/pull/\($n)", headRefOid: $oid, changedFiles: ($files | length), files: {nodes: $files}}}' >>"$tmp/entries"
  }
  page() { jq --arg method "${1:-MERGE}" '{data: {repository: {mergeQueue: {configuration: {mergeMethod: $method}, entries: {nodes: .}}}}}'; }
  publish() { : >"$tmp/asked"; bash "$script" --title "Add a line" --body-file "$tmp/body" "$@" >"$tmp/out" 2>&1 || fail "it didn't publish"; }
  silent() { if grep -q "already in the merge queue" "$tmp/out"; then fail "$1"; fi; }
  gone() { for _ in 1 2 3 4 5; do kill -0 "$(cat "$tmp/asked.pid")" 2>/dev/null || return 0; sleep 1; done; fail "$1"; }
  named() { grep -o '^  #[0-9]*' "$tmp/out" | tr -d ' ' | tr '\n' ' '; }

  ahead 11 9 near          # the same file, too far away to conflict
  ahead 12 1 wide          # a conflict only in a file this one doesn't change, so not one with this
  ahead 14 1 far near
  ahead 13 1 near
  jq -s '.[:2]' "$tmp/entries" | page >"$tmp/none"
  { jq -s '.[:3]' "$tmp/entries" | page; jq -s '.[3:]' "$tmp/entries" | page; } >"$tmp/queue"

  git checkout -q -b mine main; printf '%s\n' mine 2 3 4 5 6 7 8 9 | tee far >near; git commit -qam "Change both"
  publish
  tail -n 5 "$tmp/out" >"$tmp/end"
  diff - "$tmp/end" >&2 <<'END' || fail "the end is different"
ouro-pr: this conflicts with what is already in the merge queue, ahead of it:
  #13 Number 13 (near) https://github.com/o/r/pull/13
  #14 Number 14 (far, near) https://github.com/o/r/pull/14
ouro-pr: If one of them merges first, GitHub can't merge this one and drops it from the queue. Any of them may also leave the queue without merging, so leave this one as it is. To hear what becomes of them: gh ouro-pr watch https://github.com/o/r/pull/13 https://github.com/o/r/pull/14. If one of them merged, merge main into this branch, resolve the conflict, push, and run gh ouro-pr again.
https://github.com/o/r/pull/50
END
  FAKE_QUEUE="$tmp/none" publish
  silent "one that changes the same file elsewhere was named"
  jq 'del(.data.repository.mergeQueue.entries)' "$tmp/none" >"$tmp/no-queue"
  FAKE_QUEUE="$tmp/no-queue" publish
  silent "a branch without a queue named one"
  jq '.data.repository.mergeQueue.entries.nodes |= map(.state = "UNMERGEABLE" | .headCommit = null)' "$tmp/queue" >"$tmp/leaving"
  FAKE_QUEUE="$tmp/leaving" publish
  silent "one that GitHub is dropping was named"
  jq '.data.repository.mergeQueue.entries.nodes |= map(. + {state:"UNMERGEABLE",headCommit:{statusCheckRollup:{state:"FAILURE"}}})' "$tmp/queue" >"$tmp/failed-build"
  FAKE_QUEUE="$tmp/failed-build" publish
  same "a failed build ahead can still merge and is compared" "#13 #14 " "$(named)"
  jq '.data.repository.mergeQueue.entries.nodes |= map(.pullRequest |= (.changedFiles = 101 | .files.nodes = []))' "$tmp/queue" >"$tmp/long"
  FAKE_QUEUE="$tmp/long" publish
  same "one whose list of files is cut short is still compared" "#13 #14 " "$(named)"
  FAKE_NO_READ=1 publish
  silent "a failed read named one"
  grep -q "auto-merge on" "$tmp/out" || fail "a failed read stopped auto-merge"
  publish --probe
  [ ! -s "$tmp/asked" ] || fail "a probe read the queue"
  FAKE_SLOW=1 OURO_PR_QUEUE_WAIT=1 publish
  silent "a read that hangs named one"
  tail -n 1 "$tmp/out" | grep -q "pull/50$" || fail "a read that hangs kept the link back"
  gone "a read that hangs was still running afterwards"
  # A push that is refused ends the publication early.
  printf '#!/bin/sh\nfor _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "%s" ] && exit 1; sleep 1; done; exit 1\n' "$tmp/asked.pid" >"$tmp/origin.git/hooks/pre-receive"; chmod +x "$tmp/origin.git/hooks/pre-receive"
  : >"$tmp/asked.pid"; git commit -q --allow-empty -m "Once more"
  if FAKE_SLOW=1 bash "$script" --title "Add a line" --body-file "$tmp/body" >"$tmp/out" 2>&1; then fail "a refused push published"; fi
  rm "$tmp/origin.git/hooks/pre-receive"
  gone "a refused push left the read running"
  # The first eight are compared in time and the rest aren't. 13 is seventh, and 14 comes after the eighth.
  for n in 1 2 3 4 5 6; do git push -q origin "main:refs/pull/$n/head"; entry "$n" "$(git rev-parse main)" near; done
  jq -s '[.[] | select(.position < 7)] + [.[] | select(.position == 13)] + [.[] | select(.position == 11)] + [.[] | select(.position == 14)]
    | to_entries | map(.value + {position: .key})' "$tmp/entries" | page >"$tmp/many"
  jq -c 'select(.position > 10)' "$tmp/entries" >"$tmp/kept"; cp "$tmp/kept" "$tmp/entries"
  printf '#!/bin/sh\ncase "$*" in *--stdin*) echo x >>"%s"; [ "$(wc -l <"%s")" -lt 3 ] || sleep 60 ;; esac\nexec "%s" "$@"\n' "$tmp/merges" "$tmp/merges" "$(command -v git)" >"$tmp/bin/git"; chmod +x "$tmp/bin/git"
  FAKE_QUEUE="$tmp/many" OURO_PR_QUEUE_WAIT=15 publish
  rm "$tmp/bin/git"
  same "what was found before time ran out is named" "#13 " "$(named)"
  grep -q "ran out of time comparing" "$tmp/out" || fail "one it couldn't finish comparing isn't told so"

  jq '.data.repository.mergeQueue.configuration.mergeMethod = "REBASE"' "$tmp/queue" >"$tmp/rebase"
  FAKE_QUEUE="$tmp/rebase" publish
  grep -q "rebase this branch onto main, resolve the conflict, push with --force-with-lease=<branch>:<the commit you last pushed>" "$tmp/out" || fail "a queue that skips merge commits was told to merge"
  # Queued itself already, in front of 14 and behind 13.
  jq -s '.[0].data.repository.mergeQueue.entries.nodes += .[1].data.repository.mergeQueue.entries.nodes | .[0]
    | .data.repository.mergeQueue.entries.nodes += [{position: 13.5, state: "QUEUED", pullRequest: {number: 50, title: "This", headRefOid: "x", changedFiles: 1, files: {nodes: []}}}]' "$tmp/queue" >"$tmp/within"
  FAKE_OPEN=1 FAKE_QUEUE="$tmp/within" publish
  same "one behind this in the queue isn't named" "#13 " "$(named)"

  ahead 15 1 near; ahead 16 1 near
  jq -s . "$tmp/entries" | page >"$tmp/five"
  git checkout -q mine
  FAKE_QUEUE="$tmp/five" publish
  same "at most three are named, the front ones" "#13 #14 #15 " "$(named)"

  # Built on 13 and changing the same line again: 13 merging leaves nothing to resolve.
  git fetch -q origin refs/pull/13/head; git checkout -q -b onit FETCH_HEAD
  printf '%s\n' again 2 3 4 5 6 7 8 9 >near; git commit -qam "Build on it"
  publish
  same "one this builds on isn't named" "#14 " "$(named)"

  # 17 renames far and changes its first line, which this one changes under the old name.
  git checkout -q -b b17 main; git mv far moved; printf '%s\n' 'from 17' 2 3 4 5 6 7 8 9 >moved; git add -A; git commit -qm "Change 17"; git push -q origin HEAD:refs/pull/17/head
  : >"$tmp/entries"; entry 17 "$(git rev-parse HEAD)" moved
  jq -s 'map(.pullRequest.files.nodes[].changeType = "RENAMED")' "$tmp/entries" | page >"$tmp/renamed"
  git checkout -q mine
  FAKE_QUEUE="$tmp/renamed" publish
  same "one that renames a file this changes is named" "#17 " "$(named)"

  # 18 conflicts with main in wide, and changes near where this doesn't.
  : >"$tmp/entries"; git checkout -q main; ahead 18 9 near wide
  printf '%s\n' 1 2 3 4 5 6 7 8 newer >wide; git commit -qam "Main moves on"; git push -q origin main
  git checkout -q -b later main; printf '%s\n' mine 2 3 4 5 6 7 8 9 >near; git commit -qam "Change near"
  jq -s . "$tmp/entries" | page >"$tmp/stale"
  FAKE_QUEUE="$tmp/stale" publish
  silent "a conflict that is main's own was called this one's"
  [ "$fails" = 0 ] || exit 1
  echo "ok   merge queue (#1156): one ahead that this conflicts with is named last, and one that merges cleanly is not"
)
queue_clash_tests || fails=1

# .github#528: a public repository's text is read for internal names before anything is pushed.
names_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; exit 1; }
  tmp="$work/names"; tools=$(cd "$(dirname "$script")/../internal-names" && pwd)
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *refUpdateRule*) echo "false false --squash 0" ;;
  "repo view "*) echo "${FAKE_REPO:-ourostack/example} main" ;;
  "pr view "*) echo "no pull requests found for branch \"$3\"" >&2; exit 1 ;;
  "pr list "*) echo "[]" ;;
  "api repos/ourostack/example --jq .private") echo "${FAKE_PRIVATE:-false}"; [ -z "${FAKE_LOSES_BODY:-}" ] || rm -f "$TMPDIR"/ouro-pr-body.* ;;
  *contents/tools/internal-names/check.mjs) cat "$NAMES_TOOLS/check.mjs" ;;
  *contents/tools/internal-names/hashes.txt) [ -z "${FAKE_NO_LIST:-}" ] || exit 1; printf 'made-up-app' | shasum -a 256 | cut -c1-64 ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  git init -q --bare "$tmp/origin.git"; git init -q -b main "$tmp/work"; cd "$tmp/work"
  git config user.email t@example.com; git config user.name t
  git remote add origin "$tmp/origin.git"
  git commit -q --allow-empty -m base && git push -q origin main && git checkout -q -b topic && git commit -q --allow-empty -m "Add a thing"
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1 NAMES_TOOLS="$tools"
  try() { bash "$script" --dry-run --title "$1" --body-file "$tmp/body" >"$tmp/out" 2>&1; }
  refused() {
    if try "$1"; then fail "text that names an internal app was let through ($2): $(cat "$tmp/out")"; fi
    grep -qF "is named in $2. ourostack/example is public" "$tmp/out" || fail "it doesn't say where ($2): $(cat "$tmp/out")"
    if grep -q "git push\|gh pr create" "$tmp/out"; then fail "the refused text got as far as a push"; fi
    if grep -qi "made-up-app" "$tmp/out"; then fail "it repeats the name: $(cat "$tmp/out")"; fi
  }
  printf 'Seen in an app.\n' >"$tmp/body"
  try "Add a thing" || fail "clean text was refused: $(cat "$tmp/out")"
  grep -q "gh pr create" "$tmp/out" || fail "clean text opened nothing"
  refused "Add made-up-app" "the title"
  printf 'Fine here.\n\nSeen in made-up-app.\n' >"$tmp/body"
  refused "Add a thing" "the body (line 3)"
  # housesitter#2091, 1 January 2027: on Windows with TMPDIR=C:\..., the body's own copy was looked for under the checkout, and not finding it
  # was called an internal name, so a finished fix stayed unpublished for 13 hours.
  eval "$(grep '^whole_path() ' "$script")"
  for path in 'C:\Users\a\T/ouro-pr-body.x' 'd:/T/ouro-pr-body.x' '\\server\share/x' /tmp/x; do [ "$(whole_path "$path")" = "$path" ] || fail "$path became $(whole_path "$path")"; done
  [ "$(whole_path body.md)" = "$PWD/body.md" ] || fail "body.md became $(whole_path body.md)"
  grep -qxF 'body_file=$(whole_path "$body_file")' "$script" || fail "publishing doesn't ask whole_path where the body is"
  printf 'Fine.\n' >"$tmp/body"; mkdir -p "$tmp/t"
  if TMPDIR="$tmp/t" FAKE_LOSES_BODY=1 try "Add a thing"; then fail "a body nobody could read was let through"; fi
  grep -qF "No name was found" "$tmp/out" || fail "a body it couldn't read isn't called that: $(cat "$tmp/out")"
  if grep -q "is named in\|git push\|gh pr create" "$tmp/out"; then fail "a body it couldn't read is called an internal name, or got as far as a push"; fi
  printf 'Seen in made-up-app.\n' >"$tmp/body"
  FAKE_PRIVATE=true try "Add a thing" || fail "a private repository was refused: $(cat "$tmp/out")"
  FAKE_REPO=o/r try "Add a thing" || fail "a repository outside ourostack was refused: $(cat "$tmp/out")"
  FAKE_NO_LIST=1 try "Add a thing" || fail "a list it couldn't read stopped the pull request: $(cat "$tmp/out")"
  grep -q "couldn't check the text for internal names" "$tmp/out" || fail "it doesn't say the check didn't run"
  printf 'Fine.\n' >"$tmp/body"
  git commit -q --allow-empty -m "Copy made-up-app"
  refused "Add a thing" "the message of commit $(git rev-parse --short=12 HEAD)"
  echo "ok   internal names (#528): a title, body or commit that holds one is refused before a push, without repeating it"
)
names_tests || fails=1

# anyhoo#1661, 29 December: one line in AGENTS.md put it over the size its repository allows. The check said so only after its agent had left.
size_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; sed 's/^/     /' "$tmp/out" >&2; exit 1; }
  tmp="$work/size"
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *refUpdateRule*) echo "true true --squash 1" ;;
  "repo view "*) echo "o/r main" ;;
  "pr view "*"--json title,body"*) echo 'titled "x", and its description starts "y"' ;;
  "pr view "*) echo "no pull requests found for branch \"$3\"" >&2; exit 1 ;;
  "pr create "*) echo "https://github.com/o/r/pull/9" ;;
  "pr list "*) echo "[]" ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  git init -q --bare "$tmp/origin.git"; git init -q -b main "$tmp/work"; cd "$tmp/work"
  git config user.email t@example.com; git config user.name t
  git remote add origin "$tmp/origin.git"
  mkdir scripts
  # The repositories' own check, cut down to its answer: over prints a line and fails.
  cat >scripts/agents-md-budget.mjs <<'JS'
import { existsSync, statSync } from "node:fs"
const over = existsSync("CLAUDE.md") ? 99 : statSync("AGENTS.md").size - 10
console.log(over > 0 ? `AGENTS.md: ${over} B over its 10 B budget.` : "AGENTS.md: at its budget.")
process.exitCode = over > 0 ? 1 : 0
JS
  echo short >AGENTS.md; git add -A; git commit -q -m base; git push -q origin main
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1
  printf 'A line.\n\nCaught by: this test.\nRead by: a fresh agent.\n' >"$tmp/body"
  publish() { bash "$script" --title "Add a line" --body-file "$tmp/body" >"$tmp/out" 2>&1 || fail "it didn't publish"; }
  git checkout -q -b long main; echo "a much longer line" >AGENTS.md; git commit -qam "Add a line"
  publish
  grep -qF "AGENTS.md: 9 B over its 10 B budget." "$tmp/out" || fail "it doesn't say the file is too long"
  tail -n 3 "$tmp/out" | grep -q "will probably be red" || fail "it isn't among the last lines"
  tail -n 1 "$tmp/out" | grep -q "pull/9$" || fail "the address isn't last"
  git checkout -q -b fits main; echo tiny >AGENTS.md; git commit -qam "Shorten it"; echo loose >CLAUDE.md
  publish
  if grep -q "will probably be red" "$tmp/out"; then fail "one that fits was told, over a file that isn't in it"; fi
  rm CLAUDE.md
  git checkout -q main; echo "a much longer line" >AGENTS.md; git commit -qam long; git push -q origin main
  git checkout -q -b other; echo x >x; git add x; git commit -qm "Something else"
  publish
  if grep -q "will probably be red" "$tmp/out"; then fail "one that doesn't touch the file was told"; fi
  echo "ok   instruction size: a pull request over its repository's own limit is told as it opens, and still opens"
)
size_tests || fails=1

# spoonjoy-v2#1902, 1 January 2027: a description passed the claims lint as it opened, and failed it in CI once gh pr edit had changed it.
edit_tests() (
  set -euo pipefail
  fail() { echo "FAIL: $*" >&2; sed 's/^/     /' "$tmp/out" >&2; exit 1; }
  tmp="$work/edit"; NAMES_TOOLS=$(cd "$(dirname "$script")/../internal-names" && pwd)
  mkdir -p "$tmp/bin" "$tmp/work" "$tmp/elsewhere"
  cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  "pr view "*"--json url,title,body") echo '{"url":"https://github.com/ourostack/example/pull/5","title":"Old title","body":"Old body."}' ;;
  "pr view "*"--json title,body"*) echo 'titled "x", and its description starts "y"' ;;
  "pr edit https://github.com/ourostack/example/pull/5 --title "*) echo "$4 $5" >"$EDITED" ;;
  "pr edit https://github.com/ourostack/example/pull/5 --body-file "*) { echo "$4"; cat "$5"; } >"$EDITED" ;;
  "api repos/ourostack/example --jq .private") echo false ;;
  *contents/tools/internal-names/check.mjs) cat "$NAMES_TOOLS/check.mjs" ;;
  *contents/tools/internal-names/hashes.txt) printf 'made-up-app' | shasum -a 256 | cut -c1-64 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
GH
  chmod +x "$tmp/bin/gh"
  export PATH="$tmp/bin:$PATH" OURO_PR_MAIN=1 NAMES_TOOLS EDITED="$tmp/edited"
  git init -q "$tmp/elsewhere"; git init -q "$tmp/work"; cd "$tmp/work"
  git remote add origin https://github.com/Ourostack/example.git
  # The repositories' own lint, cut down to one word.
  echo '{"scripts":{"claims:lint":"node lint.mjs"}}' >package.json
  echo 'import { readFileSync } from "node:fs"; const a = process.argv; process.exitCode = /every/.test(a[a.indexOf("--title") + 1] + readFileSync(a[a.indexOf("--body-file") + 1], "utf8")) ? 1 : 0' >lint.mjs
  edit() { bash "$script" edit 5 "$@" >"$tmp/out" 2>&1; }
  refused() {
    if edit "${@:2}"; then fail "$1 was published"; fi
    [ ! -e "$EDITED" ] || fail "$1 reached GitHub"
  }
  refused "a description the lint fails" --body-file - <<<"Checks every case."
  grep -q "claims lint fails" "$tmp/out" || fail "it doesn't say why"
  refused "a title the lint fails" --title "Check every case"
  refused "an internal name" --body-file - <<<"For made-up-app."
  grep -q "named in the body (line 1)" "$tmp/out" || fail "it doesn't say where the name is"
  refused "an empty description" --body-file - <<<" "
  refused "no new text"
  if bash "$script" edit "" --title "New title" >"$tmp/out" 2>&1 || [ -e "$EDITED" ]; then fail "an empty number edited this branch's own pull request"; fi
  edit --body-file - <<<"New body." || fail "good text was refused"
  [ "$(cat "$EDITED")" = $'--body-file\nNew body.' ] || fail "GitHub got: $(cat "$EDITED")"
  edit --title "New title" || fail "a good title was refused"
  [ "$(cat "$EDITED")" = "--title New title" ] || fail "GitHub got: $(cat "$EDITED")"
  cd "$tmp/elsewhere"
  edit --body-file - <<<"Checks every case." || fail "another repository's folder stopped it"
  grep -q "isn't a clone of ourostack/example" "$tmp/out" || fail "it doesn't say the lint didn't run"
  echo "ok   edit: new text for an open pull request passes the checks a new one's gets before GitHub has it"
)
edit_tests || fails=1

exit $fails

#!/usr/bin/env bash
# ouro-pr: publish the current branch as a pull request that merges itself when green.
#
# Install once (always runs the latest version from ourostack/.github main):
#   gh alias set --clobber ouro-pr '!f=$(mktemp) && gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$f" && bash "$f" "$@"'
# Then, from a finished, reviewed, locally validated branch:
#   gh ouro-pr                       # title and body from the commits
#   gh ouro-pr --title "..." --body-file - <<'EOF'   # your own text on the lines after it, then EOF
#   gh ouro-pr --dry-run             # print what it would do
# Text piped in like that never sits at a path another session might choose, as /tmp/body.md does; gh pr edit and
# gh issue comment take --body-file - too. If you need a file, make its folder with mktemp -d. It ends with the title and
# first line GitHub now has, so you can spot another session's text.
#
# Run from a clone (bash <clone>/tools/ouro-pr/ouro-pr.sh [flags]), it runs main's copy all the same: it fetches it
# first and runs the local copy only when GitHub cannot be reached, with a warning that says how old that copy is.
# Merge a PR opened some other way, with the same message rules:   gh ouro-pr merge <number-or-url> [-R owner/repo]
# For merge, wait, claim and release, a number uses -R/--repo, then GH_REPO, then the checkout. Use a URL without -R.
# On a checkless merge, a check nobody requires can still arrive after the merge.
#
# A doubt after the pull request is open, such as one more test somebody asked for: say so, and nothing merges it meanwhile.
#   gh ouro-pr wait <number-or-url> "<what>, because <why>"          # turns auto-merge off, takes it out of the merge
#                                                                    # queue and comments "Waiting on ..."
#   gh ouro-pr merge <number-or-url> --done-waiting "<what came of it>"  # ends the wait and merges
# It stands through later pushes until somebody ends it. With several, --hold <comment> says which one ended, and it merges
# once they all have.
#
# Something to add to a pull request that is already in a merge queue, where GitHub refuses a push:
#   The queued change is wrong or would hurt someone: take it out with gh ouro-pr wait, fix it, then end the wait.
#   It is right, and this is extra (docs, a test, a next step): leave it queued and open a second pull request. Taking
#   the first one out sends it to the back. If the extra needs the queued change or touches the same lines, commit it on a
#   branch from the queued one's last commit, and publish it once that has merged:
#     gh ouro-pr watch <the queued one>, then git fetch origin, then
#     git rebase --onto origin/<target> <the queued one's last commit>, then gh ouro-pr
#   gh ouro-pr status <number-or-url> says how long it has waited and how many are behind it.
#
# Wait for pull requests or runs without spending the allowance all our agents share (tools/ouro-pr/watch.sh):
#   gh ouro-pr watch <number-or-url>... [--any]            # until all have merged or passed, or the first does with --any
#   gh ouro-pr status <number-or-url>                     # where a pull request stands now
#
# Claim an issue before you build it, so two sessions never build the same fix:
#   gh ouro-pr claim <issue> [--as name]                  # assigns you to it and says so on the issue
#   gh ouro-pr claim <issue> --take-over "<reason>" --from <holder> # takes over the named holder's claim
# In a clone, <issue> can be a number. Its link, or owner/repo#12, works from any folder, so nothing is cloned to claim.
#   gh ouro-pr release <issue> "nothing was started"      # (also: unclaim) says you have stopped and what you left, such as
#                                                         # a branch or commit, and unassigns you
#   gh ouro-pr release <issue> --to <name> "<why>"       # hands the claim to that session without releasing it
# Your session's name is $OURO_SESSION, or --as. A claim stands until its session releases it, or until it lapses: no sign
# of life for claim_lapse_seconds (two hours). A sign of life is a push since then to an open PR that references the issue;
# comments never count. Publishing with another session's live or uncertain claim proceeds with a warning and a notice after
# the PR link is verified; --take-over "<reason>" still takes that claim over. A lapsed claim is said and passed.
# OURO_PR_NOW (epoch seconds) replaces the clock; the tests use it.
# A probe, opened only to read a CI result, is a branch named probe/... or --probe: it gets the probe label and no
# auto-merge, and is never merged.
#
# One-writer check: known duplicate body closers become "Relates to"; an uncertain or immutable closer is published with
# auto-merge withheld. Lists are bounded, and simultaneous or cross-repository writers can still race the check.
#
# A closing word before an open pull request, here or in another repository, a colon included, would close that one when
# this merges. This PR still opens, with "Relates to" there in its body.
#
# One writer per advisory: a new PR that names a GHSA or RUSTSEC advisory another open PR names is refused before anything
# is pushed, unless --take-over "<reason>" says it is different work.
#
# A fix says what catches it next time: a new PR whose title starts with a fix word (Fix..., Hotfix..., fix:), whose branch
# has a fix segment (fix/..., .../fix-...) or whose body fixes an issue (Fixes #n) is refused before anything is pushed
# unless its body has a "Caught by: <check>" line, or "Caught by: none, <why no check can>". Probes skip it.
#
# A new PR says who read it before it was published: a "Read by: <who, and what they found>" line in its body. Without one it
# adds "Read by: nobody but its writer." and publishes all the same. Either way, a PR nobody else read is told how to hold
# it and get a reader. Probes skip it.
#
# Every merge it asks for carries an explicit message: "<PR title> (#n)" and the PR body with any AI or bot
# credit line (Co-authored-by, Assisted-by, ...) removed. One exact line is the exception: Copilot's cloud requires it on every
# commit made there, so a squash of such a commit carries it, once (#749). Without a message of ours GitHub copies the branch commits' co-author
# trailers onto main, and a cloud session's commit signer forces the AI trailer onto those commits.
#
# Where a push rule refuses commits that credit Copilot or a bot (a cloud session's signer adds that line to every commit),
# it says so and pushes nothing. It doesn't take the line out, because the cloud requires it (#749).
#
# It pushes the branch (never with force), opens the PR, and turns on auto-merge, which joins the
# merge queue where the repository has one. A REBASE queue can skip a merge's conflict resolution:
# both commands warn when the branch merged its base, without rewriting it.
# Where GitHub offers no auto-merge (private repositories on a free plan) it says so:
# merge it yourself the moment it is green.
# The rule it serves: https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md
set -euo pipefail

# A copy saved in a clone never updates, and an old one keeps old rules: one without the claims lint opened pull
# requests whose text failed ouro-ui's Claims check. So every run starts main's copy, which the alias already
# fetched; this one fetches it (15 seconds at most) and runs it in its place unless the two are the same.
run_main_copy() {
  [ -z "${OURO_PR_MAIN:-}" ] || return 0
  local self=${BASH_SOURCE[0]} latest err pid watcher status
  latest=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-main.XXXXXX")
  err=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-err.XXXXXX")
  gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$latest" 2>"$err" &
  pid=$!
  (sleep 15 && kill "$pid" 2>/dev/null) &
  watcher=$!
  status=0
  wait "$pid" || status=$?
  kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  if [ "$status" -eq 0 ] && head -n 1 "$latest" | grep -q '^#!/usr/bin/env bash'; then
    rm -f "$err"
    if cmp -s "$latest" "$self"; then
      rm -f "$latest"
      return 0
    fi
    OURO_PR_MAIN=1 exec bash "$latest" "$@"
  fi
  local modified days why
  modified=$(stat -c %Y "$self" 2>/dev/null || stat -f %m "$self" 2>/dev/null || echo "")
  days=$([ -n "$modified" ] && echo "$(( ($(date +%s) - modified) / 86400 )) days" || echo "an unknown time")
  why=$(head -n 1 "$err" 2>/dev/null)
  rm -f "$latest" "$err"
  {
    echo "ouro-pr: ================================================================"
    echo "ouro-pr: WARNING: could not fetch main's copy of ouro-pr (${why:-no answer in 15 seconds})."
    echo "ouro-pr: Running the local copy at $self instead, last changed $days ago."
    echo "ouro-pr: It may lack rules main has, such as the claims lint. Rerun once GitHub answers."
    echo "ouro-pr: ================================================================"
  } >&2
}

# Print and run: say writes to stderr, and run only prints its command under --dry-run.
say() { printf 'ouro-pr: %s\n' "$*" >&2; }
say_watch() { say "to hear when it merges or needs you, without asking again and again: gh ouro-pr watch $1. If your next work waits for one of these, add --any, or watch that one by itself."; }
# The title and first line of prose as GitHub now has them, once: two sessions that share a body file can publish each
# other's text (ourostack/desk#3927). This only shows, and never refuses.
say_published() {
  [ -z "${published_said:-}" ] && [ "$dry" != 1 ] || return 0
  published_said=1
  local now kept=""
  now=$(gh pr view "$url" --json title,body --jq '((.body // "") | gsub("\r"; "") | gsub("(?s)<!--.*?-->"; "") | [split("\n")[] | select(test("\\S"))]) as $lines
    | ($lines | map(select(test("^\\s*#+\\s") | not))[0] // $lines[0] // "" | sub("^\\s+"; "")) as $first
    | "titled \"\(.title)\", and its description " + (if $first == "" then "is empty" else "starts \"\(if ($first | length) > 140 then $first[0:140] + "..." else $first end)\"" end)' 2>/dev/null) && [ -n "$now" ] ||
    { say "couldn't read the title and description back, so check that they're yours: gh pr view $url"; return 0; }
  [ -z "${text_unused:-}" ] || kept=" It was already open, so the title or description you gave wasn't used."
  say "on GitHub it's $now.$kept If that isn't what you meant to publish, replace it: gh pr edit $url --title \"...\" --body-file - <<'EOF'"
}
# The last lines, just above the address that ends the output: writers often keep only the last few (#754).
say_unread() {
  say_published
  if [ -n "${unread:-}" ] && [ "$dry" != 1 ]; then
    say "nobody but its writer has read this, by its \"Read by:\" line. If somebody has, name them there. If not, get a reader now, however small the change is and whatever tests pass: run gh ouro-pr wait $url \"a reader, because nobody else has read it\", have a fresh agent read the issue and the diff, fix what it finds, put \"Read by: <who, and what they found>\" in the body, then run gh ouro-pr merge $url --done-waiting \"<what they found>\". If it has merged by then, what the reader finds goes in a new pull request."
    unread=""
  fi
}
run() { if [ "$dry" = 1 ]; then printf '[dry-run]' >&2; printf ' %q' "$@" >&2; echo >&2; else "$@"; fi; }
probe_description="Opened to read a CI result; never meant to merge"

# A conflict can be resolved on either side of a merge. For publication the local
# tip is authoritative; for `merge` the caller may be in an unrelated checkout.
warn_queue_replay() {
  local url=${1:-} target repo number method merges left right quoted
  if [ -z "$url" ]; then
    merges=$(git rev-list --parents --merges "$range") || return 0
    target=""
    while read -r _ left right _; do
      [ -n "$right" ] || continue
      if git merge-base --is-ancestor "$left" "$base_oid" || git merge-base --is-ancestor "$right" "$base_oid"; then
        target=$base
        break
      fi
    done <<<"$merges"
    [ -n "$target" ] || return 0
    # shellcheck disable=SC2016
    method=$(gh api graphql -f owner="${name%%/*}" -f repo="${name##*/}" -f base="$base" -f query='
      query($owner:String!,$repo:String!,$base:String!){repository(owner:$owner,name:$repo){
        mergeQueue(branch:$base){configuration{mergeMethod}}}}' --jq '.data.repository.mergeQueue.configuration.mergeMethod' 2>/dev/null) || return 0
    [ "$method" = REBASE ] || return 0
  else
    repo=${url#https://github.com/}; repo=${repo%/pull/*}
    number=${url##*/}
    # A parent missing from a complete PR commit list is reachable from its base.
    # On a partial page only trust the exact base tip.
    # shellcheck disable=SC2016
    target=$(gh api graphql -f owner="${repo%%/*}" -f repo="${repo##*/}" -F number="$number" -f query='
      query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
        baseRefName baseRefOid headRefOid mergeable mergeStateStatus mergeQueue{configuration{mergeMethod}}
        commits(last:100){totalCount nodes{commit{oid parents(first:2){nodes{oid}}}}}
      }}}' --jq '
      .data.repository.pullRequest
      | select(.mergeQueue.configuration.mergeMethod == "REBASE" and .mergeable != "CONFLICTING" and .mergeStateStatus != "DIRTY")
      | . as $pr | [.commits.nodes[].commit.oid] as $ids
      | select($pr.headRefOid and $ids[-1] == $pr.headRefOid and ($ids | all(. != null)))
      | select(any(.commits.nodes[].commit.parents.nodes | select(length == 2) | .[].oid; . as $side |
          $side and ($side == $pr.baseRefOid or (($ids | length) == $pr.commits.totalCount and ($ids | index($side)) == null))))
      | .baseRefName // empty' 2>/dev/null) || return 0
  fi
  [ -n "$target" ] || return 0
  printf -v quoted '%q' "$target"
  say "Warning: the PR branch merged $target. The REBASE queue skips merge commits, so a resolved conflict can return."
  say "On a fresh branch from the latest $target, use git merge --squash with the PR head. Check the diff, make one commit and retest."
  say "Submit the new branch with gh ouro-pr --base $quoted"
}

# The issues a pull request is for: those its body closes, fixes or resolves, and those it refs or relates to. Reads text
# on stdin; $1 is owner/name. Another repository's #N never counts, so "fixes other/repo#4" is left out.
closing_issues() {
  local repo ref key
  repo=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  {
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      key=$(issue_key "$1" "$ref") || continue
      [ "${key%%#*}" = "$repo" ] && printf '%s\n' "${key##*#}"
    done < <(issue_references "$1")
  } | sort -un
}

# Why a pull request fixes something, or nothing when it does not: its title starts with a fix word (Fix, Fixes, Fixed,
# Fixing, Hotfix, or a conventional "fix:" / "fix(scope):"), its branch has a fix segment (fix/..., .../fix-..., hotfix/...),
# or its body fixes an issue (Fix, Fixes or Fixed #n, owner/repo#n or an issue URL). Closes and Resolves alone do not
# count: they close feature issues too. $1 title, $2 branch, $3 body file.
fix_reason() {
  if printf '%s\n' "$1" | grep -qiE '^[[:space:]]*(hot)?fix(e[sd]|ing)?([[:space:]:(!]|$)'; then
    echo "the title starts with a fix word"
  elif printf '%s\n' "$2" | grep -qiE '(^|[/_.-])(hot)?fix(e[sd])?([/_.-]|$)'; then
    echo "the branch is named for a fix"
  elif grep -qiE '(^|[^[:alnum:]_])fix(e[sd])?:?[[:space:]]+([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)?(#[0-9]+|https://github\.com/[^[:space:]]+/issues/[0-9]+)' "$3"; then
    echo "the body fixes an issue"
  fi
}

# A fix's body names the check that now notices the break before a person does, on a line of its own:
# "Caught by: <check>", or "Caught by: none, <why no check can>". A bare "none" says nothing, so it fails.
caught_by_ok() {
  local value
  value=$(grep -iE '^[[:space:]]*(\*\*)?caught by:' "$1" | head -n 1 | sed -E 's/^[[:space:]]*(\*\*)?[Cc][Aa][Uu][Gg][Hh][Tt] [Bb][Yy]:(\*\*)?//') || return 1
  [ -n "${value//[[:space:]]/}" ] || return 1
  ! printf '%s\n' "$value" | grep -qiE '^[[:space:][:punct:]]*none[[:space:][:punct:]]*$'
}

# Refuses (exit 1) a new pull request that fixes something and has no Caught by line, before anything is pushed.
check_caught_by() {
  local why
  why=$(fix_reason "$1" "$2" "$3")
  [ -n "$why" ] || return 0
  caught_by_ok "$3" && return 0
  say "this PR fixes something ($why), so its body needs a line naming the check that now notices this break before a person does:"
  say "  Caught by: <the test or check, and where it runs>   or   Caught by: none, <why no check can notice it>"
  say "nothing was pushed or opened."
  exit 1
}

# GitHub closes whatever stands after a closing word, a colon included, so "the failures it fixes: owner/name#n" closes
# pull request n when that text merges (ouroboros#4229). It leaves code alone, so code is matched first, to step over it.
closing_word='(?<code>(?:\A|(?<=\n))[ \t>*+-]*(?:[0-9]+[.)][ \t]+)?(?<fence>`{3,}(?=[^`\n]*(?:\n|\z))|~{3,})(?:.|\n)*?(?:\n[ \t>]*\k<fence>|\z)|``[^`\n]+``|`[^`\n]*`)|\b(?<word>close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?<gap>:[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:\r?\n[ \t]*)?|\r?\n[ \t]*)(?<ref>(?:[[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+|https://github\.com/[[:alnum:]_.-]+/[[:alnum:]_.-]+/(?:pull|issues)/[0-9]+|\[[^]\n]*\]\(https://github\.com/[[:alnum:]_.-]+/[[:alnum:]_.-]+/(?:pull|issues)/[0-9]+\))'

# The open pull requests the text on stdin would close, one a line, as written there. $1 is owner/name.
pulls_it_closes() {
  local ref at pull
  jq -Rrs --arg re "$closing_word" '[match($re; "gi").captures[] | select(.name == "ref").string // empty] | unique[]' | while IFS= read -r ref; do
    at=$(sed -E 's,^\[.*\]\((.*)\)$,\1,; s,^https://github\.com/([^/]+/[^/]+)/[a-z]+/,\1#,' <<<"$ref")
    case $at in '#'*) at="$1$at" ;; esac
    if pull=$(gh api "repos/${at%%#*}/issues/${at##*#}" --jq '.pull_request != null and .state == "open"' 2>/dev/null </dev/null); then
      [ "$pull" != true ] || printf '%s\n' "$ref"
    else say "GitHub didn't say whether $ref is a pull request. If it is, this text closes it on merging."; fi
  done
}

# The text on stdin with "Relates to" for the closing word before each reference in $1, one a line.
relate_to() {
  jq -Rjs --arg re "$closing_word" --arg refs "$1" '($refs | split("\n")) as $refs
    | gsub($re; if .code then .code
        elif .ref | IN($refs[]) then "Relates to" + (.gap | ltrimstr(":") | if . == "" then " " else . end) + .ref
        else .word + .gap + .ref end; "i")'
}

# References in a title, description or commit message that GitHub can close on merge. Keep using closing_word so
# fenced code, inline code, full repository references, issue URLs and the colon form have the same parsing rules.
closing_references() {
  jq -Rrs --arg re "$closing_word" \
    '[match($re; "gi").captures[] | select(.name == "ref" and .string != null) | .string] | unique[]'
}

# The issue references a pull request is for, including relation-only references. This uses the same code-fence and
# inline-code recognition as the closing parser, but relation words are intentionally not added to closing_word.
issue_references() {
  local re='(?<code>(?:\A|(?<=\n))[ \t>*+-]*(?:[0-9]+[.)][ \t]+)?(?<fence>`{3,}(?=[^`\n]*(?:\n|\z))|~{3,})(?:.|\n)*?(?:\n[ \t>]*\k<fence>|\z)|``[^`\n]+``|`[^`\n]*`)|\b(?<word>close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs|relates[ \t]+to)(?<gap>:[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:\r?\n[ \t]*)?|\r?\n[ \t]*)(?<ref>(?:[[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+|https://github\.com/[[:alnum:]_.-]+/[[:alnum:]_.-]+/(?:pull|issues)/[0-9]+|\[[^]\n]*\]\(https://github\.com/[[:alnum:]_.-]+/[[:alnum:]_.-]+/(?:pull|issues)/[0-9]+\))'
  jq -Rrs --arg re "$re" '[match($re; "gi").captures[] | select(.name == "ref" and .string != null) | .string] | unique[]' |
    while IFS= read -r ref; do
      case "$ref" in
        \[*\]\(https://github.com/*\)) ref=${ref#*\(}; ref=${ref%\)} ;;
      esac
      if [[ $ref =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/(issues|pull)/([0-9]+)$ ]]; then
        [ "${BASH_REMATCH[2]}" = issues ] && printf '%s#%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}"
      elif [[ $ref =~ ^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([0-9]+)$ ]]; then
        printf '%s#%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
      elif [[ $ref =~ ^#([0-9]+)$ ]]; then
        printf '%s#%s\n' "$1" "${BASH_REMATCH[1]}"
      fi
    done
}

# Normalize a closing reference to lowercase owner/repo#number; a bare #number belongs to $1.
issue_key() {
  local repo=$1 ref=$2
  case "$ref" in
    \[*\]\(https://github.com/*\)) ref=${ref#*\(}; ref=${ref%\)} ;;
  esac
  if [[ $ref =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([0-9]+)$ ]]; then
    printf '%s#%s\n' "$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')" "${BASH_REMATCH[2]}"
  elif [[ $ref =~ ^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([0-9]+)$ ]]; then
    return 1
  elif [[ $ref =~ ^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([0-9]+)$ ]]; then
    printf '%s#%s\n' "$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')" "${BASH_REMATCH[2]}"
  elif [[ $ref =~ ^#([0-9]+)$ ]]; then
    printf '%s#%s\n' "$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')" "${BASH_REMATCH[1]}"
  else
    return 1
  fi
}

# The clock the claim rules read: OURO_PR_NOW (epoch seconds, set by the tests) or the time now.
now_epoch() { printf '%s' "${OURO_PR_NOW:-$(date +%s)}"; }

# Epoch seconds $1 as 14:05, in UTC, with macOS's date or Linux's.
utc_time() { date -u -r "$1" +%H:%M 2>/dev/null || date -u -d "@$1" +%H:%M; }

# A claim with no sign of life for this long lapses and no longer refuses. A sign of life is a push since the claim
# to an open PR that references the issue (its head commit's date).
claim_lapse_seconds=7200

# The comments on an issue as "kind|session|login|epoch|created_at|url" lines, oldest first (a takeover line has the
# session it took the issue from in place of the login). A marker (<!-- ouro-claim: name --> to claim,
# <!-- ouro-claim-release: name --> to release, each a line of its own) makes a claim or release line, and a claim in a
# comment that opens "Taken over by <session> from <session>:" a takeover line, after a "by" line of the same form with its login; any other comment makes a note. A claim
# counts only from somebody who can write here, and so does the rest: anybody can comment. GitHub calls a private org
# member CONTRIBUTOR or NONE for some tokens, so the account every agent writes from also counts by name, as in
# tools/pr-clock/red-owner.mjs. A line "Ready for review: <commit link>" also makes a "ready|owner/name|held|epoch|commit|url" line,
# dated by the comment's last edit, because drains edit theirs. "held" is empty unless the comment also has a line that opens
# "Blocked" or "Waiting for", as Desk's drains write when the work isn't to be published yet. A release that says more than
# "Released by <session>." also makes a "release-info" line, dated by its last edit, because the claim sends the next
# worker to it. A line in a code fence is an example and never counts. gh's own jq reads the JSON and turns the dates into
# epoch seconds, so the script needs nothing else installed.
claim_events() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  gh api --paginate "repos/$1/issues/$2/comments" --jq '
    def unfenced: reduce (split("\n")[] | rtrimstr("\r")) as $l ({open: null, out: []};
      ([$l | capture("^\\s{0,3}(?<m>`{3,}|~{3,})").m] | first) as $m
      | if .open == null then (if $m then .open = $m else .out += [$l] end)
        elif $m and $m[0:1] == .open[0:1] and ($m | length) >= (.open | length) and ($l | test("^\\s*[`~]+\\s*$")) then .open = null
        else . end) | .out;
    .[] | . as $c | ($c.user.login // "") as $who | ($c.created_at | fromdateiso8601) as $t
    | (($c.body // "") | unfenced) as $lines
    | [$lines[] | capture("^\\s*<!-- ouro-claim(?<r>-release)?: (?<s>[A-Za-z0-9._-]+) -->\\s*$")?] as $ms
    | ([($c.body // "") | capture("^Taken over by \\S+ from (?<f>[A-Za-z0-9._-]+): ").f] | first) as $from
    | (["OWNER", "MEMBER", "COLLABORATOR"] | index($c.author_association // "") != null or $who == "arimendelow") as $writer
    | (if $writer then
        ([$lines[] | capture("^\\s*Ready for review: https://github\\.com/(?<r>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/commit/(?<sha>[0-9a-f]{40})\\s*$")?] | last // empty
          | ["ready", .r, (if any($lines[]; test("^\\s*(blocked( by)?|blocker|waiting (on|for))([:.\\s]|$)"; "i")) then "held" else "" end), (($c.updated_at // $c.created_at) | fromdateiso8601), .sha, $c.html_url] | join("|"))
      else empty end),
      if ($ms | length) == 0 or ($writer | not) then ["note", "", $who, $t, $c.created_at, $c.html_url] | join("|")
      else $ms[] | (if $from and (.r | not) then ["by", .s, $who, $t, $c.created_at, $c.html_url] | join("|") else empty end),
        (if .r and any($lines[]; test("\\S") and (test("^\\s*<!-- ouro-claim(-release)?: [A-Za-z0-9._-]+ -->\\s*$") | not) and (test("^\\s*Released by [A-Za-z0-9._-]+\\.\\s*$") | not)) then
          ["release-info", .s, $who, (($c.updated_at // $c.created_at) | fromdateiso8601), $c.created_at, $c.html_url] | join("|") else empty end),
        ([(if .r then ["release", .s, $who] elif $from then ["takeover", .s, $from] else ["claim", .s, $who] end)[], $t, $c.created_at, $c.html_url] | join("|")) end'
}

# The open PRs that reference issue $2 (they close, fix or resolve it, or refs or relate to it), as "push|how||epoch|date|url"
# lines, where how is "fixes" for one that closes, fixes or resolves it, and empty for the others. A body can name the issue by
# number, as owner/repo#number or by its link, as GitHub allows. They're dated by GitHub's
# own record of the last push to each PR's branch. A push since a claim is a sign of life. A commit's date isn't used: it can
# be any time its writer's clock said (#532). Everything claiming reads or writes goes over REST, because GraphQL's allowance
# runs out on its own (#744). A PR whose pushes can't be read gives an "unread" line of the same form, because a claim that looks old
# may still be live, and one with no push on record a "quiet" line. A PR from a deleted fork gives nothing.
open_pr_pushes() {
  local name=$1 n=$2 refs url head_repo ref how dated issue
  issue=":?[ \\t]+((${name//./[.]})?#|https://github[.]com/${name//./[.]}/issues/)$n([^0-9]|\$)"
  refs=$(gh api --paginate "repos/$name/pulls?state=open&per_page=100" --jq '
    .[] | select((.body // "") | test("(?i)\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates +to)'"$issue"'")) | [.html_url, (.head.repo.full_name // empty), .head.ref,
      (if (.body | test("(?i)\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)'"$issue"'")) then "fixes" else "" end)] | select(length == 4) | @tsv') || return 1
  while IFS=$'\t' read -r url head_repo ref how; do
    [ -n "$url" ] || continue
    # shellcheck disable=SC2016 # jq variables, not shell ones
    dated=$(gh api --method GET "repos/$head_repo/activity" -f ref="refs/heads/$ref" -F per_page=1 --jq '.[0].timestamp // empty | [(fromdateiso8601), .] | join("|")') || { printf 'unread|%s||0||%s\n' "$how" "$url"; continue; }
    [ -n "$dated" ] || { printf 'quiet|%s||0||%s\n' "$how" "$url"; continue; }
    printf 'push|%s||%s|%s\n' "$how" "$dated" "$url"
  done <<<"$refs"
}

# What bears on an issue's claim, oldest first: its comments, then the pushes to open PRs that reference it. A failed
# read of the comments fails the call; a failed read of the PRs or their pushes is said, and is an "unread" line.
issue_events() {
  local name=$1 n=$2 pushes
  claim_events "$name" "$n" || return 1
  pushes=$(open_pr_pushes "$name" "$n" 2>/dev/null) || pushes="unread|||0||"
  [ -n "$pushes" ] || return 0
  case "$pushes" in *"unread|"*) say "could not read every push to the open PRs that reference #$n." ;; esac
  printf '%s\n' "$pushes"
}

# The claim that stands on an issue, from issue_events on stdin, given "now" and the lapse in epoch seconds. The first
# claim stands until a release from its own session, a takeover that names it, or a claim made more than the lapse after
# it. Any other claim counts for nothing, so when two sessions claim together only the first has the issue. A push never
# decides who holds it, because a pull request's head commit keeps only the date of its last push. Its last sign of life is
# the latest of: the claim and a push after it. Comments never count. Prints nothing when no claim stands,
# else "live|session|claimed_at|claim_url|last_activity", or the same with "lapsed" when the last sign is over the lapse,
# or "unknown" when it looks lapsed but the pushes could not be read. Given a session too, it prints instead the links of that
# session's claims that came second and that it hasn't released, one a line.
claim_status() {
  local now=$1 lapse=$2 second=${3:-} kind sess from epoch iso url events
  local hs="" hep="" hiso="" hurl="" last_ep last_iso claim_state lost=""
  events=$(cat)
  while IFS='|' read -r kind sess from epoch iso url; do
    case $kind in
      claim|takeover)
        if [ -z "$hs" ] || [ "$sess" = "$hs" ] || [ $((epoch - hep)) -gt "$lapse" ] || [ "$kind|$from" = "takeover|$hs" ]; then
          hs=$sess; hep=$epoch; hiso=$iso; hurl=$url
        elif [ "$sess" = "$second" ]; then lost+="$url"$'\n'
        fi ;;
      release)
        if [ "$sess" = "$hs" ]; then hs=""; fi
        if [ "$sess" = "$second" ]; then lost=""; fi ;;
    esac
  done <<<"$events"
  if [ -n "$second" ]; then printf '%s' "$lost"; return 0; fi
  [ -n "$hs" ] || return 0
  last_ep=$hep; last_iso=$hiso
  while IFS='|' read -r kind _ _ epoch iso _; do
    if [ "$kind" = push ] && [ "$epoch" -gt "$last_ep" ]; then last_ep=$epoch; last_iso=$iso; fi
  done <<<"$events"
  if [ $((now - last_ep)) -le "$lapse" ]; then claim_state=live
  elif printf '%s\n' "$events" | grep '^unread|' >/dev/null; then claim_state=unknown
  else claim_state=lapsed; fi
  printf '%s|%s|%s|%s|%s\n' "$claim_state" "$hs" "$hiso" "$hurl" "$last_iso"
}

# The gh user whose newest claim or takeover is session $1's, from claim_events lines ($2).
claimant_user() { awk -F'|' -v who="$1" '($1 == "claim" || $1 == "by") && $2 == who { user = $3 } END { print user }' <<<"$2"; }

# Deletes session $3's claims on issue $2 that came second, given the issue's comments as claim_events lines ($4), so the
# page shows one owner. One somebody has edited may hold notes, so it stays, and this says so.
drop_second_claims() {
  local name=$1 n=$2 session=$3 lost url id plain
  lost=$(printf '%s\n' "$4" | claim_status 0 "$claim_lapse_seconds" "$session")
  [ -n "$lost" ] || return 0
  while IFS= read -r url; do
    [ -n "$url" ] || continue
    id=${url##*#issuecomment-}
    plain=$(gh api "repos/$name/issues/comments/$id" --jq '.created_at == .updated_at and (.body | startswith("Claimed by '"$session"': ") or startswith("Claim renewed by '"$session"': ") or startswith("Taken over by '"$session"' from "))' 2>&1) || case "$plain" in
      *"HTTP 404"*) continue ;; # Already gone: the list was behind.
      *) printf '%s\n' "$plain" >&2; plain="" ;;
    esac
    if [ "$plain" = false ]; then
      say "your claim on #$n came second and is still there, because it was edited since ($url). Save what you need from it, then delete it, so the issue shows one owner."
    elif [ "$plain" = true ] && run gh api --method DELETE "repos/$name/issues/comments/$id" --silent; then
      [ "$dry" = 1 ] || say "deleted your claim on #$n, which came second, so the issue shows one owner."
    else
      say "your claim on #$n came second, but it could not be deleted ($url), so the issue still shows two owners. Delete that comment."
    fi
  done <<<"$lost"
}

# Takes this run's gh user off issue $2 for session $3. Sessions share GitHub accounts, so this may take off the user of a
# session that has just claimed the issue. A claim assigns after it's posted, so one posted after the read below assigns
# itself. One posted before it is seen here, and put back.
unassign_user() {
  local name=$1 n=$2 session=$3 got events who
  if [ "$dry" = 1 ]; then run gh api --method DELETE "repos/$name/issues/$n/assignees" -f "assignees[]=@me"; return 0; fi
  if ! got=$(gh api --method DELETE "repos/$name/issues/$n/assignees" -f "assignees[]=$user_login" --jq '[.assignees[].login] | join(",")') || [[ ",$got," = *",$user_login,"* ]]; then
    say "GitHub didn't unassign $user_login, so #$n still looks taken. Run: gh issue edit https://github.com/$name/issues/$n --remove-assignee $user_login"
    return 0
  fi
  events=$(claim_events "$name" "$n") || events=""
  IFS='|' read -r _ who _ <<<"$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds")"
  if [ -n "$who" ] && [ "$who" != "$session" ] && [ "$(claimant_user "$who" "$events")" = "$user_login" ]; then
    say "$who has claimed #$n, so it stays assigned to $user_login."
    gh api --method POST "repos/$name/issues/$n/assignees" -f "assignees[]=$user_login" --silent || say "GitHub didn't assign it again. $who can run gh ouro-pr claim again to finish."
  else
    say "unassigned $user_login from #$n."
  fi
}

# Reads issue $2 again after session $3 claimed it or took it over, since another session may have done the same between
# the read and the comment. Stops this run (exit 1) unless $3 has it, and then deletes its claim. GitHub can be a moment
# behind, so it looks three times, and another session has the issue only once this run's own comment ($posted) shows too:
# until then, the claim it just took over looks as if it still stands. $4 is who was assigned before the claim.
confirm_claim() {
  local name=$1 n=$2 session=$3 before=$4 try events claim_state="" who="" since="" url="" holder
  for try in 1 2 3; do
    [ "$try" = 1 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
    events=$(claim_events "$name" "$n") || continue
    IFS='|' read -r claim_state who since url _ <<<"$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds")"
    # Its own lapsed claim is an old read: the comment that renews it isn't there yet.
    [ "$claim_state|$who" != "live|$session" ] || return 0
    if [ "$claim_state" = live ] && [[ $'\n'$events$'\n' == *"|$posted"$'\n'* ]]; then
      # The claim assigned this run's user before it knew. It stays when it was there before, or is the holder's too.
      holder=$(claimant_user "$who" "$events")
      if [ -n "$user_login" ] && [ -n "$holder" ] && [ "$holder" != "$user_login" ] && [[ ",$before," != *",$user_login,"* ]]; then unassign_user "$name" "$n" "$session"; fi
      drop_second_claims "$name" "$n" "$session" "$events"
      say "$who claimed #$n first ($since, $url). Leave it to them and take another issue; there is nothing to release."
      exit 1
    fi
  done
  say "claimed #$n as $session, but could not read it back. Claim it again before you build. If that keeps happening, ${user_login:-this account} may not be able to write to $name, and then its claims don't count."
  exit 1
}

# Finds the finished work somebody saved for issue $2, from its events ($3): the newest "Ready for review:" commit in this
# repository. Sets saved_note, a line for the claim's comment, because the worker who reads the issue may not be the one who
# claimed it, and saved_say, what to tell this session. Both are empty when no commit is saved.
saved_note="" saved_say=""
find_saved_work() {
  local name=$1 n=$2 events=$3 hold sha at dated release_at release_link link found pr pr_state into use other how first="" unread=""
  saved_note="" saved_say=""
  IFS='|' read -r _ _ hold dated sha at <<<"$(awk -F'|' -v name="$name" '$1 == "ready" && tolower($2) == tolower(name)' <<<"$events" | sort -t'|' -k4,4n | tail -n 1)"
  [ -n "$sha" ] || return 0
  IFS='|' read -r _ _ _ release_at _ release_link <<<"$(awk -F'|' '$1 == "release-info"' <<<"$events" | sort -t'|' -k4,4n | tail -n 1)"
  link="https://github.com/$name/commit/$sha"
  use="git fetch origin $sha && git switch -c <branch> FETCH_HEAD"
  # Branches built on the commit contain it too, so their pull requests are listed beside the one that is this work (#914).
  # One that merged into the default branch comes first, then an open one that ends at the commit. One that merged into
  # another branch comes last, because that hasn't shipped it.
  found=$(gh api "repos/$name/commits/$sha/pulls" --jq '([.[] | select(.merged_at and .base.ref == .base.repo.default_branch)] + [.[] | select(.state == "open" and .head.sha == "'"$sha"'")] + [.[] | select(.state == "open")] + [.[] | select(.merged_at)])[0] // empty | "\(.state)|\(.html_url)|\(if .base.ref == .base.repo.default_branch then "" else .base.ref end)"' 2>/dev/null) || { found="" unread=1; }
  IFS='|' read -r pr_state pr into <<<"$found"
  [ -z "$into" ] || into=", but only into the branch $into"
  # An open pull request for the issue that doesn't contain the commit: one that says it fixes the issue, or else one that mentions it.
  IFS='|' read -r _ how _ _ _ other <<<"$(awk -F'|' '$1 ~ /^(push|unread|quiet)$/ && $6 != "" { if ($2 == "fixes") { best = $0; exit } if (best == "") best = $0 } END { print best }' <<<"$events")"
  if [ "$how" = fixes ]; then how="says it fixes"; else how=mentions; fi
  if [ -n "$release_at" ] && [ "$release_at" -gt "$dated" ] && [ "$release_link" != "$at" ]; then
    saved_note="Read $release_link first: it's newer than the saved commit. Saved work: $at ($link)."
    if [ -n "$hold" ]; then saved_note="$saved_note The saved work is held; settle that before using it."; fi
    if [ "$pr_state" = open ]; then saved_note="$saved_note The saved commit has an open pull request: $pr."
    elif [ -n "$pr" ]; then saved_note="$saved_note An earlier fix merged in $pr$into."
    elif [ -n "$unread" ]; then saved_note="$saved_note Its pull requests couldn't be read."; fi
    saved_say=$saved_note
    if [ -n "$other" ] && [ "$other" != "$pr" ]; then
      saved_note="$saved_note Look at $other too: it's open and $how this issue."
      saved_say="$saved_say Look at $other too: it's open and $how #$n."
    fi
    return 0
  fi
  if [ "$pr_state" = open ] && [ -n "$hold" ]; then
    saved_note="The work is already in $pr, but it's held: read $at first."
    saved_say="#$n already has a pull request, $pr, but it's blocked or waiting: read $at. Settle that first, then carry on there, and don't build it again."
  elif [ "$pr_state" = open ]; then
    saved_note="The work is already in $pr."
    saved_say="#$n already has a pull request: $pr. Carry on there, and don't build it again."
  elif [ -n "$pr" ]; then
    saved_note="An earlier fix merged in $pr$into."
    saved_say="An earlier fix for #$n merged in $pr$into, and the issue is still open. Check what's still wrong before you build."
    first=$other
  elif [ -n "$hold" ]; then
    saved_note="There is saved work, but it's held: read $at before you use it."
    saved_say="#$n has saved work, but it's blocked or waiting: read $at. Settle that first, then carry on from its commit instead of building it again: $use${other:+.}"
    first=$other
  elif [ -n "$unread" ]; then
    saved_note="There is finished work: read $at before you build."
    saved_say="#$n has finished work, $link, but its pull requests couldn't be read. Read $at and look on that commit's page for one before you build or open anything."
    first=$other
  elif [ -n "$other" ] && [ "$how" != mentions ]; then
    saved_note="$other is open and says it fixes this. Another build is saved: $at ($link)."
    saved_say="#$n already has an open pull request that says it fixes it: $other. Look there first, and don't open another. A commit that isn't in it is saved too, $link: read $at for what it has."
  else
    saved_note="It's already built: read $at for what's left, then open the pull request with $link."
    saved_say="#$n is already built: $link is ready for review. Read $at for what's left, then open the pull request from that commit, and don't build it again: $use"
    # A copy committed again has another commit, so an open pull request that mentions the issue may have this work.
    if [ -n "$other" ]; then
      saved_note="Look at $other first: it's open and mentions this issue. If it doesn't have this work: it's already built, so read $at for what's left, then open the pull request with $link."
      saved_say="$saved_say. Look at $other first: it's open and mentions #$n. If it already has this work, carry on there."
    fi
  fi
  if [ -n "$first" ]; then
    saved_note="$saved_note Look at $first first: it's open and $how this issue."
    saved_say="$saved_say Look at $first first: it's open and $how #$n."
  fi
}

# Posts comment $3 on issue $2 and sets posted, its link. $4 says what isn't done if GitHub refuses it.
issue_comment() {
  if ! posted=$(run gh api --method POST "repos/$1/issues/$2/comments" --jq .html_url -f body="$3"); then say "GitHub refused the comment on #$2, so $4."; exit 1; fi
}

# Assigns this session's gh user, user_login, to issue $2. GitHub answers with success when it ignores an assignee, so the
# answer is kept for say_assigned. A token that belongs to no user, such as GitHub Actions', has nobody to assign.
user_login="" assign_got=""
read_user() { user_login=$(gh api user --jq .login 2>/dev/null) || user_login=""; }
assign_user() {
  assign_got=""
  [ -n "$user_login" ] || return 0
  assign_got=$(gh api --method POST "repos/$1/issues/$2/assignees" -f "assignees[]=$user_login" --jq '[.assignees[].login] | join(",")') || assign_got=""
}
# Says whether assign_user assigned issue $1, and that $2 finishes it if not. The claim is already posted, so if GitHub refused, the claim stands.
say_assigned() {
  if [ -z "$user_login" ]; then say "#$1 is claimed. It isn't assigned, because GitHub gave no user for this token."; return 0; fi
  case ",$assign_got," in
    *",$user_login,"*) say "assigned #$1 to $user_login." ;;
    *) say "#$1 is claimed, but GitHub didn't assign it to $user_login. Run ${2:-the same command again} to finish."; exit 1 ;;
  esac
}

# Posts session $3's claim, comment $4, on issue $2, assigns the issue and stops this run unless the claim stands. $5 says
# what isn't done if GitHub refuses the comment, and $6 who was assigned before.
#
# The assignment is the very next call after the comment. Reading the claim back can take a minute on a busy machine, and a
# run cut off in it left an issue claimed that looked free to everyone who searches for one (ourostack/desk#3843).
post_claim() {
  local name=$1 n=$2 session=$3
  if [ "$dry" = 1 ]; then
    issue_comment "$name" "$n" "$4" "$5"
    run gh api --method POST "repos/$name/issues/$n/assignees" -f "assignees[]=@me"
    return 0
  fi
  read_user
  issue_comment "$name" "$n" "$4" "$5"
  assign_user "$name" "$n"
  confirm_claim "$name" "$n" "$session" "$6"
}

# Takes an issue over from its live claimant. The comment carries the new session's marker, so the issue is claimed by it.
take_over_issue() {
  local name=$1 n=$2 session=$3 from=$4 reason=$5 assigned=$6 gap=$'\n\n'
  post_claim "$name" "$n" "$session" "$(printf 'Taken over by %s from %s: %s%s\n\n<!-- ouro-claim: %s -->' "$session" "$from" "$reason" "${saved_note:+$gap$saved_note}" "$session")" "it was not taken over" "$assigned"
  if [ "$dry" = 1 ]; then say "dry run: #$n would be taken over from $from."; return 0; fi
  say "took #$n over from $from."
}

# Every hold on pull request $1, oldest first, as "on <comment id> <its first line>", then those that ended, as "off ...".
# A hold is a "Waiting on ..." comment by somebody with write access. A "No longer waiting ..." one ends the hold its marker
# names (<!-- ouro-hold-ended: id -->), or the only one standing when it names none and no end before it did. A quoted line is neither. The PR clock's standingWaits reads them the same
# way. A failed read is said and fails, since what it missed may be a hold.
holds() {
  local found
  # shellcheck disable=SC2016 # jq variables, not shell ones
  if ! found=$(gh pr view "$1" --json comments --jq '
    [.comments[] | select((.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR")) or .author.login == "arimendelow")
     | {id: (.url | split("-") | last), body, said: (.body | split("\n")[0] | gsub("[*]{2}|^[\\s_*]+|\\s+$"; ""))}]
    | reduce .[] as $c ({on: [], off: [], named: false};
        if ($c.said | test("^waiting on"; "i")) then .on += [$c]
        elif ($c.said | test("^no longer waiting( on|:|$)"; "i")) then
          [$c.body | capture("<!-- ouro-hold-ended: (?<id>[0-9]+) -->").id][0] as $end
          | ($end // (if (.on | length) == 1 and (.named | not) then .on[0].id else null end)) as $id
          | .named = (.named or $end != null) | .off += [.on[] | select(.id == $id)] | .on |= map(select(.id != $id))
        else . end)
    | (.on[] | "on \(.id) \(.said)"), (.off[] | "off \(.id) \(.said)")' 2>/dev/null); then
    say "could not read the comments on $1, so a hold on it can't be seen. Try again."
    return 1
  fi
  printf '%s' "$found"
}
standing() { sed -n 's/^on //p' <<<"$1"; }

# Says what pull request $1 still waits on ($2, from standing), and how to end each.
say_holds() {
  local id text
  say "It merges once everything it waits on has ended:"
  while read -r id text; do
    say "- $text"
    say "  When that has ended, run: gh ouro-pr merge $1 --hold $id --done-waiting \"<what came of it>\""
  done <<<"$2"
}

# Match an explicit hold on this PR, not ordinary uses of "wait" or quoted examples. It reads a sentence at a time, because a
# description wraps its lines and explains other holds beside its own.
description_waits() {
  awk '
    function read_block(  n, i, s, part) {
      gsub(/<!--[^>]*-->/, " ", block)
      if (block ~ /auto[- ]merge (is|stays) (off|disabled)[.,;] .*goes (back )?on (once|when|after)/) found = 1
      n = split(block, part, /[.!?]["_)]*[ \t]+/)
      for (i = 1; i <= n; i++) {
        s = part[i]; sub(/^[ \t_"(]+/, "", s)
        if (s ~ /^(fix|fixes|fixed|when|if) /) continue
        if (s ~ /auto[- ]merge:? ((stays?|will stay|is|remains?|left|kept|is left|is kept) )?(off|disabled|not (enabled|on)).*(until|pending|goes (back )?on (once|when|after))/ ||
            s ~ /^(please |so )?(keep|leave) auto[- ]merge (off|disabled)/ ||
            s ~ /(^|[^a-z])(this|it|this (pr|pull request|change)|the (pr|pull request)) (can.t|cannot|won.t|must not|mustn.t|should not|shouldn.t) (merge|be merged)( or [a-z]+)? (yet|until|before)/ ||
            s ~ /(^|[:;-] )(please )?(don.t|do not|never|not to) merge( or [a-z]+)?( it| this| this (pr|pull request)| the (pr|pull request))? (yet|until|before)/ ||
            s ~ /(^|[^a-z])this (pr|pull request) (waits|is waiting|is on hold|stays on hold|is blocked on|is held)([, .]|$)/ ||
            s ~ /(^|[^a-z])the (pr|pull request) (is|stays) on hold([, .]|$)/ ||
            s ~ /(^|[^a-z])this (waits|is waiting)([, ]).*(unmerged|before (it |we |the )?merg|to merge)/ ||
            s ~ /^(waiting (on|for) .*(because|until|merge)|on hold (until|for|because) )/ ||
            s ~ /(pr|pull request).*wait(ing|s)? for.*before (it |we |the )?merge/) found = 1
      }
      block = ""
    }
    { gsub(/\r/, ""); gsub(/’/, "\047") }
    /^[ \t]*(```|~~~)/ { read_block(); fence = !fence; next }
    fence { next }
    /^[ \t]*>/ { read_block(); next }
    /<details([ >]|$)/ { read_block(); details = 1 }
    details { if (/<\/details>/) details = 0; next }
    /<!--/ && !/-->/ { comment = 1; next }
    comment { if (/-->/) comment = 0; next }
    {
      line = tolower($0)
      if (line ~ /^[ \t]*$/ || line ~ /^[ \t]*([-+*#]+|[0-9]+[.])[ \t]/) read_block()
      sub(/^[ \t]*([-+*#]+|[0-9]+[.])[ \t]+(\[[ x]\][ \t]*)?/, "", line)
      gsub(/[*]/, "", line)
      block = block (block == "" ? "" : " ") line
    }
    END { read_block(); exit !found }
  '
}

# Says what to do about a description that waits, on pull request $1 with holds $2 (from holds), none of them standing.
say_description_wait() {
  local url=$1
  if grep -q '^off ' <<<"$2"; then
    say "Its wait has ended, and its description still seems to say that it waits. If nothing holds it now, take that out."
    return 0
  fi
  say "This description seems to say the pull request waits, and no Waiting on comment stands. If it does wait, record it so someone can end it: gh ouro-pr wait $url \"<what>, because <why>\""
  say "If it needs a release after the merge, merge and keep the issue open instead."
  say "If the merge queue runs the awaited test and a required check enforces it, queue the pull request instead of waiting for a separate run."
}

merge_status() {
  local url repo number info state queue position enqueued auto held waits id text elapsed behind
  url=$(gh pr view "$1" --json url --jq .url) || { say "could not read the pull request."; return 1; }
  repo=${url#https://github.com/}; number=${repo##*/}; repo=${repo%/pull/*}
  # Like watch.sh, a queue entry takes precedence over autoMergeRequest, which GitHub clears on enqueue.
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  if ! info=$(gh api graphql -f owner="${repo%%/*}" -f repo="${repo#*/}" -F number="$number" -f query='
    query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
      state isInMergeQueue mergeQueueEntry{position enqueuedAt mergeQueue{entries(first:1){totalCount}}} autoMergeRequest{enabledAt}
    }}}' --jq '.data.repository.pullRequest' 2>/dev/null); then
    say "could not read merge status for $url. Try again."
    return 1
  fi
  if ! jq -e 'type == "object" and (.state | IN("OPEN","CLOSED","MERGED")) and (.isInMergeQueue | type == "boolean") and has("mergeQueueEntry") and has("autoMergeRequest")' <<<"$info" >/dev/null; then
    say "could not read merge status for $url. Try again."
    return 1
  fi
  state=$(jq -r '.state' <<<"$info")
  case $state in
    MERGED) say "$url has merged."; return 0 ;;
    CLOSED) say "$url closed without merging."; return 0 ;;
  esac
  held=$(holds "$url") || return 1
  waits=$(standing "$held")
  queue=$(jq -r '(.isInMergeQueue or .mergeQueueEntry != null)' <<<"$info")
  auto=$(jq -r '.autoMergeRequest != null' <<<"$info")
  if [ "$queue" = true ]; then
    position=$(jq -r '.mergeQueueEntry.position // "unknown"' <<<"$info")
    enqueued=$(jq -r '.mergeQueueEntry.enqueuedAt // "unknown"' <<<"$info")
    say "$url is in the merge queue: position $position, since $enqueued."
    elapsed=$(jq -r --argjson now "$(now_epoch)" '(try (.mergeQueueEntry.enqueuedAt | fromdateiso8601) catch ($now + 1)) as $start |
      if $start <= $now then (($now - $start) / 60 | floor) else "an unknown number of" end' <<<"$info")
    behind=$(jq -r '((.mergeQueueEntry.mergeQueue.entries.totalCount // 0) - (.mergeQueueEntry.position // 1)) as $behind |
      if $behind >= 0 then $behind else "an unknown number" end' <<<"$info")
    say "It has waited $elapsed minutes, and $behind are behind it now. Taken out, it goes to the back."
    say "Something to add? If it is right as it is, leave it queued and put the rest in a second pull request. If that needs this change or touches the same lines, publish it once this has merged (gh ouro-pr --help says how)."
    say "If it is wrong or would hurt someone, take it out: gh ouro-pr wait $url \"<the fix>, because <why>\""
  elif [ "$auto" = true ]; then
    say "$url is set to merge once green."
  elif [ -z "$waits" ]; then
    say "$url has nothing set to merge it."
  fi
  if [ -n "$waits" ]; then
    say "It has a standing wait:"
    while read -r id text; do say "- $text"; done <<<"$waits"
  fi
}

# gh ouro-pr wait <pr> "<what>, because <why>". With --hold, it rewrites that wait instead of adding one.
do_wait() {
  local url held
  if ! printf '%s\n' "$2" | grep -iE '[^[:space:]].*because[[:space:]]+[^[:space:]]' >/dev/null; then
    say "say what it waits on and why: gh ouro-pr wait $1 \"<what>, because <why>\""; exit 2
  fi
  url=$(gh pr view "$1" ${repo_args[@]+"${repo_args[@]}"} --json url --jq .url)
  GH_REPO=${url#https://github.com/}; GH_REPO=${GH_REPO%/pull/*}; export GH_REPO
  if [ -n "$hold" ]; then
    held=$(holds "$url") || exit 1
    grep -q "^on $hold " <<<"$held" || { say "comment $hold is no standing wait on $url, so nothing was changed."; exit 1; }
  fi
  post_wait "$url" "$2"
}
# $1 (epoch seconds) as the minute a "Look again by:" line gives.
utc_minute() { date -u -d "@$1" +%Y-%m-%dT%H:%MZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%MZ; }
# Takes $1 out of the merge queue if it is in one: turning auto-merge off leaves it there, and it would still merge.
stop_merging() {
  local url=$1 info id tried=0
  # Auto-merge first: with it on, a pull request can join the queue right after the look below. This fails when it was off
  # already, and GitHub ignores it for one that's queued.
  run gh pr merge --disable-auto "$url" >/dev/null 2>&1 || true
  [ "$dry" = 0 ] || return 0
  while :; do
    # shellcheck disable=SC2016 # GraphQL variables, not shell ones
    info=$(gh api graphql -f url="$url" -f query='query($url:URI!){resource(url:$url){... on PullRequest{id state isInMergeQueue autoMergeRequest{enabledAt}}}}' \
      --jq '.data.resource | if .state == "MERGED" then "merged" elif .isInMergeQueue then "queued \(.id)" elif .autoMergeRequest then "auto" elif .isInMergeQueue == false then "off" else "unknown" end' 2>/dev/null) || info=unknown
    case $info in
      off)
        [ "$tried" = 0 ] || say "It is out of the merge queue."
        return 0 ;;
      merged)
        say "$url HAS ALREADY MERGED, so it can't wait. If it's wrong, fix or revert it in a new pull request now."
        return 2 ;;
      auto)
        say "AUTO-MERGE IS STILL ON, so it can merge: GitHub refused to turn it off. Run gh ouro-pr wait again, or choose Disable auto-merge on $url"
        return 1 ;;
      queued\ *)
        if [ "$tried" = 1 ]; then
          say "It is STILL IN THE MERGE QUEUE and can merge: GitHub refused to take it out. Run gh ouro-pr wait again, or choose Remove from queue on $url"
          return 1
        fi
        id=${info#queued }
        # shellcheck disable=SC2016
        gh api graphql -f id="$id" -f query='mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}' >/dev/null || true
        tried=1 ;;
      *)
        say "COULD NOT SEE whether it is set to merge or in a merge queue, so it may still merge. Look: gh ouro-pr status $url"
        return 1 ;;
    esac
  done
}
post_wait() {
  local url=$1 text=$2 body given="" deadline="" first rest="" lines="" repo posted id=$hold stopped=0
  local again='[*_`]*look again by[*_`]*:?[*_`[:space:]]*' marker='^[[:space:]]*([-+*][[:space:]]+)?'
  local time='[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)? ?(Z|UTC|[+]00:00)[*_`]*'
  # A wait written again from its own comment brings that comment's first words and last lines with it.
  text=$(printf '%s\n' "$text" | sed -E -e '/^Once that has happened, or if nobody is on it any more/d' -e '/^To set a new time or change what it says:/d')
  # Programs read the time from a line of its own. One written that way is the one meant; in a sentence, it's the last, since a
  # wait that is set again often names the time that passed first.
  given=$(printf '%s\n' "$text" | grep -iE "$marker$again$time" | tail -n 1 | grep -oiE "$again$time" | head -n 1 || true)
  [ -n "$given" ] || given=$(printf '%s\n' "$text" | grep -oiE "$again$time" | tail -n 1 || true)
  if [ -n "$given" ]; then
    given=$(sed -E 's/.*([0-9]{4}-[0-9]{2}-[0-9]{2})[Tt ]([0-9]{2}:[0-9]{2}).*/\1T\2Z/' <<<"$given")
    deadline=$(date -u -d "$given" +%Y-%m-%dT%H:%MZ 2>/dev/null || date -u -j -f '%Y-%m-%dT%H:%MZ' "$given" +%Y-%m-%dT%H:%MZ 2>/dev/null || true)
  fi
  if [ -z "$given" ] || [ "$deadline" != "$given" ]; then
    deadline=$(utc_minute "$(($(now_epoch) + 3600))")
    say "No valid review time was given; set Look again by: $deadline."
    ! grep -qi 'look again by' <<<"$text" || say "Its time could not be read. Write it like this: Look again by: $deadline"
  elif [[ "$deadline" < "$(utc_minute "$(now_epoch)")" ]]; then
    say "$deadline has passed, so set a later time."
  fi
  # The time leaves the text where it starts a line or is a sentence of its own at the end of one. Inside a sentence it stays, with the words around it.
  text=$(printf '%s\n' "$text" | sed -E -e "s/$marker$again$time[.,;]*[[:space:]]*//I" -e "s/([.;])[[:space:]]+$again$time[.]?[[:space:]]*$/\1/I" |
    sed '/[^[:space:]]/,$!d' | sed -E -e "1s/$marker//" -e '1s/^[*_]*waiting on[*_]*[[:space:]]+//I' -e '1s/^[*_]*what ends the wait[*_]*:[*_]*[[:space:]]*//I')
  first=${text%%$'\n'*}
  if [[ "$text" == *$'\n'* ]]; then rest=$(sed '/[^[:space:]]/,$!d' <<<"${text#*$'\n'}"); fi
  # The writer's own lines for these stay where they are, however many there are.
  grep -qiE 'what ends the wait[*_`]*:' <<<"$text" || lines="What ends the wait: $first"$'\n'
  grep -qiE 'who looks[*_`]*:' <<<"$text" || lines+="Who looks: anyone who finds it due; start what it needs, end the wait, or set a new time and say what changed."$'\n'
  # shellcheck disable=SC2016 # the backticks are Markdown
  body=$(printf 'Waiting on %s\n\nLook again by: %s\n%s%s\n\nOnce that has happened, or if nobody is on it any more%s, anyone can end the wait: `gh ouro-pr merge %s --done-waiting "<what came of it>"`\nTo set a new time or change what it says: `gh ouro-pr wait %s "<all of it again>" --hold <the link of this comment>`' \
    "$first" "$deadline" "$lines" "$rest" "${session:+ (it was $session)}" "$url" "$url")
  # Before the comment, which GitHub may refuse: a change that would hurt someone must not merge meanwhile.
  stop_merging "$url" || stopped=$?
  [ "$stopped" != 2 ] || return 1
  if [ -n "$hold" ]; then
    repo=${url#https://github.com/}
    run gh api --method PATCH "repos/${repo%/pull/*}/issues/comments/$hold" --jq .html_url -f body="$body"
  else
    posted=$(run gh pr comment "$url" --body "$body")
    printf '%s\n' "$posted"
    id=$(sed -nE 's/.*#issuecomment-([0-9]+).*/\1/p' <<<"$posted" | head -n 1)
  fi
  if [ "$dry" = 1 ]; then
    say "This was a dry run, so $url doesn't wait on anything yet."
  elif [ "$stopped" = 0 ]; then
    say "$url now waits on ${first%.}. Auto-merge is off, and gh ouro-pr merge refuses until it ends."
  else
    say "The wait on ${first%.} is written on $url, but GITHUB CAN STILL MERGE IT, as said above."
  fi
  if ! grep -qiE 'who (starts|runs)|(starts|runs) (it|the|this|that) |(starts|runs) (it|this|that)([.,;]|$)|will (start|run) |(started|run) by [^[:space:]]|runner:' <<<"$text"; then
    say "Say who starts it, so a later reader knows who will."
  fi
  # A wait for a person has no command, and the reason after "because" may name one without waiting for them.
  # shellcheck disable=SC2016 # the backticks are Markdown
  if ! sed -E 's/because.*//I' <<<"$first" | grep -qiE '(^|[^[:alnum:]_])(reader|reviewer|review|answer|reply|decision|somebody|someone|person)([^[:alnum:]_]|$)' &&
    ! { grep -qiE 'command:[[:space:]]*[^[:space:]]' <<<"$text" || grep -oE '`[^`]+`' <<<"$text" | grep -E '[[:space:]]|^`[.]?/' >/dev/null; }; then
    say "Add the command to run, if there is one."
  fi
  say "To change the time or add to it, run this, which rewrites the wait instead of adding one: gh ouro-pr wait $url \"<all of it again>\" --hold ${id:-<the link of the comment>}"
  if printf '%s\n' "$text" | grep -qiE '(^|[^[:alnum:]_])(tests?|checks?|runs?|ci)([^[:alnum:]_]|$)'; then
    say "If the merge queue runs this test and a required check enforces it, queue the pull request instead of waiting for a separate run."
  fi
  say "Keep this wait if it can end before the merge, such as a test of a build of this branch. If it needs a release made after the merge, it can never end. Then write \"Relates to #n\" in the description, not \"Fixes #n\", say on that issue what to try, and run: gh ouro-pr merge $url --done-waiting \"it needs a release, so the issue stays open for that\""
  [ "$stopped" = 0 ]
}

# Records another session's live or uncertain claim on an issue this pull request mentions. Publishing is not blocked;
# the target is kept in the pull request body so a retry can still notify the original claimant after a takeover/release.
claim_notice_targets=()
closure_review_keys=()
unsafe_closers=0
add_claim_notice_target() {
  local record=$1 prior
  for prior in "${claim_notice_targets[@]+"${claim_notice_targets[@]}"}"; do
    [ "$prior" != "$record" ] || return 0
  done
  claim_notice_targets+=("$record")
}

notice_target_marker() {
  printf '<!-- ouro-claim-notice-target: %s -->' "$1"
}

# Refuses no publish if an issue or its comments cannot be read. A live/unknown claim is reported and queued for notice.
check_claims() {
  local name=$1 session=$2 body=$3 now n issue_state assigned events status claim_state who since url last
  now=$(now_epoch)
  for n in $(closing_issues "$name" <"$body"); do
    if ! issue_state=$(gh api "repos/$name/issues/$n" --jq '.state + "|" + ([.assignees[].login] | join(","))' 2>/dev/null); then
      say "could not read #$n, so its claim is not checked."
      continue
    fi
    assigned=${issue_state#*|}
    [ "${issue_state%%|*}" = open ] || continue
    if ! events=$(issue_events "$name" "$n"); then
      say "could not read #$n's comments, so its claim is not checked."
      continue
    fi
    status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
    [ -n "$status" ] || continue
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ "$who" = "$session" ]; then continue; fi
    if [ "$claim_state" = lapsed ]; then
      say "the claim on #$n by $who lapsed (no activity since $last)."
      continue
    fi
    add_claim_notice_target "$n|$who|$since|$last|$url"
    if [ "$claim_state" = unknown ]; then
      say "$who claimed #$n at $since; last activity was $last, but the open PR pushes could not be read. Publishing anyway; ask them if this is the same work."
    else
      say "#$n is claimed by $who since $since (last activity: $last; $url). Publishing anyway; coordinate with them if this is the same work."
    fi
    if [ "$take_over_set" = 1 ]; then
      take_over_issue "$name" "$n" "$session" "$who" "$take_over" "$assigned"
      # In its own shell: a refused assignment is said, and the pull request still goes out.
      [ "$dry" = 1 ] || (say_assigned "$n" "gh ouro-pr claim https://github.com/$name/issues/$n --as $session") || true
    fi
  done
}

# Add retry metadata to the PR body. It is hidden from the rendered description, but preserves the original notice target
# if the issue claim changes after an ambiguous or failed notification.
save_notice_targets() {
  local body=$1 record marker added=0 saved=$1
  for record in "${claim_notice_targets[@]+"${claim_notice_targets[@]}"}"; do
    marker=$(notice_target_marker "$record")
    grep -qF -- "$marker" "$saved" && continue
    if [ "$added" = 0 ]; then
      saved=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
      cp "$body" "$saved" || return 1
    fi
    printf '\n\n%s\n' "$marker" >>"$saved"
    added=1
  done
  notice_body_file=$saved
  return 0
}

load_notice_targets() {
  local repo=$1 body=$2 marker record
  while IFS= read -r marker; do
    record=${marker#'<!-- ouro-claim-notice-target: '}
    record=${record%' -->'}
    valid_notice_target "$repo" "$record" && add_claim_notice_target "$record"
  done < <(grep -oE '<!-- ouro-claim-notice-target: [^>]+ -->' "$body" || true)
}

valid_notice_target() {
  local repo=$1 record=$2 claim_repo number claim_number
  [[ $record =~ ^([0-9]+)\|([A-Za-z0-9._-]+)\|([^|[:space:]]+)\|([^|[:space:]]+)\|https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([0-9]+)(#issuecomment-[0-9]+)?$ ]] || return 1
  number=${BASH_REMATCH[1]}
  claim_repo=$(printf '%s' "${BASH_REMATCH[5]}" | tr '[:upper:]' '[:lower:]')
  claim_number=${BASH_REMATCH[6]}
  [ "$claim_repo" = "$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')" ] && [ "$claim_number" = "$number" ]
}

# Existing PR descriptions are never edited on retry. A PR conversation comment is the outbox for newly discovered targets.
persist_notice_targets_on_pr() {
  local repo=$1 pr_url=$2 body=$3 number comments record marker body_marker found saved login
  number=${pr_url##*/}
  login=$(gh api user --jq .login) || return 1
  comments=$(gh api --paginate --slurp "repos/$repo/issues/$number/comments?per_page=100") || return 1
  jq -e 'type == "array" and all(.[]; type == "array" and all(.[]; (.body | type == "string") and (.user.login | type == "string")))' <<<"$comments" >/dev/null || return 1
  saved=$(jq -r --arg login "$login" '[add[] | select(.user.login == $login) | .body // "" | scan("<!-- ouro-pr-claim-notice-target: ([^>]+) -->")] | flatten[]' <<<"$comments") || return 1
  while IFS= read -r record; do
    [ -n "$record" ] && valid_notice_target "$repo" "$record" && add_claim_notice_target "$record"
  done <<<"$saved"
  for record in "${claim_notice_targets[@]+"${claim_notice_targets[@]}"}"; do
    valid_notice_target "$repo" "$record" || continue
    body_marker=$(notice_target_marker "$record")
    grep -qF -- "$body_marker" "$body" && continue
    marker="<!-- ouro-pr-claim-notice-target: $record -->"
    found=$(jq -r --arg marker "$marker" --arg login "$login" 'if any(add[]; .user.login == $login and (.body | contains($marker))) then "yes" else "no" end' <<<"$comments") || return 1
    if [ "$found" != yes ]; then
      if ! gh api --method POST "repos/$repo/issues/$number/comments" -f "body=$marker" >/dev/null; then
        comments=$(gh api --paginate --slurp "repos/$repo/issues/$number/comments?per_page=100") || return 1
        found=$(jq -r --arg marker "$marker" --arg login "$login" 'if any(add[]; .user.login == $login and (.body | contains($marker))) then "yes" else "no" end' <<<"$comments") || return 1
        [ "$found" = yes ] || return 1
      fi
    fi
  done
  return 0
}

# Return success only when GitHub confirms this exact URL is an open PR for the current repository, base and branch.
verify_publish_pr() {
  local candidate=$1 info actual_url state actual_base actual_head actual_head_repo actual_base_repo
  info=$(gh pr view "$candidate" --json url,state,baseRefName,headRefName,headRepository,baseRepository \
    --jq '[.url,.state,.baseRefName,.headRefName,.headRepository.nameWithOwner,.baseRepository.nameWithOwner] | @tsv') || return 1
  IFS=$'\t' read -r actual_url state actual_base actual_head actual_head_repo actual_base_repo <<<"$info"
  [ "$actual_url" = "$candidate" ] &&
    [[ $actual_url == "https://github.com/$name/pull/"[0-9]* ]] &&
    [[ $actual_url =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$ ]] &&
    [ "$state" = OPEN ] && [ "$actual_base" = "$base" ] && [ "$actual_head" = "$branch" ] &&
    [ "$actual_head_repo" = "$origin_name" ] && [ "$actual_base_repo" = "$name" ]
}

disable_auto_merge() {
  local pr_url=$1 enabled after
  enabled=$(gh pr view "$pr_url" --json autoMergeRequest --jq '.autoMergeRequest != null') || return 1
  [ "$enabled" = true ] || return 0
  gh pr merge --disable-auto "$pr_url" >/dev/null || return 1
  after=$(gh pr view "$pr_url" --json autoMergeRequest --jq '.autoMergeRequest != null') || return 1
  [ "$after" = false ]
}

# An unsafe issue closer must not bypass the publish gate through `gh ouro-pr merge` or a checkless merge.
closure_review_pending() {
  local pr_url=$1 repo=$2 number title body commits refs marker key ref candidate
  local saved_keys=()
  number=${pr_url##*/}
  title=$(gh pr view "$pr_url" --json title --jq .title) || return 2
  body=$(gh pr view "$pr_url" --json body --jq '.body // ""') || return 2
  while IFS= read -r marker; do
    key=${marker#'<!-- ouro-pr-closure-review: '}
    key=${key%' -->'}
    [[ $key =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+$ ]] && saved_keys+=("$key")
  done < <(grep -oE '<!-- ouro-pr-closure-review: [^>]+ -->' <<<"$body" || true)
  [ "${#saved_keys[@]}" -gt 0 ] || return 0
  commits=$(gh api --paginate --slurp "repos/$repo/pulls/$number/commits?per_page=100") || return 2
  commits=$(jq -er 'if type == "array" and all(.[]; type == "array" and all(.[]; (.commit.message | type == "string")))
    then [add[] | .commit.message] | join("\n") else error("incomplete commits") end' <<<"$commits") || return 2
  refs=$({ printf '%s\n' "$title"; printf '%s\n' "$body"; printf '%s\n' "$commits"; } | closing_references)
  for key in "${saved_keys[@]}"; do
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      candidate=$(issue_key "$repo" "$ref") || continue
      [ "$candidate" != "$key" ] || { printf '%s\n' "$key"; return 1; }
    done <<<"$refs"
  done
  return 0
}

# Read-before-post makes normal retries idempotent; it cannot make two simultaneous publishers atomic.
notice_is_on_issue() {
  local repo=$1 number=$2 marker comments login
  marker=$3
  login=$(gh api user --jq .login) || return 2
  comments=$(gh api --paginate --slurp "repos/$repo/issues/$number/comments?per_page=100") || return 2
  jq -er --arg marker "$marker" --arg login "$login" '
    if type != "array" or (all(.[]; type == "array") | not) then error("incomplete comments")
    else if any(add[]; .user.login == $login and ((.body // "") | contains($marker))) then "yes" else "no" end end' <<<"$comments"
}

notify_claim_targets() {
  local pr_url=$1 record number target since last claim_url marker found message posted
  [ "$dry" != 1 ] || return 0
  for record in "${claim_notice_targets[@]+"${claim_notice_targets[@]}"}"; do
    IFS='|' read -r number target since last claim_url <<<"$record"
    marker="<!-- ouro-claim-published: $pr_url -->"
    if found=$(notice_is_on_issue "$name" "$number" "$marker"); then
      if [ "$found" = yes ]; then
        say "the notice for $pr_url is already on #$number; not posting it twice."
        continue
      fi
    else
      say "couldn't read #$number's comments to check for an earlier notice; the PR is published, but no notice was posted. Rerun gh ouro-pr to retry."
      continue
    fi
    message="Published while $target's claim stood (claimed since $since; last activity $last; claim: $claim_url). Pull request: $pr_url"$'\n\n'"$marker"
    if gh api --method POST "repos/$name/issues/$number/comments" -f "body=$message" >/dev/null; then
      say "notified $target on #$number with the verified pull request link $pr_url."
    elif found=$(notice_is_on_issue "$name" "$number" "$marker") && [ "$found" = yes ]; then
      say "GitHub's response to the notice was unclear, but its marker is on #$number; not posting it again."
    else
      say "couldn't confirm the notice on #$number. The PR is published; rerun gh ouro-pr to retry. Concurrent publishes can race the read-before-post check."
    fi
  done
}

# Find issue closers using the shared parser. PR listing is bounded to one complete list per target repository; we do not
# fetch commits from every open PR. When that leaves a meaningful uncertainty, publication continues without auto-merge.
add_closure_review_markers() {
  local body=$1 key marker saved=$1 added=0
  for key in "${closure_review_keys[@]+"${closure_review_keys[@]}"}"; do
    marker="<!-- ouro-pr-closure-review: $key -->"
    grep -qF -- "$marker" "$saved" && continue
    if [ "$added" = 0 ]; then
      saved=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
      cp "$body" "$saved" || return 1
    fi
    printf '\n\n%s\n' "$marker" >>"$saved"
    added=1
  done
  protected_body_file=$saved
}

load_closure_review_markers() {
  local body=$1 marker key
  while IFS= read -r marker; do
    key=${marker#'<!-- ouro-pr-closure-review: '}
    key=${key%' -->'}
    [[ $key =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+$ ]] || continue
    closure_review_keys+=("$key")
  done < <(grep -oE '<!-- ouro-pr-closure-review: [^>]+ -->' "$body" || true)
}

protect_issue_writers() {
  local name=$1 branch=$2 title=$3 body=$4 range=$5
  local title_refs body_refs commit_refs ref key target_repo open_prs count pr url text refs key_candidate body_key
  local target_keys="" conflict_keys="" conflict_urls="" uncertain_keys="" issue_list body_to_relate="" repos i
  title_refs=$(closing_references <<<"$title")
  body_refs=$(closing_references <"$body")
  commit_refs=$(git log --format=%B "$range" | closing_references)
  issue_list=$({ printf '%s\n' "$title_refs" "$body_refs" "$commit_refs"; } | while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    issue_key "$name" "$ref" || continue
  done | sort -u)
  [ -n "$issue_list" ] || return 0

  while IFS= read -r key; do
    [ -n "$key" ] || continue
    target_repo=${key%%#*}
    target_keys+="${target_repo}|$key"$'\n'
  done <<<"$issue_list"

  repos=$(printf '%s\n' "$target_keys" | cut -d'|' -f1 | sort -u)
  while IFS= read -r target_repo; do
    [ -n "$target_repo" ] || continue
    if ! open_prs=$(gh pr list --repo "$target_repo" --state open --limit 1000 --json number,url,headRefName,title,body 2>/dev/null); then
      while IFS='|' read -r _ key; do
        [ -n "$key" ] && [ "${key%%#*}" = "$target_repo" ] && uncertain_keys+="$key"$'\n'
      done <<<"$target_keys"
      say "couldn't read open pull requests in $target_repo while checking issue closers; these references need human review."
      continue
    fi
    if ! jq -e 'type == "array" and length < 1000 and all(.[]; (.number | type == "number" and . > 0) and
        (.url | type == "string" and test("^https://github[.]com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$")) and
        (.headRefName | type == "string") and (.title | type == "string") and
        ((.body == null) or (.body | type == "string")))' <<<"$open_prs" >/dev/null; then
      while IFS='|' read -r _ key; do
        [ -n "$key" ] && [ "${key%%#*}" = "$target_repo" ] && uncertain_keys+="$key"$'\n'
      done <<<"$target_keys"
      say "the open pull request list in $target_repo was malformed or may be truncated; these references need human review."
      continue
    fi
    count=$(jq 'length' <<<"$open_prs")
    if [ "$count" -gt 0 ]; then
      # The shared allowance makes a per-PR commit scan unsafe. If an open PR's title/body does not establish a
      # conflict, its immutable commit messages remain unknown.
      while IFS='|' read -r _ key; do
        [ -n "$key" ] && [ "${key%%#*}" = "$target_repo" ] && uncertain_keys+="$key"$'\n'
      done <<<"$target_keys"
      say "open PR commit messages in $target_repo were not individually scanned (to bound shared API calls)."
    fi
    for ((i=0; i<count; i++)); do
      pr=$(jq -c ".[$i]" <<<"$open_prs")
      url=$(jq -r '.url' <<<"$pr")
      text=$(jq -r '(.title // "") + "\n" + (.body // "")' <<<"$pr")
      refs=$(closing_references <<<"$text")
      while IFS= read -r ref; do
        [ -n "$ref" ] || continue
        key_candidate=$(issue_key "$target_repo" "$ref") || continue
        grep -qFx -- "$key_candidate" <<<"$issue_list" || continue
        conflict_keys+="$key_candidate"$'\n'
        conflict_urls+="$key_candidate|$url"$'\n'
      done <<<"$refs"
    done
  done <<<"$repos"

  conflict_keys=$(printf '%s' "$conflict_keys" | sort -u)
  local review_keys
  review_keys=$(printf '%s\n%s\n' "$conflict_keys" "$uncertain_keys" | sort -u)
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    for ref in $title_refs $commit_refs; do
      [ -n "$ref" ] || continue
      key_candidate=$(issue_key "$name" "$ref") || continue
      if [ "$key_candidate" = "$key" ]; then
        unsafe_closers=1
        closure_review_keys+=("$key")
        say "another closer may exist for $key, and this title or a commit message closes it. Publishing continues, but auto-merge will stay off; reword the title/commit before merging."
        break
      fi
    done
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      body_key=$(issue_key "$name" "$ref") || continue
      [ "$body_key" = "$key" ] && body_to_relate+="$ref"$'\n'
    done <<<"$body_refs"
  done <<<"$review_keys"

  [ -n "$body_to_relate" ] || return 0
  local relaxed reports
  relaxed=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
  relate_to "$(printf '%s\n' "$body_to_relate" | sort -u)" <"$body" >"$relaxed" || {
    unsafe_closers=1
    while IFS= read -r key; do [ -n "$key" ] && closure_review_keys+=("$key"); done <<<"$review_keys"
    say "couldn't safely rewrite a possibly conflicting body closer; publishing continues, but auto-merge will stay off."
    return 0
  }

  protected_body_file=$relaxed
  reports=$(printf '%s\n' "$conflict_urls" | sort -u | awk -F'|' '!seen[$1]++ {print $2 " also names " $1}')
  if [ -n "$conflict_urls" ]; then
    say "an open pull request $reports. This PR's body now uses \"Relates to\" for those issues; title and commit messages are left unchanged."
  else
    say "This PR's body now uses \"Relates to\" for issue references whose open pull requests could not be fully checked."
  fi
  say "This bounded check cannot see commit-only closers, PRs in unrelated repositories, or simultaneous publishes."
}

# gh ouro-pr claim <issue>: assigns this session's gh user and says so on the issue. A live claim by another session
# refuses, unless --take-over takes it over; a lapsed one is said and replaced. When two sessions claim together, the first wins
# and the second's claim is deleted.
# This session's own live claim is left alone, and its lapsed one, or one that may have, is renewed.
do_claim() {
  local name=$1 n=$2 session=$3 now issue_state assigned events status claim_state who since url last ends holder opening="Claimed by $session: building this now."
  [ -n "$session" ] || { say "claim needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  issue_state=$(gh api "repos/$name/issues/$n" --jq '.state + "|" + ([.assignees[].login] | join(","))') || { say "could not read #$n, so nothing was claimed."; exit 1; }
  assigned=${issue_state#*|}; issue_state=${issue_state%%|*}
  [ "$issue_state" = open ] || { say "#$n is $issue_state: nothing to claim."; exit 2; }
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was claimed."; exit 1; }
  find_saved_work "$name" "$n" "$events"
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  if [ -n "$take_over_from" ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ -z "$status" ]; then
      say "#$n has no claim; expected $take_over_from, so nothing was claimed."
      exit 1
    elif [ "$who" != "$take_over_from" ]; then
      say "#$n is claimed by $who since $since ($url), not $take_over_from; nothing was claimed."
      exit 1
    fi
  fi
  if [ -n "$status" ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ "$who|$claim_state" = "$session|live" ]; then
      ends=$(($(awk -F'|' -v at="$last" '$5 == at { e = $4 } END { print e }' <<<"$events") + claim_lapse_seconds))
      say "#$n is already claimed by $session, until $(utc_time "$ends") UTC. A push to its pull request makes that later."
      [ -z "$saved_say" ] || say "$saved_say"
      # An earlier run may have been cut off before it assigned.
      read_user
      case ",$assigned," in *",${user_login:-,},"*) return 0 ;; esac
      if [ "$dry" = 1 ]; then run gh api --method POST "repos/$name/issues/$n/assignees" -f "assignees[]=@me"; return 0; fi
      assign_user "$name" "$n"
      say_assigned "$n"
      return 0
    fi
    if [ "$who" = "$session" ]; then
      opening="Claim renewed by $session: still working on this."
      if [ "$claim_state" = lapsed ]; then say "your claim on #$n lapsed (no activity since $last), so claiming it again renews it."
      else say "your claim on #$n may have lapsed: its pull requests couldn't be read. Claiming it again renews it."; fi
    elif [ "$claim_state" = unknown ] && [ "$take_over_set" != 1 ]; then
      say "$who claimed #$n at $since ($url) and may still be on it, so nothing was claimed. Try again in a few minutes, or ask them."
      exit 1
    elif [ "$claim_state" = lapsed ]; then
      say "the claim on #$n by $who lapsed (no activity since $last)."
    elif [ "$take_over_set" = 1 ]; then
      take_over_issue "$name" "$n" "$session" "$who" "$take_over" "$assigned"
      [ -z "$saved_say" ] || say "$saved_say"
      [ "$dry" = 1 ] || say_assigned "$n"
      return 0
    else
      # An earlier run may have been cut off before it took its user off. The holder's has to be there too, or the issue would look free.
      if awk -F'|' -v session="$session" '$2 == session { if ($1 == "release") open = 0; else if ($1 == "claim" || $1 == "by") open = 1 } END { exit !open }' <<<"$events"; then
        read_user
        holder=$(claimant_user "$who" "$events")
        if [ -n "$user_login" ] && [ "$holder" != "$user_login" ] && [[ ",$assigned," = *",$user_login,"* && ",$assigned," = *",${holder:-,},"* ]]; then unassign_user "$name" "$n" "$session"; fi
      fi
      # Its comment goes last, because it's how a rerun knows there is a user to take off.
      drop_second_claims "$name" "$n" "$session" "$events"
      say "#$n is claimed by $who since $since ($url). Coordinate with that session, have it run gh ouro-pr release $n, or take the issue over with --take-over \"<reason>\"."
      exit 1
    fi
  fi
  # The claim first, so that whatever is refused after it, the issue is claimed.
  # It assigns even if the issue looked assigned before: another session's release may have unassigned it since.
  post_claim "$name" "$n" "$session" "$(printf '%s%s\n\n<!-- ouro-claim: %s -->' "$opening" "${saved_note:+ $saved_note}" "$session")" "nothing was claimed" "$assigned"
  [ -z "$saved_say" ] || say "$saved_say"
  if [ "$dry" = 1 ]; then say "dry run: nothing was posted on #$n."; return 0; fi
  say_assigned "$n"
  say "claimed #$n as $session. If you later take on more under it, hand part of it on or file a follow-up, comment on the issue who has that part, or that it is free."
}

# Reads what this folder, a clone of $1, shows of the work a session leaves behind. Sets left_note, for the release's comment, and
# left_unsaved when some of it is only here. Both stay empty when the folder can't tell: the default branch with nothing on
# it is often a shared clone, so it doesn't show that nothing was started.
left_note="" left_unsaved=""
find_left_work() {
  local name=$1 ref base="" branch place ahead unpushed newest dirty has="" gap=$'\n'
  left_note="" left_unsaved=""
  git rev-parse -q --verify HEAD >/dev/null 2>&1 || return 0
  for ref in "$(git symbolic-ref -q --short refs/remotes/origin/HEAD || true)" origin/main origin/master; do
    if [ -n "$ref" ] && git rev-parse -q --verify "refs/remotes/$ref" >/dev/null; then base=$ref; break; fi
  done
  [ -n "$base" ] || return 0
  branch=$(git symbolic-ref -q --short HEAD) || branch=""
  place="The folder it was released from${branch:+, on branch \`$branch\`,}"
  ahead=$(git rev-list HEAD --not "refs/remotes/$base") && unpushed=$(git rev-list HEAD --not --remotes=origin) || return 0
  dirty=$(git --no-optional-locks status --porcelain 2>/dev/null) || return 0
  # The newest commit of this branch's own that GitHub has.
  newest=$(grep -vxF -e "$unpushed" <<<"$ahead" || true); newest=${newest%%$'\n'*}
  [ -z "$newest" ] || has="$has$gap- pushed commits, up to https://github.com/$name/commit/$newest"
  if [ -n "$unpushed" ]; then has="$has$gap- commits that aren't on GitHub: $(printf '%s\n' "$unpushed" | wc -l | tr -d ' ')"; left_unsaved=1; fi
  if [ -n "$dirty" ]; then has="$has$gap- changed or new files that aren't committed"; left_unsaved=1; fi
  if [ -n "$has" ]; then left_note="$place has:$gap$has$gap${gap}Some of it may be for another issue."
  elif [ -n "$branch" ] && [ "$branch" != "${base#origin/}" ]; then left_note="$place has no commits or changes of its own."; fi
}

# A release's words on standard input, as its comment gives them: on one line, so nothing in them reads as a marker or a "Ready for
# review:" line. A time to look again comes after it, with its "Look again by:" at the start of a line, because programs read the
# time only there, and what the wait is for only from the words after it (#903). Those words are the rest of the time's paragraph,
# behind a label for the same reason as the one line; each of several times gets them all. A time with no words takes the paragraph
# before it, or else the one after it. Of two times on one line the last counts, as for a wait. One in quotes or a code fence is none.
release_words() {
  tr '\r' ' ' | sed 's/[[:space:]]*$//' | awk '
    function add(more) { gsub(/^[ \t]+|[ \t]+$/, "", more); if (more != "") said[NR] = said[NR] (said[NR] == "" ? "" : " ") more }
    BEGIN { RS = ""; again = "look again by[*_`]*[ \t]*:[*_` \t]*[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]" }
    { n = split($0, line, "\n")
      for (i = 1; i <= n; i++) {
        low = tolower(line[i]); at = 0
        if (low ~ /^[ \t]*(```|~~~)/) fenced = !fenced
        else if (!fenced && low !~ /^[ \t]*([-+*][ \t]+)?>/) while (match(substr(low, at + 1), again)) { at += RSTART; size = RLENGTH }
        head = substr(line[i], 1, at - 1)
        if (!at || head ~ /("|“)$/) { add(line[i]); continue }
        sub(/[ \t]*[*_`(]*$/, "", head)
        if (head !~ /^[ \t]*([-+*]|[0-9]+[.)]|#+)?[ \t]*(\[ \])?$/) add(head)
        times[NR]++; time[NR, times[NR]] = substr(line[i], at + size - 10)
      } }
    END {
      for (i = 1; i <= NR; i++) if (times[i] == 1 && said[i] == "") {
        rest = time[i, 1]; sub(/^[-0-9]+[Tt ]*[0-9:.]*[ ]?([Zz]|[Uu][Tt][Cc]|[-+][0-9:]+)?/, "", rest); sub(/\([Uu][Tt][Cc]\)/, "", rest)
        if (rest ~ /[^ \t.,;*_`()]/) continue
        from = (i > 1 && !times[i - 1] && said[i - 1] != "") ? i - 1 : i + 1
        if (!times[from]) { said[i] = said[from]; said[from] = "" }
      }
      for (i = 1; i <= NR; i++) if (!times[i] && said[i] != "") first = first (first == "" ? "" : " ") said[i]
      printf "%s", (first == "" ? "." : ": " first)
      for (i = 1; i <= NR; i++) for (k = 1; k <= times[i]; k++) printf "\n\nLook again by: %s%s", time[i, k], (said[i] == "" ? "" : "\nWhat is left: " said[i])
    }'
}

# gh ouro-pr release <issue> ["<what is left>"]: says this session has stopped, and what work it leaves, so the next one needn't
# ask (#860). The session's own words win over what the folder shows, because one folder can hold work for several issues.
# Only the session that holds the claim can release it, lapsed or not.
do_release() {
  local name=$1 n=$2 session=$3 left=$4 to=$5 now events status who here says issue_state assigned
  [ -n "$session" ] || { say "release needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was released."; exit 1; }
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  who=""
  [ -z "$status" ] || IFS='|' read -r _ who _ _ _ <<<"$status"
  if [ "$who" != "$session" ]; then
    if [ -n "$to" ]; then say "#$n is not claimed by $session: nothing to hand over."; return 1; fi
    say "#$n is not claimed by $session: nothing to release."; return 0
  fi
  if [ -n "$to" ]; then
    issue_state=$(gh api "repos/$name/issues/$n" --jq '.state + "|" + ([.assignees[].login] | join(","))') || { say "could not read #$n, so nothing was handed over."; exit 1; }
    assigned=${issue_state#*|}; issue_state=${issue_state%%|*}
    [ "$issue_state" = open ] || { say "#$n is $issue_state: nothing to hand over."; exit 1; }
    says=$(printf '%s' "$left" | tr '\r\n' '  ')
    take_over_issue "$name" "$n" "$to" "$session" "$says" "$assigned"
    [ "$dry" = 1 ] || say_assigned "$n" "gh ouro-pr claim https://github.com/$name/issues/$n --as $to"
    return 0
  fi
  say "Release makes #$n free. To hand it to a named session instead, use: gh ouro-pr release https://github.com/$name/issues/$n --to <name> \"<why>\"."
  if [ -z "$left" ] && git remote get-url origin >/dev/null 2>&1; then
    here=$(origin_repo 2>/dev/null) || here=""
    if [ "$(tr '[:upper:]' '[:lower:]' <<<"$here")" = "$(tr '[:upper:]' '[:lower:]' <<<"$name")" ]; then find_left_work "$here"; fi
  fi
  if [ -n "$left" ]; then says=$(printf '%s\n' "$left" | release_words); else says=".${left_note:+$'\n\n'$left_note}"; fi
  unassign_issue "$name" "$n" "$session"
  issue_comment "$name" "$n" "$(printf 'Released by %s%s\n\n<!-- ouro-claim-release: %s -->' "$session" "$says" "$session")" "it was not released. Run the same command again"
  say "released #$n."
  if [ -n "$left_unsaved" ]; then say "some of the work in this folder isn't on GitHub, so nobody else can get it. If it's for #$n, push it and comment on #$n with its branch."
  elif [ -z "$left$left_note" ]; then say "the release doesn't say whether you left any work, so the next session may wait to ask. Comment on #$n that nothing was started, or where the work is. Next time: gh ouro-pr release $n \"nothing was started\"."; fi
}

# Takes this session's gh user off issue $2, since an issue left assigned looks taken to everyone who searches for work
# nobody is on. Whatever happens here, the release goes on.
unassign_issue() {
  read_user
  if [ -z "$user_login" ] && [ "$dry" != 1 ]; then
    say "#$2's assignees are unchanged, because GitHub gave no user for this token. If it's still assigned to you, run: gh issue edit https://github.com/$1/issues/$2 --remove-assignee <your user>"
    return 0
  fi
  unassign_user "$1" "$2" "$3"
}

# The repository "origin" names, as owner/name, by the name it has now. gh repo view answers through GraphQL, so it is only
# asked where the address doesn't say github.com, such as an SSH alias.
origin_repo() {
  local at github='^(https://([^@/]*@)?github\.com/|git@github\.com:|ssh://git@(ssh\.)?github\.com(:[0-9]+)?/)([^/]+/[^/]+)/?$'
  at=$(git remote get-url origin)
  if [[ $at =~ $github ]]; then at=${BASH_REMATCH[5]}; gh api "repos/${at%.git}" --jq .full_name
  else gh repo view "$at" --json nameWithOwner --jq .nameWithOwner; fi
}

# A probe PR carries the probe label, and gh pr create fails on a label the repository lacks, so make it first. --force
# only updates the label's colour and description; a failure here is said, and gh pr create reports it if it matters.
ensure_probe_label() {
  if [ "$dry" = 1 ]; then
    run gh label create probe --color BFD4F2 --description "$probe_description" --force
  elif ! gh label create probe --color BFD4F2 --description "$probe_description" --force >/dev/null 2>&1; then
    say "could not create the probe label; gh pr create may fail without it."
  fi
}

# Commits on HEAD that GitHub doesn't have yet, by the remote's branches as last fetched, and that have a co-author line.
coauthored_commits() {
  local oid
  for oid in $(git rev-list HEAD --not "$base_oid" --remotes=origin); do
    if git log -1 --format=%B "$oid" | LC_ALL=C grep -ai 'co-authored-by:' >/dev/null; then echo "$oid"; fi
  done
}

# The patterns GitHub refuses in commits pushed to branch $2 of repository $1, one on each line. The rules themselves are read,
# because repositories have different ones. When they can't be read it says so, and GitHub still applies them to the push.
push_patterns() {
  local patterns
  # When a call fails, gh still prints GitHub's error, which is no pattern.
  if patterns=$(gh api "repos/$1/rules/branches/$2" --jq '.[] | select(.type == "commit_message_pattern" and .parameters.negate and .parameters.operator == "regex") | .parameters.pattern | select(test("co-authored-by"; "i"))' 2>/dev/null); then
    printf '%s\n' "$patterns"
  else
    say "could not read $1's push rules, so its commits go out as they are."
  fi
}

# The commits among $2... whose message one of the patterns in $1 matches. Perl reads GitHub's patterns, and grep doesn't.
# Without perl it names none, and GitHub decides.
refused_commits() {
  local patterns=$1 oid pattern; shift
  command -v perl >/dev/null || return 0
  for oid in "$@"; do
    while IFS= read -r pattern; do
      if git log -1 --format=%B "$oid" | PATTERN=$pattern perl -0777 -ne '$m = /$ENV{PATTERN}/; END { exit !$m }' 2>/dev/null; then echo "$oid"; break; fi
    done <<<"$patterns"
  done
}

# One line when under a tenth of our shared API allowance is left, because the first sign used to be a refusal (#729). It asks
# with a real call and reads that answer's headers, as `gh api rate_limit` can show the other counter. It stops nothing.
little_allowance() {
  local left limit reset at
  read -r left limit reset < <(gh api -i "repos/ourostack/.github" 2>/dev/null | tr -d '\r' | awk '
    tolower($1) == "x-ratelimit-remaining:" { left = $2 } tolower($1) == "x-ratelimit-limit:" { limit = $2 }
    tolower($1) == "x-ratelimit-reset:" { reset = $2 } /^$/ { exit } END { print left, limit, reset }') || return 0
  [[ "$left $limit $reset" =~ ^[0-9]+\ [0-9]+\ [0-9]+$ ]] && [ $((left * 10)) -lt "$limit" ] || return 0
  at=$(utc_time "$reset")
  say "our agents share one GitHub account, and it has $left of $limit API calls left until $at UTC. What's using them, and what to do: https://github.com/ourostack/.github/blob/main/tools/api-allowance/README.md"
}

main() {
title="" body_file="" base="" dry=0 merge_pr="" wait_pr="" wait_for="" done_waiting="" hold="" as="" probe=0 claim_cmd="" claim_issue="" claim_repo="" left="" to="" take_over="" take_over_from="" take_over_set=0 selected_repo="" command=""
claim_notice_targets=(); closure_review_keys=(); unsafe_closers=0
extra=()
repo_args=()
# `gh ouro-pr <command> --help`: that command's own help.
command_help() {
  case "$1" in
    merge) cat <<'HELP'
gh ouro-pr merge <pr-or-url> [-R owner/repo] [--dry-run]
  Merges it when its checks pass, with a clean message. A number uses -R, GH_REPO, or this folder's repository.
  On a checkless merge, a check nobody requires can still arrive after the merge.
gh ouro-pr merge <pr-or-url> --done-waiting "<what came of it>" [--hold <comment>]
  Ends the wait on it first. --hold says which comment, when more than one holds it.
HELP
      ;;
    wait) cat <<'HELP'
gh ouro-pr wait <pr-or-url> "<what>, because <why>" [-R owner/repo] [--hold <comment>]
  Turns auto-merge off, takes it out of a merge queue and comments that it waits. Back in the queue later, it starts from
  the end, so for an extra to a change that's right, open a second pull request instead (gh ouro-pr --help says how).
  It fails if the pull request may still merge or has merged already. gh ouro-pr merge refuses until somebody ends the wait with --done-waiting.
  A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  Only for what can happen before it merges, such as a test of a build of the branch. What needs a release made after the merge
  goes on the issue, which stays open.
  Put "Look again by: 2026-12-26T22:00Z" in the text to say when somebody should look; without one it's an hour from now.
  --hold rewrites that wait, with a new time or more to say, instead of adding another.
HELP
      ;;
    claim) cat <<'HELP'
gh ouro-pr claim <issue> [-R owner/repo] [--as <name>] [--take-over "<reason>" [--from <holder>]]
  Claims the issue for this session and assigns it. A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  The name comes from --as or OURO_SESSION. Another session's live claim refuses, unless --take-over says why.
  To hand a claim to a named session without releasing it: gh ouro-pr release <issue> --to <name> "<why>".
  Alternatively: gh ouro-pr claim <issue> --as <name> --take-over "<why>".
  With --from, take over only if that session still holds the claim; otherwise say who holds it and stop.
  When two sessions claim together, the first has it: the second is told so, and its claim comment is deleted.
  When the issue says "Ready for review: <commit>", it says what to do with that commit, so nobody builds it again.
  Claiming again renews your own claim once it has lapsed: two hours after you claimed it or last pushed to its pull request.
HELP
      ;;
    release|unclaim) cat <<'HELP'
gh ouro-pr release <issue> ["<what is left>"] [-R owner/repo] [--as <name>] [--to <name>]
  Says this session has stopped working on it, and unassigns you so others can find it. unclaim is the same. Only the session that claimed it can release it.
  Release makes the issue free. To hand it to a named session instead, without a gap: gh ouro-pr release <issue> --to <name> "<why>".
  This transfers your claim; if it fails, do not release it. --as names the current holder, not the recipient.
  A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  Say what you leave, so the next session can start without asking: "nothing was started", or the branch, commit or pull request.
  If it waits for something, put "Look again by: 2026-12-26T22:00Z" beside what it waits for, and somebody looks then.
  Without it, a run in a clone of the issue's repository says what that folder has: commits, pushed or not, and changed files.
HELP
      ;;
    watch) watch_them --help ;;
    status) echo "gh ouro-pr status <pr-or-url>: says whether it is queued, set to merge, waiting, or unset. For a queued one, also how long it has waited, how many are behind it, and what to do when you have something to add." ;;
    *) return 1 ;;
  esac
}
# gh ouro-pr watch ...: runs watch.sh, this clone's in a clone and main's otherwise. The alias runs this script from the shared
# temp folder, where a watch.sh beside it would be somebody else's. The raw address costs no API call. When $in_place says exec, the
# watch takes this script's place, so a long wait keeps one shell in memory and not two.
in_place=""
watch_them() {
  local here code
  here=$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" && pwd)
  if [[ $here == */tools/ouro-pr ]] && [ -f "$here/watch.sh" ]; then $in_place bash "$here/watch.sh" "$@"; return; fi
  code=$(curl -fsSL --max-time 20 https://raw.githubusercontent.com/ourostack/.github/main/tools/ouro-pr/watch.sh) ||
    code=$(gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/watch.sh) ||
    { say "could not fetch watch.sh from ourostack/.github, so nothing is being watched."; return 2; }
  $in_place bash -c "$code" watch "$@"
}
case "${2:-}" in -h|--help) if command_help "$1"; then exit 0; fi ;; esac

if [ "${1:-}" = watch ]; then shift; in_place="exec"; watch_them "$@"; exit $?; fi
if [ "${1:-}" = status ]; then
  [ $# -eq 2 ] && [[ $2 != -* ]] || { echo "ouro-pr: status takes one pull request number or URL; -R/--repo is not supported, use a URL" >&2; exit 2; }
  merge_status "$2"; exit $?
fi
if [ "${1:-}" = merge ]; then
  [ $# -ge 2 ] || { echo "ouro-pr: merge needs a pull request number or URL" >&2; exit 2; }
  command=merge; merge_pr=$2; shift 2
fi
if [ -z "$command" ] && [ "${1:-}" = wait ]; then
  [ $# -ge 3 ] || { echo "ouro-pr: wait needs a pull request and what it waits on: gh ouro-pr wait 12 \"<what>, because <why>\"" >&2; exit 2; }
  command='wait'; wait_pr=$2; shift 2
fi
if [ -z "$command" ] && { [ "${1:-}" = claim ] || [ "${1:-}" = release ] || [ "${1:-}" = unclaim ]; }; then
  claim_cmd=$1
  [ "$claim_cmd" != unclaim ] || claim_cmd=release
  command=$claim_cmd
  [ $# -ge 2 ] || { echo "ouro-pr: $claim_cmd needs an issue number" >&2; exit 2; }
  claim_issue=${2#\#}; shift 2
  if [[ "$claim_issue" =~ ^(https://github\.com/)?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(/issues/|#)([0-9]+)([#?].*)?$ ]]; then
    claim_repo=${BASH_REMATCH[2]}; claim_issue=${BASH_REMATCH[4]}
  fi
  case $claim_issue in ''|*[!0-9]*) echo "ouro-pr: $claim_cmd needs an issue: its number, such as 12, or its link" >&2; exit 2 ;; esac
fi
while [ $# -gt 0 ]; do
  if [ -n "$command" ] && [[ $1 == -* ]]; then
    case "$command:$1" in
      *:-R|*:--repo|*:--repo=*|*:--dry-run|*:--help|*:-h|merge:--done-waiting|merge:--hold|wait:--hold|wait:--as|claim:--as|claim:--take-over|claim:--from|release:--as|release:--to) ;;
      *) say "$command does not take $1"; exit 2 ;;
    esac
  fi
  case "$1" in
    -R|--repo|--repo=*)
      [ -n "$command" ] || { say "-R/--repo is not supported when publishing; set GH_REPO instead"; exit 2; }
      [ -z "$selected_repo" ] || { say "-R/--repo can be given only once"; exit 2; }
      if [[ $1 == --repo=* ]]; then selected_repo=${1#*=}; shift
      else [ $# -ge 2 ] || { say "$1 needs owner/repo"; exit 2; }; selected_repo=$2; shift 2; fi
      [[ $selected_repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { say "-R/--repo needs owner/repo"; exit 2; } ;;
    --title|-t|--body-file|-F|--base|-B)
      [ $# -ge 2 ] || { echo "ouro-pr: $1 needs a value" >&2; exit 2; }
      case "$1" in --title|-t) title="$2" ;; --body-file|-F) body_file="$2" ;; *) base="$2" ;; esac
      shift 2 ;;
    --dry-run) dry=1; shift ;;
    --as) [ $# -ge 2 ] && [[ $2 != -* ]] || { echo "ouro-pr: --as needs a session name" >&2; exit 2; }; as=$2; shift 2 ;;
    --to)
      if [ -n "$to" ] || [ $# -lt 2 ] || ! [[ $2 =~ ^[A-Za-z0-9._-]+$ ]]; then
        say "--to needs one session name (letters, digits, dots, underscores or dashes)."; exit 2
      fi
      to=$2; shift 2 ;;
    --take-over) [ $# -ge 2 ] && [[ $2 != -* ]] || { echo "ouro-pr: --take-over needs a reason" >&2; exit 2; }; take_over=$2; take_over_set=1; shift 2 ;;
    --from)
      if [ "$command" != claim ] || [ $# -lt 2 ] || [[ $2 == -* ]] || ! [[ $2 =~ ^[A-Za-z0-9._-]+$ ]]; then say "--from needs a holder's session name on claim"; exit 2; fi
      [ -z "$take_over_from" ] || { say "--from can be given only once"; exit 2; }
      take_over_from=$2; shift 2 ;;
    --done-waiting) [ $# -ge 2 ] && [[ $2 != -* ]] && [ -n "${2//[[:space:]]/}" ] || { echo "ouro-pr: --done-waiting needs what came of the wait" >&2; exit 2; }; done_waiting=$2; shift 2 ;;
    --hold) hold=${2:-}; hold=${hold##*-}
      case $hold in ''|*[!0-9]*) echo "ouro-pr: --hold needs the number or link of the comment that holds it" >&2; exit 2 ;; esac
      shift 2 ;;
    --probe) probe=1; shift ;;
    --draft|-d) echo "ouro-pr: no drafts. Publish when the work is done and has passed every review and local check." >&2
      echo "To run the checks before that, push the branch and start them on it: gh workflow run <file>.yml --ref <branch> (each workflow with workflow_dispatch)." >&2; exit 2 ;;
    -h|--help) sed -n '2,/^set -euo/{/^set -euo/!p;}' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null || true
      echo "Usage: gh ouro-pr [--title T] [--body-file F] [--base B] [--as name] [--take-over \"<reason>\"] [--probe] [--dry-run] [gh pr create flags]"
      echo "       gh ouro-pr claim <issue> [--as name] [--take-over \"<reason>\" [--from holder]] | release|unclaim <issue> [\"<what is left>\"] [--as name] [--to name]"
      echo "       gh ouro-pr watch <pr, run or url>... [--any] [--for <minutes>]"
      echo "       gh ouro-pr status <pr-or-url>"
      echo "       gh ouro-pr merge <pr-or-url> [[--hold <comment>] --done-waiting \"<what came of it>\"] | wait <pr-or-url> \"<what>, because <why>\" [--hold <comment>]"; exit 0 ;;
    -*) extra+=("$1"); shift ;;
    *)
      if [ "$claim_cmd" = release ]; then
        [ -n "${1//[[:space:]]/}" ] && [ -z "$left" ] || { echo "ouro-pr: release takes one issue, then what is left in quotes: gh ouro-pr release $claim_issue \"nothing was started\"" >&2; exit 2; }
        left=$1
      elif [ "$command" = wait ] && [ -z "$wait_for" ]; then
        wait_for=$1
      elif [ -n "$command" ]; then
        say "$command does not take the extra argument: $1"; exit 2
      else extra+=("$1"); fi
      shift ;;
  esac
done

[ "$command" != merge ] || { [ -n "$merge_pr" ] && [[ $merge_pr != -* ]]; } || { say "merge needs a pull request before its options"; exit 2; }
[ "$command" != wait ] || { [ -n "$wait_pr" ] && [[ $wait_pr != -* ]]; } || { say "wait needs a pull request before its options"; exit 2; }
[ -z "$wait_pr" ] || [ -n "$wait_for" ] || { say "wait needs what it waits on and why"; exit 2; }
if [ -n "$selected_repo" ]; then
  if [ -n "$claim_repo" ] || [[ ${merge_pr:-$wait_pr} == https://* ]]; then
    say "-R/--repo cannot be combined with a repository-qualified target; use its link or number"; exit 2
  fi
  repo_args=(-R "$selected_repo")
fi
text_given=$title$body_file text_unused=""
[ -z "$hold" ] || [ -n "$done_waiting$wait_pr" ] || { say "--hold needs what came of it too: --done-waiting \"<what came of it>\"."; exit 2; }

# Your session's name: --as, else OURO_SESSION. It goes into comments and markers, so it is kept plain.
session=${as:-${OURO_SESSION:-}}
if [ -n "$session" ] && ! [[ $session =~ ^[A-Za-z0-9._-]+$ ]]; then
  say "a session name uses letters, digits, dots, underscores and dashes: '$session' does not."; exit 2
fi
if [ "$take_over_set" = 1 ]; then
  [ -n "${take_over//[[:space:]]/}" ] || { say "--take-over needs a reason, such as --take-over \"the claimant stopped; this is its plan\"."; exit 2; }
  [ -n "$session" ] || { say "--take-over needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
fi
if [ -n "$to" ]; then
  [ -n "$session" ] || { say "--to needs your session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  [ "$to" != "$session" ] || { say "--to needs a different session name."; exit 2; }
  [ -n "${left//[[:space:]]/}" ] || { say "--to needs a reason in quotes."; exit 2; }
fi
[ -z "$take_over_from" ] || [ "$take_over_set" = 1 ] || { say "--from needs --take-over and a reason."; exit 2; }

little_allowance

# The message a merge lands with: "<title> (#n)" and the body without AI or bot credit lines. A squash merge also carries the
# one credit line Copilot's cloud requires, exactly once, when a commit in it has that line (#749).
CLOUD_LINE='Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'
# Ari is a person, whatever is in front of the @ in his address (the same pattern as tools/no-ai-trailer/check.sh).
PERSON='^[[:space:]]*[A-Za-z-]+-by[[:space:]]*:[[:space:]]*Ari Mendelow <[^<>@[:space:]]+@mendelow\.me>[[:space:]]*$'
AI_CREDIT='^[[:space:]]*[A-Za-z-]+-by[[:space:]]*:.*(\[bot\]|(^|[^A-Za-z0-9])(copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)([^A-Za-z]|$))'
# $1 without its AI and bot credit lines. Ari's lines are marked first, so the filter doesn't see them.
without_ai_credit() {
  printf '%s\n' "$1" | tr -d '\r\001' | sed -E "s/$PERSON/"$'\001'"&/I" | { grep -v -i -E "$AI_CREDIT" || true; } | tr -d '\001' | cat -s
}
# The commit messages a squash of pull request $1 joins. While publishing, the branch is what was just pushed, and GitHub's list
# can be behind it. `merge` may run anywhere, so it asks GitHub to compare the two ends: a pull request's own list stops at 250.
commit_messages() {
  local ends
  if [ -n "${range:-}" ]; then git log --format=%B "$range"; return; fi
  ends=$(gh pr view "$1" --json url,baseRefOid,headRefOid --jq '"\(.url | sub("^https://github.com/"; "") | sub("/pull/.*"; ""))/compare/\(.baseRefOid)...\(.headRefOid)"') || return 1
  gh api --paginate "repos/$ends?per_page=100" --jq '.commits[].commit.message'
}
# Adds the cloud's line to msg_body when a commit of pull request $1 has it, beside any trailers the body ends with.
add_cloud_line() {
  local messages last gap=$'\n\n'
  messages=$(commit_messages "$1") || { say "could not read the commits of $1, and its message may need the credit line Copilot's cloud requires."; return 1; }
  [[ $'\n'${messages//$'\r'/}$'\n' == *$'\n'"$CLOUD_LINE"$'\n'* ]] || return 0
  last=${msg_body##*$'\n\n'}
  if [ -z "$msg_body" ]; then gap=""
  elif ! grep -vE '^[A-Za-z0-9-]+: ' <<<"$last" >/dev/null; then gap=$'\n'; fi
  msg_body+=$gap$CLOUD_LINE
}
merge_message() {
  local pr=$1
  if msg_subject=$(gh pr view "$pr" --json number,title --jq '"\(.title) (#\(.number))"' 2>/dev/null); then
    msg_body=$(gh pr view "$pr" --json body --jq .body) || { say "could not read the description of $pr."; return 1; }
  elif [ -n "$title" ]; then
    msg_subject="$title"
    msg_body=$(cat "$body_file")
  else
    say "could not read the title of $pr."
    return 1
  fi
  msg_body=$(without_ai_credit "$msg_body")
}
# gh pr merge <flags> <pr> with that message.
merge_with_message() {
  local pr=${*: -1} flags=("${@:1:$#-1}") auto=0
  case " ${flags[*]} " in *" --auto "*) auto=1 ;; esac
  if ! merge_message "$pr" || { [[ " ${flags[*]} " == *" --squash "* ]] && ! add_cloud_line "$pr"; }; then
    # Auto-merge left on would merge with an older message.
    run gh pr merge --disable-auto "$pr" >/dev/null 2>&1 || true
    say "Not merged, and auto-merge is off. Try again: gh ouro-pr merge $pr"
    return 1
  fi
  local ask=(gh pr merge "${flags[@]}" --subject "$msg_subject" --body "$msg_body" "$pr")
  if [ "$auto" = 0 ]; then run "${ask[@]}"; return; fi
  # GitHub keeps the message auto-merge was first given, so turn it off before asking again.
  run gh pr merge --disable-auto "$pr" >/dev/null 2>&1 || true
  run "${ask[@]}" || run "${ask[@]}" || { say "auto-merge is off now. Run: gh ouro-pr merge $pr"; return 1; }
}
# gh pr merge with a message already prepared by merge_with_message's caller.
merge_with_prepared_message() {
  local pr=${*: -1} flags=("${@:1:$#-1}")
  run gh pr merge "${flags[@]}" --subject "$msg_subject" --body "$msg_body" "$pr"
}

# How branch <base> of <owner/repo> takes a merge: "<auto-merge allowed> <has a queue> <method flag> <required checks>". With no
# required check, GitHub's auto-merge merges at once, before any check has run, so merge_after_checks waits instead.
# It asks GraphQL, then REST, because either can be refused while the other answers. When both are, it says so and fails: a
# refused read taken for "nothing required" left finished pull requests unmerged (#831).
how_it_merges() {
  local answer rules why shape='^(true|false) (true|false) --(squash|merge|rebase) [0-9]+$'
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  answer=$(gh api graphql -f owner="${1%%/*}" -f repo="${1##*/}" -f base="$2" -f ref="refs/heads/$2" -f query='
query($owner:String!,$repo:String!,$base:String!,$ref:String!){repository(owner:$owner,name:$repo){
  autoMergeAllowed squashMergeAllowed mergeCommitAllowed mergeQueue(branch:$base){id}
  ref(qualifiedName:$ref){refUpdateRule{requiredStatusCheckContexts}
    rules(first:100){pageInfo{hasNextPage} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}}}}' \
    --jq '.data.repository | select(.ref.rules.nodes) | if .ref.rules.pageInfo.hasNextPage != false or
      ([.ref.rules.nodes[] | select(.type == "REQUIRED_STATUS_CHECKS" and (.parameters.requiredStatusChecks | type != "array"))] | length > 0) then "incomplete" else [(.autoMergeAllowed | tostring), (.mergeQueue != null | tostring),
      (if .squashMergeAllowed then "--squash" elif .mergeCommitAllowed then "--merge" else "--rebase" end),
      ((.ref.refUpdateRule.requiredStatusCheckContexts // [] | length) + ([.ref.rules.nodes[] | select(.type == "REQUIRED_STATUS_CHECKS") | .parameters.requiredStatusChecks | length] | add // 0) | tostring)] | join(" ") end' 2>/dev/null) || answer=""
  if [[ $answer =~ $shape ]]; then echo "$answer"; return; fi
  # A checkless merge needs a complete rules answer; the REST fallback below does not paginate.
  if [ "${3:-}" = complete ]; then
    say "couldn't read all the checks $2 requires in $1."
    return 1
  fi
  # REST shows a queue only when a ruleset made it, which is enough: gh finds any other kind itself when it merges.
  if answer=$(gh api "repos/$1" --jq '[(.allow_auto_merge // false | tostring), (if .allow_squash_merge then "--squash" elif .allow_merge_commit then "--merge" else "--rebase" end)] | join(" ")' 2>&1); then
    if rules=$(gh api "repos/$1/rules/branches/$2" --jq '"\(any(.[]; .type == "merge_queue")) \([.[] | select(.type == "required_status_checks") | .parameters.required_status_checks | length] | add // 0)"' 2>&1); then :
    # A private repository on a free plan has no rules to read.
    elif [[ $rules == *"Upgrade to GitHub Pro"* ]]; then rules="false 0"
    else answer=$rules rules=""; fi
    if [ -n "$rules" ]; then
      if why=$(gh api "repos/$1/branches/$2" --jq '.protection.required_status_checks.contexts // [] | length' 2>&1) && [[ $why =~ ^[0-9]+$ ]]; then
        answer="${answer%% *} ${rules%% *} ${answer##* } $((${rules##* } + why))"
        if [[ $answer =~ $shape ]]; then echo "$answer"; return; fi
      else answer=$why; fi
    fi
  fi
  answer=$(tail -n 1 <<<"$answer")
  say "couldn't read which checks $2 requires in $1: ${answer:-GitHub gave no answer}"
  return 1
}
nothing_merges_it() { say "not merged, and nothing will merge it until you run: gh ouro-pr merge $1"; }
# Whether nothing holds pull request $1 now: one may have been put on while its checks ran. $hold is the one just ended.
unheld() {
  local held waits
  held=$(holds "$1") || { say "not merged."; return 1; }
  waits=$(standing "$held" | grep -v "^${hold:-none} " || true)
  [ -n "$waits" ] || return 0
  say "not merged."
  say_holds "$1" "$waits"
  return 1
}
workflow_listing() {
  local repo=$1 base=$2 listing parent error
  if listing=$(gh api "repos/$repo/contents/.github/workflows?ref=$base" 2>&1); then :
  else
    error=$listing
    [[ $error == *"(HTTP 404)"* ]] || return 1
    parent=$(gh api "repos/$repo/contents?ref=$base") || return 1
    jq -e 'type == "array" and length < 1000 and all(.[]; (.name | type == "string" and length > 0 and . != "." and . != ".." and (contains("/") | not)) and .path == .name and (.type | IN("file", "dir", "symlink", "submodule")))' <<<"$parent" >/dev/null || return 1
    if jq -e 'any(.[]; .path == ".github")' <<<"$parent" >/dev/null; then
      jq -e '[.[] | select(.path == ".github")] | length == 1 and .[0].type == "dir"' <<<"$parent" >/dev/null || return 1
      parent=$(gh api "repos/$repo/contents/.github?ref=$base") || return 1
      jq -e 'type == "array" and length < 1000 and all(.[]; (.name | type == "string" and length > 0 and . != "." and . != ".." and (contains("/") | not)) and .path == (".github/" + .name) and (.type | IN("file", "dir", "symlink", "submodule"))) and (any(.[]; .path == ".github/workflows") | not)' <<<"$parent" >/dev/null || return 1
    fi
    listing='[]'
  fi
  jq -e 'type == "array" and length < 1000 and all(.[]; .type == "file" and (.path | type == "string" and startswith(".github/workflows/") and (split("/") | all(.[]; . != "." and . != "..")) and (test("[\r\n]") | not)))' <<<"$listing" >/dev/null || return 1
  printf '%s\n' "$listing"
}
# same_workflows <repo> <commit> <commit>: succeeds only when both commits hold the same workflow files.
same_workflows() {
  local repo=$1 commit listing seen=""
  [ "$2" != "$3" ] || return 0
  for commit in "$2" "$3"; do
    listing=$(workflow_listing "$repo" "$commit") || return 1
    listing=$(jq -ce 'select(all(.[]; .sha | type == "string" and test("^[0-9a-f]{40}$"))) | map([.path, .sha]) | sort | select(length == (unique_by(.[0]) | length))' <<<"$listing") || return 1
    seen=${seen:-$listing}
  done
  [ "$seen" = "$listing" ] || { say "base workflows changed since checks were watched; not merging."; return 1; }
}
# Succeeds only when every workflow at the base is provably excluded, and every push workflow at the head: a push runs the
# branch's own copy, which can be older than the base's.
no_workflows_for_pr() (
  local pr=$1 watched_base=$2 base_ref=$3 ref repo number info base head head_ref count commits files listing head_listing path encoded dir n=0
  repo=${pr#https://github.com/}; number=${repo##*/}; repo=${repo%/pull/*}
  command -v ruby >/dev/null || return 1
  info=$(gh pr view "$pr" --json baseRefName,baseRefOid,headRefName,headRefOid,changedFiles,statusCheckRollup) || return 1
  jq -e --arg ref "$base_ref" '.baseRefName == $ref' <<<"$info" >/dev/null || return 1
  base=$(jq -er '.baseRefOid | select(type == "string" and length > 0)' <<<"$info") || return 1
  head=$(jq -er '.headRefOid | select(type == "string" and length > 0)' <<<"$info") || return 1
  head_ref=$(jq -er '.headRefName | select(type == "string" and length > 0 and (test("[\r\n]") | not))' <<<"$info") || return 1
  count=$(jq -er '.changedFiles | select(type == "number" and . > 0 and . <= 3000)' <<<"$info") || return 1
  commits=$(gh api "repos/$repo/pulls/$number" --jq '.commits | select(type == "number" and . >= 0 and . <= 1000)') || return 1
  # GitHub's path filters stop being authoritative beyond these documented diff limits.
  [ -n "$commits" ] || return 1
  jq -e '.statusCheckRollup | type == "array" and length == 0' <<<"$info" >/dev/null || return 1
  files=$(gh api --paginate --slurp "repos/$repo/pulls/$number/files?per_page=100") || return 1
  files=$(jq -ce --argjson count "$count" '
    select(type == "array" and all(.[]; type == "array"))
    | add | select(type == "array" and length == $count)
    | select(all(.[]; (.filename | type == "string") and
        (.status | IN("added", "removed", "modified", "renamed", "copied", "changed", "unchanged")) and
        (if .status == "renamed" then .previous_filename | type == "string" else true end)))
    | map([.filename, .previous_filename // empty]) | flatten
    | select(all(.[]; startswith(".github/workflows/") | not))' <<<"$files") || return 1
  listing=$(workflow_listing "$repo" "$base") || return 1
  same_workflows "$repo" "$watched_base" "$base" || return 1
  head_listing=$(workflow_listing "$repo" "$head") || return 1
  listing=$(jq -cn --argjson base "$listing" --argjson head "$head_listing" --arg base_oid "$base" --arg head_oid "$head" '
    [$base[] | {path, ref: $base_oid, push_only: false}]
    + [$head[] | . as $file | select(any($base[]; .path == $file.path and .sha == $file.sha and .sha != null) | not) | {path, ref: $head_oid, push_only: true}]
    | map(select(.path | test("\\.ya?ml$"; "i")))') || return 1
  dir=$(mktemp -d) || return 1
  trap 'rm -rf "$dir"' EXIT
  printf '%s' "$files" >"$dir/files"
  printf '%s' "$listing" >"$dir/workflows"
  while IFS=' ' read -r ref path; do
    [ -n "$path" ] || continue
    encoded=$(jq -rn --arg path "$path" '$path | split("/") | map(@uri) | join("/")') || return 1
    n=$((n + 1))
    printf -v path '%06d' "$n"
    gh api -H 'Accept: application/vnd.github.raw' "repos/$repo/contents/$encoded?ref=$ref" >"$dir/$path" || {
      say "workflow $encoded, trigger unknown: could not read workflow."
      return 1
    }
  done < <(jq -r '.[] | "\(.ref) \(.path)"' <<<"$listing")
  if [ "$n" -gt 0 ]; then ruby -rjson -rpsych -e '
    files = JSON.parse(File.read(ARGV.shift))
    branch = ARGV.shift
    workflows = JSON.parse(File.read(ARGV.shift))
    def match_path(pattern, path)
      regex = +"\\A"
      parts = pattern.chars
      until parts.empty?
        c = parts.shift
        if c == "*" && parts.first == "*"
          parts.shift
          if parts.first == "/"
            parts.shift
            regex << "(?:.*/)?"
          else
            regex << ".*"
          end
        elsif c == "*"
          regex << "[^/]*"
        else
          regex << Regexp.escape(c)
        end
      end
      !!Regexp.new(regex + "\\z").match(path)
    end
    def supported?(patterns)
      patterns.is_a?(Array) && !patterns.empty? && patterns.all? { |pattern|
        pattern.is_a?(String) && pattern.match?(/\A[[:alnum:]_.\/\-\*]+\z/) &&
          pattern.split("/").all? { |part| !part.include?("**") || part == "**" }
      }
    end
    ARGV.each_with_index do |name, i|
      event = "unknown"
      begin
      doc = Psych.safe_load_file(name, aliases: false)
      raise "invalid workflow" unless doc.is_a?(Hash)
      events = doc.fetch("on") { doc.fetch(true) }
      events = {events => nil} if events.is_a?(String)
      events = events.to_h { |e| [e, nil] } if events.is_a?(Array) && events.all? { |e| e.is_a?(String) }
      raise "invalid events" unless events.is_a?(Hash)
      events.each do |trigger, options|
        event = trigger.to_s
        next if %w[pull_request pull_request_target schedule workflow_dispatch].include?(trigger)
        if trigger == "push" && options.is_a?(Hash) && (options.keys - %w[branches branches-ignore paths paths-ignore]).empty?
          branches = options["branches"]
          ignored = options["branches-ignore"]
          raise "unsupported branch filter" if (!!branches == !!ignored)
          patterns = branches || ignored
          patterns = [patterns] if patterns.is_a?(String)
          raise "unsupported branch filter" unless supported?(patterns)
          matches = patterns.any? { |pattern| match_path(pattern, branch) }
          next if branches ? !matches : matches
        end
        raise "automatic checks may still run"
      end
      next if workflows[i]["push_only"]
      %w[pull_request pull_request_target].each do |trigger|
        next unless events.key?(trigger)
        event = trigger
        options = events[trigger]
        raise "unfiltered event" unless options.is_a?(Hash)
        paths = options["paths"]
        ignored = options["paths-ignore"]
        raise "unfiltered event" if (!!paths == !!ignored)
        patterns = paths || ignored
        raise "invalid paths" unless patterns.is_a?(Array) && !patterns.empty?
        raise "unsupported pattern" unless supported?(patterns)
        matches = files.map { |file| patterns.any? { |pattern| match_path(pattern, file) } }
        raise "workflow may run" if paths ? matches.any? : !matches.all?
      end
      rescue StandardError => e
        warn "ouro-pr: workflow #{workflows[i]["path"]}#{" on the pull request branch" if workflows[i]["push_only"]}, trigger #{event}: #{e.message}"
        exit 1
      end
    end
  ' "$dir/files" "$head_ref" "$dir/workflows" "$dir"/[0-9]* || return 1; fi
  # Recheck after reading workflow files so a check suite registered during that inspection isn't mistaken for none.
  info=$(gh pr view "$pr" --json baseRefName,baseRefOid,headRefName,headRefOid,statusCheckRollup) || return 1
  jq -e --arg ref "$base_ref" --arg head "$head" --arg branch "$head_ref" '.baseRefName == $ref and .headRefName == $branch and .headRefOid == $head and (.statusCheckRollup | type == "array" and length == 0)' <<<"$info" >/dev/null || return 1
  printf '%s %s %s\n' "$base" "$head" "$head_ref"
)
# merge_after_checks <pr url> <merge flags...>: wait for whatever checks the PR runs, and merge only if they pass. watch.sh does
# the waiting: a refused look doesn't end it, as it ended `gh pr checks --watch` (#831).
merge_after_checks() {
  local pr=$1 code=0 head head_ref watched_base watched_head watched_branch watched_ref state repo base_ref base_oid info queue=unknown required=unknown command attempt; shift
  state=$(gh pr view "$pr" --json baseRefName,baseRefOid,headRefName,headRefOid --jq '"\(.baseRefName) \(.baseRefOid) \(.headRefName) \(.headRefOid)"' 2>/dev/null) || state=""
  read -r watched_ref watched_base watched_branch watched_head <<<"$state"
  watch_them --merge-checks "$pr" >&2 || code=$?
  case $code in
    0) unheld "$pr" && merge_with_message "$@" "$pr" ;;
    3)
      repo=${pr#https://github.com/}; repo=${repo%/pull/*}
      state=$(gh pr view "$pr" --json baseRefName,baseRefOid --jq '"\(.baseRefName) \(.baseRefOid)"' 2>/dev/null) || state=""
      read -r base_ref base_oid <<<"$state"
      if [ -n "$base_ref" ] && [ "$base_ref" = "$watched_ref" ] && [ -n "$watched_base" ] &&
          state=$(no_workflows_for_pr "$pr" "$watched_base" "$base_ref") && read -r base_oid head head_ref <<<"$state" &&
          [ -n "$watched_head" ] && [ "$head" = "$watched_head" ] && [ "$head_ref" = "$watched_branch" ]; then
        unheld "$pr" || return 1
        if merge_message "$pr" && { [[ " $* " != *" --squash "* ]] || add_cloud_line "$pr"; }; then
          if info=$(how_it_merges "$repo" "$base_ref" complete); then
            read -r _ queue _ required <<<"$info"
            if [ "$queue" = false ] && [ "$required" = 0 ]; then
              # The last rule read follows message preparation; a PR snapshot with a base known to hold the watched workflows
              # follows it immediately before the merge. A busy base can move between the two, so compare again when it does.
              for attempt in 1 2 3 4 5; do
                info=$(gh pr view "$pr" --json baseRefName,baseRefOid,headRefName,headRefOid,statusCheckRollup 2>/dev/null) || break
                jq -e --arg ref "$base_ref" --arg head "$head" --arg branch "$head_ref" \
                  '.baseRefName == $ref and (.baseRefOid | type == "string" and length > 0) and .headRefName == $branch and .headRefOid == $head and (.statusCheckRollup | type == "array" and length == 0)' \
                  <<<"$info" >/dev/null || break
                state=$(jq -r '.baseRefOid' <<<"$info")
                if [ "$state" = "$base_oid" ]; then
                  say "no checks run on this pull request: its changed files are excluded from the base workflows."
                  # The head is pinned, but gh pr merge has no base-OID match option; the base can advance after this read.
                  merge_with_prepared_message "$@" --match-head-commit "$head" "$pr"
                  return $?
                fi
                same_workflows "$repo" "$watched_base" "$state" || break
                base_oid=$state
              done
              say "the pull request, its checks or the base workflows changed while confirming no workflows run (look $attempt)."
            fi
          fi
        fi
      fi
      if [ "$queue" = true ] || [[ $required =~ ^[1-9][0-9]*$ ]]; then
        say "required checks or a merge queue are configured; not merged."
      else
        say "could not tell whether checks are still to come; not merging."
      fi
      if merge_message "$pr" && add_cloud_line "$pr"; then
        printf -v command '%q ' gh pr merge "$@" --subject "$msg_subject" --body "$msg_body" "$pr"
        say "to merge without waiting: ${command% }"
      fi
      say "to keep watching without merging: gh ouro-pr watch $pr"
      return 1 ;;
    1) say "not merged: the lines above say what it needs. After that, run: gh ouro-pr merge $pr"; return 1 ;;
    *) say "stopped waiting before its checks finished."; nothing_merges_it "$pr"; return 1 ;;
  esac
}

if [ -n "$wait_pr" ]; then do_wait "$wait_pr" "$wait_for"; exit 0; fi

# `merge <pr>`: merge a pull request opened some other way, with the same message rules.
if [ "${merge_pr:-}" ]; then
  pr_url=$(gh pr view "$merge_pr" ${repo_args[@]+"${repo_args[@]}"} --json url --jq .url)
  pr_repo=${pr_url#https://github.com/}; pr_repo=${pr_repo%/pull/*}
  GH_REPO=$pr_repo; export GH_REPO
  if review_key=$(closure_review_pending "$pr_url" "$pr_repo"); then :
  else
    review_status=$?
    if [ "$dry" != 1 ]; then
      if ! disable_auto_merge "$pr_url"; then
        say "could not confirm auto-merge is off for $pr_url; it may still merge."
      fi
    fi
    if [ "$review_status" = 1 ]; then
      say "not merged: the title or commit message still closes $review_key, which was marked for review. Reword it before merging."
    else
      say "not merged: couldn't verify the marked issue closer in $pr_url. Reword or inspect it before merging."
    fi
    exit 1
  fi
  held=$(holds "$pr_url") || { say "not merged."; exit 1; }
  waits=$(standing "$held")
  if [ -n "$waits" ] && [ -n "$done_waiting" ]; then
    # A pull request that has only ever had one hold needs no --hold. After a second one, whoever ends one says which, so
    # none is ended unseen and running the same command twice can't end two.
    if [ -z "$hold" ] && [ "$(wc -l <<<"$held")" -eq 1 ]; then hold=${waits%% *}; fi
    if ! grep "^$hold " <<<"$waits" >/dev/null; then
      say "not merged, and no hold ended. Say which one did, with --hold${hold:+ (none standing is $hold)}."
      say_holds "$pr_url" "$waits"
      exit 1
    fi
    run gh pr comment "$pr_url" --body "$(printf 'No longer waiting: %s\n\nThat ends [this hold](%s#issuecomment-%s).\n\n<!-- ouro-hold-ended: %s -->' "$done_waiting" "$pr_url" "$hold" "$hold")"
    held=$(sed "s/^on $hold /off $hold /" <<<"$held")
    waits=$(standing "$held")
  fi
  if [ -n "$waits" ]; then
    say "not merged."
    say_holds "$pr_url" "$waits"
    exit 1
  fi
  warn_queue_replay "$pr_url"
  pr_base=$(gh pr view "$pr_url" --json baseRefName --jq .baseRefName)
  info=$(how_it_merges "$pr_repo" "$pr_base") || { nothing_merges_it "$pr_url"; exit 1; }
  read -r _ queue method required <<<"$info"
  if [ "$dry" = 1 ]; then
    merge_with_message --auto "$method" "$pr_url"
  elif [ "$queue" != true ] && [ "$required" = 0 ]; then
    say "no check is required on $pr_base, so GitHub would merge at once: waiting for this PR's own checks, then merging."
    merge_after_checks "$pr_url" "$method" || exit 1
  elif err=$(merge_with_message --auto "$method" "$pr_url" 2>&1); then
    say "auto-merge on: it merges itself when its checks pass."
    say_watch "$pr_url"
  elif printf '%s' "$err" | grep -qiE "(clean|unstable) status"; then
    merge_with_message "$method" --delete-branch "$pr_url"
  else
    say "could not merge: $err"
    exit 1
  fi
  exit 0
fi

if [ -n "$claim_cmd" ]; then
  if [ -n "$claim_repo" ]; then name=$claim_repo
  elif [ -n "$selected_repo" ]; then name=$selected_repo
  elif [ -n "${GH_REPO:-}" ]; then
    [[ $GH_REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { say "GH_REPO needs owner/repo for $claim_cmd"; exit 2; }
    name=$GH_REPO
  elif git remote get-url origin >/dev/null 2>&1; then name=$(origin_repo)
  else say "this folder isn't a clone, so give the issue's link: gh ouro-pr $claim_cmd https://github.com/<owner>/<repo>/issues/$claim_issue"; exit 2; fi
  if [ "$claim_cmd" = claim ]; then
    do_claim "$name" "$claim_issue" "$session"
    # 3.3 GB of art comes with a whole clone, and agents made one for a one-line change (.github#726).
    if [ "$name" = ourostack/.github ] && [[ "$(git remote get-url origin 2>/dev/null)" != *ourostack/.github* ]]; then
      say "a small copy of $name takes seconds (a whole clone is 3.3 GB, nearly all art):"
      say "  git clone --filter=blob:none --sparse https://github.com/ourostack/.github.git && git -C .github sparse-checkout add agents tools .github"
    fi
  else do_release "$name" "$claim_issue" "$session" "$left" "$to"; fi
  exit 0
fi

branch=$(git symbolic-ref --short HEAD 2>/dev/null) || { say "not on a branch"; exit 2; }
# A branch named probe/... is a probe, the same as --probe.
case $branch in probe/*) probe=1 ;; esac
repo=$(gh repo view "$(git remote get-url origin)" --json nameWithOwner,defaultBranchRef,isFork --jq '[.nameWithOwner, .defaultBranchRef.name, .isFork] | join(" ")')
read -r origin_name default_base fork <<<"$repo"
name=$origin_name
pr_head=$branch
if [ "$fork" = true ] || [ -n "${GH_REPO:-}" ]; then
  # Unlike gh pr, an unqualified gh repo view can ignore GH_REPO.
  repo=$(gh repo view ${GH_REPO:+"$GH_REPO"} --json nameWithOwner,defaultBranchRef --jq '.nameWithOwner + " " + .defaultBranchRef.name')
  read -r name default_base <<<"$repo"
  # A bare branch selects the upstream's own PR if it has a branch by that name.
  if [ "$name" != "$origin_name" ]; then pr_head="${origin_name%%/*}:$branch"; fi
fi
pr=$(gh pr view "$pr_head" --json url,state,baseRefName --jq 'select(.state == "OPEN") | [.url, .baseRefName] | join(" ")' 2>/dev/null || true)
read -r url pr_base <<<"$pr"
# Updating a PR does not retarget it.
if [ -n "$url" ]; then
  name=${url#https://github.com/}; name=${name%/pull/*}
  base=$pr_base
fi
[ -n "$base" ] || base=$default_base
[ "$branch" != "$base" ] || { say "you are on $base; make a branch first"; exit 2; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then say "uncommitted changes; commit them first"; exit 2; fi

base_remote=origin
if [ "$name" != "$origin_name" ]; then base_remote="https://github.com/$name.git"; fi
git fetch --quiet "$base_remote" "refs/heads/$base"
base_oid=$(git rev-parse FETCH_HEAD)

# Commits a push rule refuses for their credit line stop here, before anything is pushed. Only commits GitHub doesn't have
# count, so a clone that never fetched this branch fetches it first.
if [ -n "$(coauthored_commits)" ]; then
  git fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null || true
  patterns=$(push_patterns "$origin_name" "$branch")
  # shellcheck disable=SC2046 # one word for each commit
  refused=$([ -z "$patterns" ] || refused_commits "$patterns" $(coauthored_commits))
  if [ -n "$refused" ]; then
    say "nothing was pushed. $origin_name refuses the AI or bot credit in these commits:"
    for oid in $refused; do git log -1 --format='  %h %s' "$oid" >&2; done
    say "Take that credit out of their messages. An app or prompt that asks for it doesn't make it required."
    say "Keep only this exact line, where Copilot's cloud added it, and never write it yourself: $CLOUD_LINE"
    exit 1
  fi
fi
range="$base_oid..HEAD"
count=$(git rev-list --count "$range")
[ "$count" -gt 0 ] || { say "no commits ahead of $name:$base"; exit 2; }

# Title: the only commit's subject, or the oldest commit's subject for a stack.
[ -n "$title" ] || title=$(git log --format=%s "$range" | tail -n 1)

if [ -z "$body_file" ]; then
  body_file=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
  {
    if [ "$count" = 1 ]; then
      git log -1 --format=%b HEAD | grep -v -i -E '^(Co-Authored-By|Signed-off-by):' || true
    else
      git log --reverse --format='- %s' "$range"
      # Keep the owner line the PR clock reads, and who read the commits.
      kept=$(git log --reverse --format=%b "$range" | awk 'tolower($0) ~ /^[-*> ]*read by(\*\*)?:/; /^Desk-Task:/ && !task++' || true)
      [ -z "$kept" ] || printf '\n%s\n' "$kept"
    fi
  } >"$body_file"
  # Never publish an empty body: GitHub shows "No description provided", which helps no one.
  [ -s "$body_file" ] && grep -q '[^[:space:]]' "$body_file" || echo "$title." >"$body_file"
elif [ "$body_file" = - ] || { [ -e "$body_file" ] && [ ! -f "$body_file" ]; }; then
  # A body from a pipe can be read once, and the checks below read it first.
  piped=$body_file
  body_file=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
  cat "$piped" >"$body_file"
fi

# A fix names the check that now notices the break first (its Caught by line). A probe fixes nothing and skips it, and an
# open pull request was already published.
unread=""
if [ -z "$url" ] && [ "$probe" != 1 ]; then
  check_caught_by "$title" "$branch" "$body_file"
  # Who else read it, on the pull request for everyone to see. This only shows, and never refuses (#754).
  if ! grep -qiE '^[-*>[:space:]]*read by(\*\*)?:[^[:alnum:]<]*[[:alnum:]]|^#+ *read by:?[[:space:]]*$' "$body_file"; then
    read_body=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
    { cat "$body_file"; printf '\n\nRead by: nobody but its writer.\n'; } >"$read_body"
    body_file=$read_body
  fi
  # Unread when a line says so and no line names a reader, such as one of several commits' lines.
  who=$(grep -iE '^[-*>[:space:]]*read by(\*\*)?:[^[:alnum:]<]*[[:alnum:]]' "$body_file" || true)
  nobody='^[-*>[:space:]]*read by(\*\*)?:[^[:alnum:]]*((nobody|no one|none|not yet|n/a)([^[:alnum:]]|$)|(only )?(its|the) (own )?(writer|author)( alone)?[[:space:]]*([.;]|, because|$))'
  if [ -n "$who" ] && ! grep -qviE "$nobody" <<<"$who"; then unread=1; fi
fi

# Check the text that will actually be public. Existing PRs keep their published title/body, not this invocation's unused
# --title/--body-file; the current branch's commits still matter because their messages can close issues independently.
claim_check_title=$title
claim_check_body=$body_file
existing_pr_body="" claim_read_ok=1 protected_body_file=""
if [ -n "$url" ]; then
  existing_pr_body=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
  if gh pr view "$url" --json body --jq '.body // ""' >"$existing_pr_body" 2>/dev/null &&
    claim_check_title=$(gh pr view "$url" --json title --jq '.title' 2>/dev/null); then
    claim_check_body=$existing_pr_body
    load_notice_targets "$name" "$existing_pr_body"
    load_closure_review_markers "$existing_pr_body"
  else
    existing_pr_body="" claim_read_ok=0
    say "couldn't read the existing PR description, so its issue claims and retry markers are not checked."
  fi
fi
claim_check_file=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
{
  printf '%s\n' "$claim_check_title"
  cat "$claim_check_body"
  git log --format=%B "$range"
} >"$claim_check_file"
if [ "$probe" != 1 ] && { [ -z "$url" ] || [ "$claim_read_ok" = 1 ]; }; then
  check_claims "$name" "$session" "$claim_check_file"
fi

# A second known issue closer is rewritten only in the PR body. If title/commit or the bounded check is uncertain, publish
# anyway but leave auto-merge off; the body and title/commit messages are never rewritten in the user's input file.
if [ -z "$url" ]; then
  protect_issue_writers "$name" "$branch" "$title" "$body_file" "$range"
  [ -z "$protected_body_file" ] || body_file=$protected_body_file
elif [ -n "$existing_pr_body" ]; then
  immutable_refs=$( { closing_references <<<"$claim_check_title"; git log --format=%B "$range" | closing_references; } | sort -u)
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      key_candidate=$(issue_key "$name" "$ref") || continue
      if [ "$key_candidate" = "$key" ]; then
        unsafe_closers=1
        say "the existing PR still has a title or commit-message closer for $key that was marked for review; auto-merge stays off until it is reworded."
        break
      fi
    done <<<"$immutable_refs"
  done < <(printf '%s\n' "${closure_review_keys[@]+"${closure_review_keys[@]}"}" | sort -u)
fi

# The same for an open pull request, here or in another repository, that this text would close when it merges.
if [ -z "$url" ]; then
  commits=$(git log --format=%B "$range")
  relaxed=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
  if ! pulls=$({ pulls_it_closes "$name" <<<"$title" && pulls_it_closes "$name" <"$body_file" && pulls_it_closes "$name" <<<"$commits"; } | sort -u) \
    || { [ -n "$pulls" ] && ! relate_to "$pulls" <"$body_file" >"$relaxed"; }; then
    say "couldn't check whether this text would close another pull request on merging, so read it once more yourself."
  elif [ -n "$pulls" ]; then
    said="" still=""
    cmp -s "$body_file" "$relaxed" || said=' This PR opens with "Relates to" there instead.'
    body_file=$relaxed
    [ "$(printf '%s' "$title" | relate_to "$pulls")" = "$title" ] || still="the title"
    [ "$(printf '%s' "$commits" | relate_to "$pulls")" = "$commits" ] || still="${still:+$still and }a commit message"
    say "a closing word stands before an open pull request (${pulls//$'\n'/, }), so merging this would close that one.$said${still:+ Reword $still, which this leaves as it is.}"
  fi
fi

# One writer per advisory: a new advisory fails every open branch's audit at once and has no issue to claim, so two
# sessions can each find no fix open and build the same one. The open PRs are read again here, before anything is pushed.
if [ -z "$url" ] && [ "$probe" != 1 ]; then
  ids=$({ printf '%s\n' "$title"; cat "$body_file"; git log --format=%B "$range"; } | grep -o -i -E 'GHSA(-[0-9a-z]{4}){3}|RUSTSEC-[0-9]{4}-[0-9]{4}' | tr '[:lower:]' '[:upper:]' | sort -u | paste -sd '|' - || true)
  if [ -n "$ids" ]; then
    other=$(gh pr list --repo "$name" --state open --limit 100 --json url,title,body,headRefName 2>/dev/null | jq -r --arg b "$branch" --arg ids "$ids" '[.[] | select(.headRefName != $b) | select((.title + " " + (.body // "")) | test($ids; "i"))] | first | .url // empty' || true)
    if [ -n "$other" ] && [ -z "$take_over" ]; then
      say "$other is already open and names the same advisory (${ids//|/, }). If it is the same fix, wait for it to merge and update your branch. If yours is different work, rerun with --take-over \"<reason>\"."
      say "nothing was pushed or opened."
      exit 1
    fi
  fi
fi

# A repository whose package.json has a claims:lint script (ouro-ui) runs that lint on a pull
# request's title and body in CI. Run it here first, before anything is pushed, so a new PR never
# opens with text its Claims check fails.
top=$(git rev-parse --show-toplevel)
case $body_file in /*) ;; *) body_file="$PWD/$body_file" ;; esac
if [ -z "$url" ] && [ -f "$top/package.json" ] && (cd "$top" && node -e 'process.exit(require("./package.json").scripts?.["claims:lint"] ? 0 : 1)') 2>/dev/null; then
  if [ -f "$top/pnpm-lock.yaml" ]; then lint=(pnpm -s claims:lint --pr --title "$title" --body-file "$body_file"); else lint=(npm run -s claims:lint -- --pr --title "$title" --body-file "$body_file"); fi
  if ! (cd "$top" && "${lint[@]}"); then
    say "the claims lint fails this title or body; nothing was pushed or opened. Fix the text (--title, --body-file) and rerun."
    exit 1
  fi
fi

# A public ourostack repository names no internal app, repository or organization, and its CI says so only once the
# text is public. So read the title, body and commit messages here first, with main's copy of the same check and list
# (.github#528). An open pull request's title and body are already public, so only its commits are read.
if [[ "$name" == ourostack/* ]] && [ "$(gh api "repos/$name" --jq .private 2>/dev/null)" = false ]; then
  names=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/ouro-pr-names.XXXXXX")" && pwd -P) # node runs the check only by its real path
  got=1
  for f in check.mjs hashes.txt; do
    gh api -H "Accept: application/vnd.github.raw" "repos/ourostack/.github/contents/tools/internal-names/$f" >"$names/$f" 2>/dev/null || got=0
  done
  if [ "$got" = 1 ] && grep -qE '^[0-9a-f]{64}' "$names/hashes.txt" && command -v node >/dev/null; then
    named=""
    if [ -z "$url" ]; then
      in_title=$(printf '%s\n' "$title" | node "$names/check.mjs" --text 2>&1) || named="the title"
      in_body=$(node "$names/check.mjs" --text <"$body_file" 2>&1) || named="${named:+$named and }the body (line ${in_body#* on line }"
      case $named in *"(line "*) named="${named%%. In a public*})" ;; esac
    fi
    in_commits=$(node "$names/check.mjs" "$range" 2>&1) || named="${named:+$named and }the message of commit $(printf '%s\n' "$in_commits" | sed -nE 's/.*Commit ([0-9a-f]+).*/\1/p' | paste -sd ' ' -)"
    if [ -n "$named" ]; then
      say "an internal app, repository or organization is named in $named. $name is public, so nothing was pushed or opened."
      say "write \"an app\" or \"a consuming app\" instead, then rerun. To reword a commit you haven't pushed: git commit --amend, or git rebase for an older one."
      exit 1
    fi
  else
    say "couldn't check the text for internal names here, so read it once more yourself: $name is public."
  fi
fi

# Preserve retry state in the PR without editing a caller's --body-file. The marker is invisible in the rendered body.
notice_body_file=$body_file
if [ -z "$url" ] && [ "$dry" != 1 ] && [ "$probe" != 1 ]; then
  if [ "${#closure_review_keys[@]}" -gt 0 ]; then
    add_closure_review_markers "$body_file" || { say "could not save the closure review marker; nothing was pushed or opened."; exit 1; }
  fi
  [ -z "$protected_body_file" ] || body_file=$protected_body_file
  if [ "${#claim_notice_targets[@]}" -gt 0 ]; then
    save_notice_targets "$body_file" || { say "could not save the claim-notice retry marker; nothing was pushed or opened."; exit 1; }
  fi
  body_file=$notice_body_file
fi

if [ "$probe" != 1 ]; then warn_queue_replay; fi

# Push without force. A rejected push means the remote moved: rebase or merge, then rerun.
if [ "$(git rev-parse HEAD)" != "$(git rev-parse --verify --quiet "refs/remotes/origin/$branch" || true)" ]; then
  run git push --quiet -u origin "HEAD:refs/heads/$branch"
fi

probe_labels=()
if [ "$probe" = 1 ]; then probe_labels=(--label probe); fi
held="" new_pr=0
if [ -z "$url" ]; then
  new_pr=1
  if [ "$probe" = 1 ]; then ensure_probe_label; fi
  if [ "$dry" = 1 ]; then
    run gh pr create --base "$base" --head "$pr_head" --title "$title" --body-file "$body_file" "${extra[@]+"${extra[@]}"}" "${probe_labels[@]+"${probe_labels[@]}"}"
    say "body would be:"; cat "$body_file" >&2
    url="(new PR)"
  else
    url=$(gh pr create --base "$base" --head "$pr_head" --title "$title" --body-file "$body_file" "${extra[@]+"${extra[@]}"}" "${probe_labels[@]+"${probe_labels[@]}"}")
  fi
else
  say "PR already open: $url"
  text_unused=$text_given
  if [ "$probe" = 1 ]; then run gh pr edit "$url" --add-label probe || say "could not add the probe label."; fi
fi

verified_pr_url="" publish_identity_verified=1
if [ "$dry" != 1 ] && [ "$probe" != 1 ]; then
  if verify_publish_pr "$url"; then
    verified_pr_url=$url
    notice_ready=1
    if [ -n "$existing_pr_body" ] && [ "${#claim_notice_targets[@]}" -gt 0 ]; then
      persist_notice_targets_on_pr "$name" "$url" "$existing_pr_body" || notice_ready=0
    fi
    if [ "$notice_ready" = 1 ]; then
      notify_claim_targets "$verified_pr_url"
    elif [ "${#claim_notice_targets[@]}" -gt 0 ]; then
      say "couldn't persist the claim-notice retry details on the verified PR; no issue notice was sent. Rerun gh ouro-pr after its comments are readable."
    fi
  else
    publish_identity_verified=0
    say "the PR URL, base, head branch and head repository could not be verified; no claim notice or merge action will use it."
  fi
fi

if [ "$publish_identity_verified" = 0 ]; then
  say_unread; echo "$url"; exit 1
fi

if [ "$new_pr" = 0 ] && [ -n "$url" ]; then
  held=$(holds "$url") || { say "pushed, with auto-merge as it was."; say_unread; echo "$url"; exit 1; }
fi

if [ -z "$(standing "$held")" ]; then
  description=""
  if [ "$new_pr" = 1 ]; then description=$(cat "$body_file")
  else description=$(gh pr view "$url" --json body --jq '.body // ""' 2>/dev/null || true); fi
  if printf '%s\n' "$description" | description_waits; then
    description_holds=$held
    if [ "$new_pr" = 1 ] && [ "$dry" != 1 ]; then
      description_holds=$(holds "$url") || description_holds="unknown"
    fi
    if [ -z "$description_holds" ] || { [ "$description_holds" != unknown ] && [ -z "$(standing "$description_holds")" ]; }; then
      say_description_wait "$url" "$description_holds"
    fi
  fi
fi

# A probe reads one CI result and is never merged, so it gets no auto-merge. Its author closes it once it is read.
if [ "$probe" = 1 ]; then
  say "probe: auto-merge stays off, because a probe is never merged. Read its CI result, then close it."
  say_published
  echo "$url"
  exit 0
fi

# A wait on an open pull request stands through a push, so auto-merge stays off.
waits=$(standing "$held")
if [ "$unsafe_closers" = 1 ]; then
  if [ "$dry" = 1 ]; then
    run gh pr merge --disable-auto "$url"
    say "dry run: a title/commit closer could conflict, so auto-merge would be disabled. Reword the title/commit before merging."
  elif disable_auto_merge "$url"; then
    say "auto-merge is off: a title or commit-message closer may duplicate another issue closer. Reword it and rerun before merging."
  else
    say "could not confirm auto-merge is off for this PR. It may still merge; disable it in GitHub and reword the title/commit before merging."
    say_unread; echo "$url"; exit 1
  fi
  say "This bounded check cannot see commit-only closers in other PRs, PRs in unrelated repositories, or simultaneous publishes."
  [ -z "$waits" ] || say_holds "$url" "$waits"
  say_unread; echo "$url"; exit 0
fi
if [ -n "$waits" ]; then
  say "pushed, with auto-merge left off."
  say_holds "$url" "$waits"
  say_unread; echo "$url"
  exit 0
fi

# How this repository merges: a merge queue decides its own method; otherwise prefer squash.
info=$(how_it_merges "$name" "$base") || { nothing_merges_it "$url"; say_unread; echo "$url"; exit 1; }
read -r auto queue method required <<<"$info"

if [ "$auto" != true ]; then
  say "GitHub offers no auto-merge in $name (private repository on a free plan)."
  say "Merge it the moment it is green: gh ouro-pr merge $url"
  say_unread; echo "$url"
  exit 0
fi
if [ "$queue" = true ]; then
  run gh pr merge --auto "$url" || { say_unread; echo "$url"; exit 1; }
  say "auto-merge on: it joins the merge queue when its checks pass."
  say_watch "$url"
else
  # Without required checks, auto-merge would merge at once (or GitHub refuses it with "clean" or
  # "unstable status"). Then wait for whatever checks the PR does run, and merge only if they pass.
  if [ "$dry" = 1 ]; then
    if [ "$required" -gt 0 ]; then merge_with_message --auto "$method" "$url"; else say "no required checks: would wait for the PR's own checks, then merge"; fi
  elif [ "$required" -gt 0 ] && err=$(merge_with_message --auto "$method" "$url" 2>&1); then
    say "auto-merge on: it merges itself when its checks pass."
    say_watch "$url"
  elif [ "$required" -gt 0 ] && ! printf '%s' "$err" | grep -qiE "(clean|unstable) status"; then
    say "could not turn on auto-merge: $err"
    say_unread; echo "$url"
    exit 1
  else
    say "auto-merge can't wait on anything here: waiting for this PR's own checks, then merging."
    sleep 10
    say_unread # before the wait, so there is time to act on it
    if ! merge_after_checks "$url" "$method" --delete-branch; then echo "$url"; exit 1; fi
  fi
fi
say_unread
echo "$url"
}

# Read the whole script before running any of it. A test that needs only the functions loads it with OURO_PR_LIB=1.
if [ -z "${OURO_PR_LIB:-}" ]; then
  run_main_copy "$@"
  main "$@"
fi

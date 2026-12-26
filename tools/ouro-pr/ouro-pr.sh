#!/usr/bin/env bash
# ouro-pr: publish the current branch as a pull request that merges itself when green.
#
# Install once (always runs the latest version from ourostack/.github main):
#   gh alias set --clobber ouro-pr '!f=$(mktemp) && gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$f" && bash "$f" "$@"'
# Then, from a finished, reviewed, locally validated branch:
#   gh ouro-pr                       # title and body from the commits
#   gh ouro-pr --title "..." --body-file notes.md --base main
#   gh ouro-pr --dry-run             # print what it would do
#
# Run from a clone (bash <clone>/tools/ouro-pr/ouro-pr.sh [flags]), it runs main's copy all the same: it fetches it
# first and runs the local copy only when GitHub cannot be reached, with a warning that says how old that copy is.
# Merge a PR opened some other way, with the same message rules:   gh ouro-pr merge <number-or-url>
#
# A doubt after the pull request is open, such as one more test somebody asked for: say so, and nothing merges it meanwhile.
#   gh ouro-pr wait <number-or-url> "<what>, because <why>"          # turns auto-merge off and comments "Waiting on ..."
#   gh ouro-pr merge <number-or-url> --done-waiting "<what came of it>"  # ends the wait and merges
# It stands through later pushes until somebody ends it.
#
# Claim an issue before you build it, so two sessions never build the same fix:
#   gh ouro-pr claim <issue> [--as name]                  # assigns you to it and says so on the issue
#   gh ouro-pr claim <issue> --take-over "<reason>"       # takes a live claim over, with the reason on the issue
#   gh ouro-pr release <issue> [--as name]                # (also: unclaim) says you have stopped; the assignee stays
# Your session's name is $OURO_SESSION, or --as. A claim stands until its session releases it, or until it lapses: no sign
# of life for claim_lapse_seconds (two hours). A sign of life is a push since then to an open PR that references the issue;
# comments never count. Opening a PR for an open issue with a live claim by another
# session is refused before anything is pushed; --take-over "<reason>" takes that claim over and proceeds. A lapsed claim
# is said, and passed. OURO_PR_NOW (epoch seconds) replaces the clock; the tests use it.
# A probe, opened only to read a CI result, is a branch named probe/... or --probe: it gets the probe label and no
# auto-merge, and is never merged.
#
# One writer per issue: when another open PR already closes an issue this one closes (Fixes #n), it still opens this PR,
# turns the keyword into "Relates to #n" in its body, and prints the other PR's link to coordinate or close one.
#
# One writer per advisory: a new PR that names a GHSA or RUSTSEC advisory another open PR names is refused before anything
# is pushed, unless --take-over "<reason>" says it is different work.
#
# A fix says what catches it next time: a new PR whose title starts with a fix word (Fix..., Hotfix..., fix:), whose branch
# has a fix segment (fix/..., .../fix-...) or whose body fixes an issue (Fixes #n) is refused before anything is pushed
# unless its body has a "Caught by: <check>" line, or "Caught by: none, <why no check can>". Probes skip it.
#
# Every merge it asks for carries an explicit message: "<PR title> (#n)" and the PR body with any AI or bot
# credit line (Co-authored-by, Assisted-by, ...) removed. Without one GitHub copies the branch commits' co-author
# trailers onto main, and a cloud session's commit signer forces the AI trailer onto those commits.
#
# Where a push rule refuses commits that credit Copilot or a bot (a cloud session's signer adds that line to every commit),
# it pushes copies of those commits without the line. Your branch stays as it is; publish later commits the same way.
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

# The issues a pull request is for: those its body closes, fixes or resolves, and those it refs or relates to. Reads the
# body on stdin; $1 is owner/name. Another repository's #N never counts, so "fixes other/repo#4" is left out.
closing_issues() {
  local esc=${1//./\\.}
  grep -Eio "(^|[^[:alnum:]_])((close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[[:space:]]+to)[[:space:]]+(${esc})?#[0-9]+)" \
    | grep -Eo '[0-9]+$' | sort -un || true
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

# The clock the claim rules read: OURO_PR_NOW (epoch seconds, set by the tests) or the time now.
now_epoch() { printf '%s' "${OURO_PR_NOW:-$(date +%s)}"; }

# A claim with no sign of life for this long lapses and no longer refuses. A sign of life is a push since the claim
# to an open PR that references the issue (its head commit's date).
claim_lapse_seconds=7200

# The comments on an issue as "kind|session|login|epoch|created_at|url" lines, oldest first (a takeover line has the
# session it took the issue from in place of the login). A marker (<!-- ouro-claim: name --> to claim,
# <!-- ouro-claim-release: name --> to release, each a line of its own) makes a claim or release line, and a claim in a
# comment that opens "Taken over by <session> from <session>:" a takeover line; any other comment makes a note. gh's own
# jq reads the JSON and turns the dates into epoch seconds, so the script needs nothing else installed.
claim_events() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  gh api --paginate "repos/$1/issues/$2/comments" --jq '
    .[] | . as $c | ($c.user.login // "") as $who | ($c.created_at | fromdateiso8601) as $t
    | [($c.body // "") | split("\n")[] | capture("^\\s*<!-- ouro-claim(?<r>-release)?: (?<s>[A-Za-z0-9._-]+) -->\\s*$")?] as $ms
    | ([($c.body // "") | capture("^Taken over by \\S+ from (?<f>[A-Za-z0-9._-]+): ").f] | first) as $from
    | if ($ms | length) == 0 then ["note", "", $who, $t, $c.created_at, $c.html_url] | join("|")
      else $ms[] | [(if .r then ["release", .s, $who] elif $from then ["takeover", .s, $from] else ["claim", .s, $who] end)[], $t, $c.created_at, $c.html_url] | join("|") end'
}

# The open PRs that reference issue $2 (they close, fix or resolve it, or refs or relate to it), as "push|||epoch|date|url"
# lines, dated by each PR's head commit (its committer date, the time of its last push). A push since a claim is a sign of
# life. The PR list carries no commits: GitHub's GraphQL refuses that for a repository with many pull requests.
open_pr_pushes() {
  local name=$1 n=$2 refs url oid dated
  # shellcheck disable=SC2016 # jq variables, not shell ones
  refs=$(gh pr list --repo "$name" --state open --limit 100 --json url,body,headRefOid --jq '
    .[] | select((.body // "") | test("(?i)(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates +to) +#'"$n"'([^0-9]|$)")) | [.url, .headRefOid] | @tsv') || return 1
  while IFS=$'\t' read -r url oid; do
    [ -n "$url" ] || continue
    # shellcheck disable=SC2016 # jq variables, not shell ones
    dated=$(gh api "repos/$name/commits/$oid" --jq '.commit.committer.date | [(fromdateiso8601), .] | join("|")') || return 1
    printf 'push|||%s|%s\n' "$dated" "$url"
  done <<<"$refs"
}

# What bears on an issue's claim, oldest first: its comments, then the pushes to open PRs that reference it. A failed
# read of the comments fails the call; a failed read of the PRs is said, and the comments alone are judged.
issue_events() {
  local name=$1 n=$2 pushes
  claim_events "$name" "$n" || return 1
  if ! pushes=$(open_pr_pushes "$name" "$n" 2>/dev/null); then
    say "could not read the open PRs that reference #$n, so pushes since its claim are not seen."
  elif [ -n "$pushes" ]; then
    printf '%s\n' "$pushes"
  fi
}

# The claim that stands on an issue, from issue_events on stdin, given "now" and the lapse in epoch seconds. The first
# claim stands until a release from its own session, a takeover that names it, or a claim made more than the lapse after
# it. Any other claim counts for nothing, so when two sessions claim together only the first has the issue. A push never
# decides who holds it, because a pull request's head commit keeps only the date of its last push. Its last sign of life is
# the latest of: the claim and a push after it. Comments never count. Prints nothing when no claim stands,
# else "live|session|claimed_at|claim_url|last_activity", or the same with "lapsed" when the last sign is over the lapse.
claim_status() {
  local now=$1 lapse=$2 kind sess from epoch iso url events
  local hs="" hep="" hiso="" hurl="" last_ep last_iso claim_state
  events=$(cat)
  while IFS='|' read -r kind sess from epoch iso url; do
    case $kind in
      claim|takeover)
        if [ -z "$hs" ] || [ "$sess" = "$hs" ] || [ $((epoch - hep)) -gt "$lapse" ] || [ "$kind|$from" = "takeover|$hs" ]; then
          hs=$sess; hep=$epoch; hiso=$iso; hurl=$url
        fi ;;
      release) if [ "$sess" = "$hs" ]; then hs=""; fi ;;
    esac
  done <<<"$events"
  [ -n "$hs" ] || return 0
  last_ep=$hep; last_iso=$hiso
  while IFS='|' read -r kind _ _ epoch iso _; do
    if [ "$kind" = push ] && [ "$epoch" -gt "$last_ep" ]; then last_ep=$epoch; last_iso=$iso; fi
  done <<<"$events"
  if [ $((now - last_ep)) -le "$lapse" ]; then claim_state=live; else claim_state=lapsed; fi
  printf '%s|%s|%s|%s|%s\n' "$claim_state" "$hs" "$hiso" "$hurl" "$last_iso"
}

# Reads issue $2 again after session $3 claimed it or took it over, since another session may have done the same between
# the read and the comment. Stops this run (exit 1) unless $3 has it. GitHub can be a moment behind, so it looks three times.
confirm_claim() {
  local name=$1 n=$2 session=$3 try events claim_state="" who="" since="" url=""
  for try in 1 2 3; do
    [ "$try" = 1 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
    events=$(claim_events "$name" "$n") || continue
    IFS='|' read -r claim_state who since url _ <<<"$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds")"
    [ "$who" != "$session" ] || return 0
    [ "$claim_state" != live ] || break
  done
  if [ "$claim_state" = live ]; then
    say "$who claimed #$n first ($since, $url). Leave it to them and take another issue; there is nothing to release."
  else
    say "claimed #$n as $session, but could not read it back. Claim it again before you build."
  fi
  exit 1
}

# Takes an issue over from its live claimant. The comment carries the new session's marker, so the issue is claimed by it.
take_over_issue() {
  local name=$1 n=$2 session=$3 from=$4 reason=$5
  run gh issue comment "$n" --repo "$name" --body "$(printf 'Taken over by %s from %s: %s\n\n<!-- ouro-claim: %s -->' "$session" "$from" "$reason" "$session")"
  if [ "$dry" = 1 ]; then say "dry run: #$n would be taken over from $from."; return 0; fi
  confirm_claim "$name" "$n" "$session"
  say "took #$n over from $from."
}

# What pull request $1 waits on, or nothing: the first line of the newest "Waiting on ..." comment by somebody with write
# access, unless a "No longer waiting ..." one follows it. A failed read is said and counts as nothing.
standing_wait() {
  local found
  if ! found=$(gh pr view "$1" --json comments --jq '
    [.comments[] | select(.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR")) | .body | split("\n")[0] | gsub("[*]{2}|^[\\s_>*]+|\\s+$"; "")
     | select(test("^(no longer )?waiting( on|:|$)"; "i"))] | last // "" | select(test("^waiting on"; "i"))' 2>/dev/null); then
    say "could not read the comments on $1, so a wait on it is not seen."
    return 0
  fi
  printf '%s' "$found"
}

# gh ouro-pr wait <pr> "<what>, because <why>".
do_wait() {
  local url body
  if ! printf '%s\n' "$2" | grep -iE '[^[:space:]].*because[[:space:]]+[^[:space:]]' >/dev/null; then
    say "say what it waits on and why: gh ouro-pr wait $1 \"<what>, because <why>\""; exit 2
  fi
  url=$(gh pr view "$1" --json url --jq .url)
  body=$(printf 'Waiting on %s\n\nNobody should merge this until that ends%s. To end it: `gh ouro-pr merge %s --done-waiting "<what came of it>"`' "$2" "${session:+ (held by $session)}" "$url")
  run gh pr comment "$url" --body "$body"
  # Fails when auto-merge was off already, which is what is wanted.
  run gh pr merge --disable-auto "$url" >/dev/null 2>&1 || true
  say "$url now waits on $2. Auto-merge is off, and gh ouro-pr merge refuses until it ends."
}

# Refuses (exit 1) when an open issue the pull request is for has a live claim by another session, unless --take-over takes
# it over. A lapsed claim is said and passed. Runs before anything is pushed. A read that fails is said and skipped: it
# never blocks a publish.
check_claims() {
  local name=$1 session=$2 body=$3 now n issue_state events status claim_state who since url last
  now=$(now_epoch)
  for n in $(closing_issues "$name" <"$body"); do
    if ! issue_state=$(gh api "repos/$name/issues/$n" --jq .state 2>/dev/null); then
      say "could not read #$n, so its claim is not checked."
      continue
    fi
    [ "$issue_state" = open ] || continue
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
    if [ "$take_over_set" = 1 ]; then
      take_over_issue "$name" "$n" "$session" "$who" "$take_over"
      continue
    fi
    if [ -z "$session" ]; then
      say "#$n is claimed by $who since $since ($url), and this run has no session name. Set OURO_SESSION or pass --as <name>."
    else
      say "#$n is claimed by $who since $since ($url). Coordinate with that session, have it run gh ouro-pr release $n, or take the issue over with --take-over \"<reason>\"."
    fi
    say "nothing was pushed or opened."
    exit 1
  done
}

# gh ouro-pr claim <issue>: assigns this session's gh user and says so on the issue. A live claim by another session
# refuses, unless --take-over takes it over; a lapsed one is said and replaced. When two sessions claim together, the first wins.
do_claim() {
  local name=$1 n=$2 session=$3 now issue_state events status claim_state who since url last
  [ -n "$session" ] || { say "claim needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  issue_state=$(gh api "repos/$name/issues/$n" --jq .state) || { say "could not read #$n, so nothing was claimed."; exit 1; }
  [ "$issue_state" = open ] || { say "#$n is $issue_state: nothing to claim."; exit 2; }
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was claimed."; exit 1; }
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  if [ -n "$status" ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ "$who" = "$session" ]; then say "#$n is already claimed by $session: nothing to do."; return 0; fi
    if [ "$claim_state" = lapsed ]; then
      say "the claim on #$n by $who lapsed (no activity since $last)."
    elif [ "$take_over_set" = 1 ]; then
      take_over_issue "$name" "$n" "$session" "$who" "$take_over"
      run gh issue edit "$n" --repo "$name" --add-assignee @me
      return 0
    else
      say "#$n is claimed by $who since $since ($url). Coordinate with that session, have it run gh ouro-pr release $n, or take the issue over with --take-over \"<reason>\"."
      exit 1
    fi
  fi
  run gh issue edit "$n" --repo "$name" --add-assignee @me
  run gh issue comment "$n" --repo "$name" --body "$(printf 'Claimed by %s: building this now.\n\n<!-- ouro-claim: %s -->' "$session" "$session")"
  if [ "$dry" = 1 ]; then say "dry run: #$n is not claimed."; return 0; fi
  confirm_claim "$name" "$n" "$session"
  say "claimed #$n as $session."
}

# gh ouro-pr release <issue>: says this session has stopped. Only the session that holds the claim can release it, lapsed or not.
do_release() {
  local name=$1 n=$2 session=$3 now events status who
  [ -n "$session" ] || { say "release needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was released."; exit 1; }
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  who=""
  [ -z "$status" ] || IFS='|' read -r _ who _ _ _ <<<"$status"
  if [ "$who" != "$session" ]; then say "#$n is not claimed by $session: nothing to release."; return 0; fi
  run gh issue comment "$n" --repo "$name" --body "$(printf 'Released by %s.\n\n<!-- ouro-claim-release: %s -->' "$session" "$session")"
  say "released #$n. The assignee is unchanged."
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

# The co-author line the push rule in tools/no-ai-trailer/ruleset-queue-push.json refuses.
PUSH_CREDIT='co-authored-by:.*(\[bot\]|copilot)'
has_push_credit() { git cat-file commit "$1" | LC_ALL=C sed '1,/^$/d' | LC_ALL=C grep -iE "$PUSH_CREDIT" >/dev/null; }

# Whether GitHub refuses that line on branch $2 of repository $1. A failed read is said and counts as no: the push still
# goes to GitHub, which applies its own rule.
push_refuses_credit() {
  local rules
  if ! rules=$(gh api "repos/$1/rules/branches/$2" --jq '.[] | select(.type == "commit_message_pattern" and .parameters.negate) | .parameters.pattern' 2>/dev/null); then
    say "could not read $1's push rules, so its commits go out as they are."
    return 1
  fi
  printf '%s\n' "$rules" | grep -i 'co-authored-by' >/dev/null
}

# Prints the commit to push in place of HEAD: HEAD's commits, given what to leave out (as for git rev-list), made again
# without the refused line. A copy keeps its files, author, dates and the rest of its message, and loses its signature,
# which no longer fits. The same commit always gives the same copy, so a later push from the same branch only adds to
# the last one. It writes the commits itself, because git commit can call the signer that adds the line.
uncredited_tip() {
  local map oid copy parent changed tip
  map=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-copies.XXXXXX")
  tip=$(git rev-parse HEAD)
  for oid in $(git rev-list --reverse --topo-order HEAD "$@"); do
    changed=0
    if has_push_credit "$oid"; then changed=1; fi
    for parent in $(git cat-file commit "$oid" | LC_ALL=C sed -n '/^$/q;s/^parent //p'); do
      if grep "^$parent " "$map" >/dev/null; then changed=1; fi
    done
    [ "$changed" = 1 ] || continue
    copy=$(git cat-file commit "$oid" | LC_ALL=C awk -v map="$map" '
      BEGIN { while ((getline line < map) > 0) { split(line, pair, " "); copies[pair[1]] = pair[2] } }
      body && /^$/ { blank++; next }
      body && tolower($0) ~ /co-authored-by:.*(\[bot\]|copilot)/ { next }
      body { while (blank > 0) { print ""; blank-- } print; next }
      /^$/ { body = 1; print; next }
      /^gpgsig/ { signature = 1; next }
      signature && /^ / { next }
      { signature = 0 }
      /^parent / && ($2 in copies) { print "parent " copies[$2]; next }
      { print }' | git hash-object -t commit -w --stdin) || return 1
    echo "$oid $copy" >>"$map"
    if [ "$oid" = "$tip" ]; then tip=$copy; fi
  done
  printf '%s\n' "$tip"
}

# Whether HEAD has a commit with that line that GitHub doesn't have yet, by the remote's branches as last fetched.
credited_commits() {
  local oid n=0
  for oid in $(git rev-list HEAD --not "$base_oid" --remotes=origin); do
    if has_push_credit "$oid"; then n=$((n + 1)); fi
  done
  echo "$n"
}

main() {
title="" body_file="" base="" dry=0 merge_pr="" wait_pr="" wait_for="" done_waiting="" as="" probe=0 claim_cmd="" claim_issue="" take_over="" take_over_set=0
extra=()
if [ "${1:-}" = merge ]; then
  [ $# -ge 2 ] || { echo "ouro-pr: merge needs a pull request number or URL" >&2; exit 2; }
  merge_pr=$2; shift 2
fi
if [ "${1:-}" = wait ]; then
  [ $# -ge 3 ] || { echo "ouro-pr: wait needs a pull request and what it waits on: gh ouro-pr wait 12 \"<what>, because <why>\"" >&2; exit 2; }
  wait_pr=$2 wait_for=$3; shift 3
fi
if [ "${1:-}" = claim ] || [ "${1:-}" = release ] || [ "${1:-}" = unclaim ]; then
  claim_cmd=$1
  [ "$claim_cmd" != unclaim ] || claim_cmd=release
  [ $# -ge 2 ] || { echo "ouro-pr: $claim_cmd needs an issue number" >&2; exit 2; }
  claim_issue=${2#\#}; shift 2
  case $claim_issue in ''|*[!0-9]*) echo "ouro-pr: $claim_cmd needs an issue number, such as 12" >&2; exit 2 ;; esac
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --title|-t|--body-file|-F|--base|-B)
      [ $# -ge 2 ] || { echo "ouro-pr: $1 needs a value" >&2; exit 2; }
      case "$1" in --title|-t) title="$2" ;; --body-file|-F) body_file="$2" ;; *) base="$2" ;; esac
      shift 2 ;;
    --dry-run) dry=1; shift ;;
    --as) [ $# -ge 2 ] || { echo "ouro-pr: --as needs a session name" >&2; exit 2; }; as=$2; shift 2 ;;
    --take-over) [ $# -ge 2 ] || { echo "ouro-pr: --take-over needs a reason" >&2; exit 2; }; take_over=$2; take_over_set=1; shift 2 ;;
    --done-waiting) [ $# -ge 2 ] && [ -n "${2//[[:space:]]/}" ] || { echo "ouro-pr: --done-waiting needs what came of the wait" >&2; exit 2; }; done_waiting=$2; shift 2 ;;
    --probe) probe=1; shift ;;
    --draft|-d) echo "ouro-pr: no drafts. Publish when the work is done and has passed every review and local check." >&2; exit 2 ;;
    -h|--help) sed -n '2,/^set -euo/{/^set -euo/!p;}' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null || true
      echo "Usage: gh ouro-pr [--title T] [--body-file F] [--base B] [--as name] [--take-over \"<reason>\"] [--probe] [--dry-run] [gh pr create flags]"
      echo "       gh ouro-pr claim <issue> [--as name] [--take-over \"<reason>\"] | release|unclaim <issue> [--as name]"
      echo "       gh ouro-pr merge <pr-or-url> [--done-waiting \"<what came of it>\"] | wait <pr-or-url> \"<what>, because <why>\""; exit 0 ;;
    *) extra+=("$1"); shift ;;
  esac
done

# Your session's name: --as, else OURO_SESSION. It goes into comments and markers, so it is kept plain.
session=${as:-${OURO_SESSION:-}}
if [ -n "$session" ] && ! [[ $session =~ ^[A-Za-z0-9._-]+$ ]]; then
  say "a session name uses letters, digits, dots, underscores and dashes: '$session' does not."; exit 2
fi
if [ "$take_over_set" = 1 ]; then
  [ -n "${take_over//[[:space:]]/}" ] || { say "--take-over needs a reason, such as --take-over \"the claimant stopped; this is its plan\"."; exit 2; }
  [ -n "$session" ] || { say "--take-over needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
fi

# The message a merge lands with: "<title> (#n)" and the body without AI or bot credit lines.
AI_CREDIT='^[[:space:]]*[A-Za-z-]+-by[[:space:]]*:.*(\[bot\]|(^|[^A-Za-z0-9])(copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)([^A-Za-z]|$))'
merge_message() {
  local pr=$1
  if msg_subject=$(gh pr view "$pr" --json number,title --jq '"\(.title) (#\(.number))"' 2>/dev/null); then
    msg_body=$(gh pr view "$pr" --json body --jq .body)
  else
    msg_subject="$title"
    msg_body=$(cat "$body_file")
  fi
  msg_body=$(printf '%s\n' "$msg_body" | tr -d '\r' | grep -v -i -E "$AI_CREDIT" | cat -s || true)
}
# gh pr merge <flags> <pr> with that message.
merge_with_message() {
  local pr=${*: -1} flags=("${@:1:$#-1}")
  merge_message "$pr"
  run gh pr merge "${flags[@]}" --subject "$msg_subject" --body "$msg_body" "$pr"
}

# How many checks <base> requires in <owner/repo>, from branch protection and rulesets. With none, GitHub's auto-merge merges
# at once, before any check has run, so wait for the PR's checks instead (merge_after_checks).
# A failed call counts as 0, the safe direction: wait for the checks rather than merge at once.
required_checks() {
  local a b
  a=$(gh api "repos/$1/branches/$2" --jq '(.protection.required_status_checks.contexts // []) | length' 2>/dev/null) || a=0
  b=$(gh api "repos/$1/rules/branches/$2" --jq '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks | length] | add // 0' 2>/dev/null) || b=0
  case $a in ''|*[!0-9]*) a=0 ;; esac
  case $b in ''|*[!0-9]*) b=0 ;; esac
  echo $((a + b))
}
# merge_after_checks <pr url> <merge flags...>: wait for whatever checks the PR runs, and merge only if they pass.
merge_after_checks() {
  local pr=$1 n; shift
  # Give Actions up to a minute to register the PR's checks before deciding it has none.
  for _ in 1 2 3 4 5 6; do
    gh pr checks "$pr" 2>&1 | grep -q "no checks reported" || break
    sleep 10
  done
  # Once a minute: every agent's calls come out of one GitHub quota.
  if gh pr checks "$pr" --watch --fail-fast --interval 60 >&2; then
    merge_with_message "$@" "$pr"
  elif gh pr checks "$pr" 2>&1 | grep -q "no checks reported"; then
    merge_with_message "$@" "$pr"
  else
    n=$(gh pr view "$pr" --json statusCheckRollup --jq '[.statusCheckRollup[] | select(.conclusion == "FAILURE" or .conclusion == "TIMED_OUT" or .conclusion == "CANCELLED" or .conclusion == "STARTUP_FAILURE" or .conclusion == "ACTION_REQUIRED" or .state == "FAILURE" or .state == "ERROR")] | length' 2>/dev/null) || n=
    case $n in
      ''|*[!0-9]*|0) ;;
      *) say "a check failed: fix it, push, and rerun gh ouro-pr. Not merged."; return 1 ;;
    esac
    # The watch itself stopped (a network or sign-in hiccup), not a check.
    say "lost track of the checks before they finished. Not merged: rerun gh ouro-pr to keep waiting."
    return 1
  fi
}

if [ -n "$wait_pr" ]; then do_wait "$wait_pr" "$wait_for"; exit 0; fi

# `merge <pr>`: merge a pull request opened some other way, with the same message rules.
if [ "${merge_pr:-}" ]; then
  pr_url=$(gh pr view "$merge_pr" --json url --jq .url)
  pr_repo=${pr_url#https://github.com/}; pr_repo=${pr_repo%/pull/*}
  method=$(gh api "repos/$pr_repo" --jq 'if .allow_squash_merge then "--squash" elif .allow_merge_commit then "--merge" else "--rebase" end')
  waits=$(standing_wait "$pr_url")
  if [ -n "$waits" ] && [ -z "$done_waiting" ]; then
    say "not merged. A comment on it says: $waits"
    say "When that has ended, run: gh ouro-pr merge $pr_url --done-waiting \"<what came of it>\""
    exit 1
  fi
  if [ -n "$waits" ]; then run gh pr comment "$pr_url" --body "No longer waiting: $done_waiting"; fi
  warn_queue_replay "$pr_url"
  pr_base=$(gh pr view "$merge_pr" --json baseRefName --jq .baseRefName)
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  queue=$(gh api graphql -f owner="${pr_repo%%/*}" -f repo="${pr_repo##*/}" -f base="$pr_base" -f query='
query($owner:String!,$repo:String!,$base:String!){repository(owner:$owner,name:$repo){mergeQueue(branch:$base){id}}}' \
    --jq '.data.repository.mergeQueue != null' 2>/dev/null) || queue=false
  if [ "$queue" != true ] && [ "$(required_checks "$pr_repo" "$pr_base")" = 0 ]; then
    say "no check is required on $pr_base, so GitHub would merge at once: waiting for this PR's own checks, then merging."
    merge_after_checks "$pr_url" "$method" || exit 1
  elif err=$(merge_with_message --auto "$method" "$merge_pr" 2>&1); then
    say "auto-merge on: it merges itself when its checks pass."
  elif printf '%s' "$err" | grep -qiE "(clean|unstable) status"; then
    merge_with_message "$method" --delete-branch "$merge_pr"
  else
    say "could not merge: $err"
    exit 1
  fi
  exit 0
fi

if [ -n "$claim_cmd" ]; then
  git remote get-url origin >/dev/null 2>&1 || { say "run $claim_cmd from a clone of the repository."; exit 2; }
  name=$(gh repo view "$(git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner)
  if [ "$claim_cmd" = claim ]; then do_claim "$name" "$claim_issue" "$session"; else do_release "$name" "$claim_issue" "$session"; fi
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

# What goes to GitHub: HEAD, or its copies where a push rule refuses a credit line in it. Only commits GitHub doesn't have
# are copied, so a clone that never fetched this branch fetches it first. The title and body below come from the copies.
push=HEAD
if [ "$(credited_commits)" -gt 0 ] && push_refuses_credit "$origin_name" "$branch"; then
  git fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null || true
  credited=$(credited_commits)
  if [ "$credited" -gt 0 ]; then
    push=$(uncredited_tip --not "$base_oid" --remotes=origin)
    if [ "$(git rev-parse "$push^{tree}")" != "$(git rev-parse "HEAD^{tree}")" ]; then
      say "the copies without the credit line don't have the same files as your branch. Nothing was pushed or opened."
      exit 1
    fi
    say "$origin_name refuses commits that credit Copilot or a bot, and $credited of yours do. Publishing copies without that line: same files, authors and dates, ending at $(git rev-parse --short=12 "$push")."
    say "Your local branch is unchanged. Publish later commits from it with gh ouro-pr too, because a plain git push would be refused. If somebody else changes the branch on GitHub, carry on from origin/$branch instead."
  fi
fi
range="$base_oid..$push"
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
      # Keep the owner line the PR clock reads.
      task=$(git log --format=%b "$range" | grep -m 1 -E '^Desk-Task:' || true)
      [ -z "$task" ] || printf '\n%s\n' "$task"
    fi
  } >"$body_file"
  # Never publish an empty body: GitHub shows "No description provided", which helps no one.
  [ -s "$body_file" ] && grep -q '[^[:space:]]' "$body_file" || echo "$title." >"$body_file"
fi

# A fix names the check that now notices the break first (its Caught by line). A probe fixes nothing and skips it, and an
# open pull request was already published.
if [ -z "$url" ] && [ "$probe" != 1 ]; then
  check_caught_by "$title" "$branch" "$body_file"
fi

# A live claim by another session on an issue this PR is for refuses, or is taken over with --take-over, before anything is
# pushed. It reads the body as the author wrote it, so it runs before the one-writer check below rewrites closing keywords.
# A probe builds nothing and skips it; a pull request already open has been published, so there is nothing new to refuse.
if [ -z "$url" ] && [ "$probe" != 1 ]; then
  check_claims "$name" "$session" "$body_file"
fi

# One writer per issue: a second session opening a PR that closes an issue another open PR already closes makes a
# duplicate that is later closed by hand. Nothing is blocked: this PR still opens, but says "Relates to #n" instead of
# a closing keyword, and the other PR's link is printed so the two sessions can coordinate.
if [ -z "$url" ]; then
  closing='(close[sd]?|fix(e[sd])?|resolve[sd]?) +#[0-9]+'
  issues=$({ cat "$body_file"; git log --format=%B "$range"; } | grep -o -i -E "$closing" | grep -o -E '[0-9]+' | sort -un || true)
  if [ -n "$issues" ]; then
    open_prs=$(gh pr list --state open --limit 100 --json number,url,headRefName,body 2>/dev/null || echo '[]')
    for n in $issues; do
      other=$(printf '%s' "$open_prs" | jq -r --arg b "$branch" --arg n "$n" '[.[] | select(.headRefName != $b) | select((.body // "") | test("(?i)(close[sd]?|fix(e[sd])?|resolve[sd]?) +#" + $n + "([^0-9]|$)"))] | first | .url // empty')
      if [ -n "$other" ]; then
        say "$other is already open and closes #$n. This PR opens with \"Relates to #$n\" so the issue closes once, by that one. Coordinate with its writer or close one of the two."
        relaxed=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
        sed -E "s/(close[sd]?|fix(e[sd])?|resolve[sd]?) +#$n([^0-9]|\$)/Relates to #$n\3/Ig" "$body_file" >"$relaxed"
        body_file=$relaxed
      fi
    done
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

if [ "$probe" != 1 ]; then warn_queue_replay; fi

# Push without force. A rejected push means the remote moved: rebase or merge, then rerun.
if [ "$(git rev-parse "$push")" != "$(git rev-parse --verify --quiet "refs/remotes/origin/$branch" || true)" ]; then
  run git push --quiet -u origin "$push:refs/heads/$branch"
fi

probe_labels=()
if [ "$probe" = 1 ]; then probe_labels=(--label probe); fi
if [ -z "$url" ]; then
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
  if [ "$probe" = 1 ]; then run gh pr edit "$url" --add-label probe || say "could not add the probe label."; fi
fi

# A probe reads one CI result and is never merged, so it gets no auto-merge. Its author closes it once it is read.
if [ "$probe" = 1 ]; then
  say "probe: auto-merge stays off, because a probe is never merged. Read its CI result, then close it."
  echo "$url"
  exit 0
fi

# A wait on an open pull request stands through a push, so auto-merge stays off.
waits=$(standing_wait "$url")
if [ -n "$waits" ]; then
  say "pushed, with auto-merge left off. A comment on it says: $waits"
  say "When that has ended, run: gh ouro-pr merge $url --done-waiting \"<what came of it>\""
  echo "$url"
  exit 0
fi

# How this repository merges: a merge queue decides its own method; otherwise prefer squash.
# shellcheck disable=SC2016 # GraphQL variables, not shell ones
info=$(gh api graphql -f owner="${name%%/*}" -f repo="${name##*/}" -f base="$base" -f query='
query($owner:String!,$repo:String!,$base:String!){repository(owner:$owner,name:$repo){
  autoMergeAllowed squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed mergeQueue(branch:$base){id}}}' \
  --jq '.data.repository | [(.autoMergeAllowed|tostring), (.mergeQueue != null|tostring), (if .squashMergeAllowed then "--squash" elif .mergeCommitAllowed then "--merge" else "--rebase" end)] | join(" ")')
read -r auto queue method <<<"$info"

required=$(required_checks "$name" "$base")

if [ "$auto" != true ]; then
  say "GitHub offers no auto-merge in $name (private repository on a free plan)."
  say "Merge it the moment it is green: gh ouro-pr merge $url"
  echo "$url"
  exit 0
fi
if [ "$queue" = true ]; then
  run gh pr merge --auto "$url"
  say "auto-merge on: it joins the merge queue when its checks pass."
else
  # Without required checks, auto-merge would merge at once (or GitHub refuses it with "clean" or
  # "unstable status"). Then wait for whatever checks the PR does run, and merge only if they pass.
  if [ "$dry" = 1 ]; then
    if [ "$required" -gt 0 ]; then merge_with_message --auto "$method" "$url"; else say "no required checks: would wait for the PR's own checks, then merge"; fi
  elif [ "$required" -gt 0 ] && err=$(merge_with_message --auto "$method" "$url" 2>&1); then
    say "auto-merge on: it merges itself when its checks pass."
  elif [ "$required" -gt 0 ] && ! printf '%s' "$err" | grep -qiE "(clean|unstable) status"; then
    say "could not turn on auto-merge: $err"
    echo "$url"
    exit 1
  else
    say "auto-merge can't wait on anything here: waiting for this PR's own checks, then merging."
    sleep 10
    if ! merge_after_checks "$url" "$method" --delete-branch; then echo "$url"; exit 1; fi
  fi
fi
echo "$url"
}

# Read the whole script before running any of it. A test that needs only the functions loads it with OURO_PR_LIB=1.
if [ -z "${OURO_PR_LIB:-}" ]; then
  run_main_copy "$@"
  main "$@"
fi

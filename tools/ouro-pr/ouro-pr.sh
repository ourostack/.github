#!/usr/bin/env bash
# ouro-pr: publish the current branch as a pull request that merges itself when green.
#
# Install once (always runs the latest version from ourostack/.github main):
#   gh alias set --clobber ouro-pr '!f=$(mktemp) && gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$f" && bash "$f" "$@"'
# Then, from a finished, reviewed, locally validated branch:
#   gh ouro-pr                       # title and body from the commits
#   gh ouro-pr --title "..." --body-file - <<'EOF'   # your own text on the lines after it, then EOF
#   gh ouro-pr --dry-run             # print what it would do
# Text piped in like that never sits at a path another session might choose, as /tmp/body.md does; gh ouro-pr edit and
# gh issue comment take --body-file - too. If you need a file, make its folder with mktemp -d. It ends with the title and
# first line GitHub now has, so you can spot another session's text.
#
# Change the title or description of an open pull request, such as to name its reader, with the checks a new one gets:
#   gh ouro-pr edit <number-or-url> [--title "..."] [--body-file - <<'EOF']   # gh pr edit checks nothing, so CI fails later
#
# Any other flag of gh pr create, such as --label bug, is passed on. A word or flag that neither it nor this script knows is
# refused before anything is pushed (#1208). gh ouro-pr help prints this, and gh ouro-pr help <command> that command's help.
#
# Run from a clone (bash <clone>/tools/ouro-pr/ouro-pr.sh [flags]), it runs main's copy all the same: it fetches it
# first and runs the local copy only when GitHub cannot be reached, with a warning that says how old that copy is.
# Merge a PR opened some other way, with the same message rules:   gh ouro-pr merge <number-or-url> [-R owner/repo]
# For merge, wait, claim and release, a number uses -R/--repo, then GH_REPO, then the checkout. Use a URL without -R.
# On a checkless merge, a check nobody requires can still arrive after the merge.
#
# A doubt after the pull request is open, such as one more test somebody asked for: say so, and nothing merges it meanwhile.
#   gh ouro-pr wait <number-or-url> "<what>, because <why>"          # turns auto-merge off, takes it out of the merge
#                                                                    # queue and comments "Waiting for ..."
#   gh ouro-pr merge <number-or-url> --done-waiting "<what came of it>"  # ends the wait and merges
# It stands through later pushes until somebody ends it. With several, --which <comment> says which one ended, and it merges
# once they all have. One that is right as it is, and whose queue build failed on something a pull request behind it fixes, can
# stay in the queue with --stay-for <that one>, so the fix's build isn't restarted. --take-out says it has to come out.
#
# Something to add to a pull request that is already in a merge queue, where GitHub refuses a push:
#   The queued change is wrong or would hurt someone: take it out with gh ouro-pr wait, fix it, then end the wait.
#   It is right, and this is extra (docs, a test, a next step): leave it queued and open a second pull request. Taking
#   the first one out sends it to the back. If the extra needs the queued change or touches the same lines, commit it on a
#   branch from the queued one's last commit, push that branch now (git push -u origin HEAD) so the work is saved, link it
#   on the queued one, and open its pull request once that has merged:
#     gh ouro-pr watch <the queued one>, then git fetch origin, then
#     git rebase --onto origin/<target> <the queued one's last commit>, then git push --force-with-lease, then gh ouro-pr
#   gh ouro-pr status <number-or-url> says how long it has waited and how many are behind it.
#
# Wait for pull requests or runs without spending the allowance all our agents share (tools/ouro-pr/watch.sh):
#   gh ouro-pr watch <number-or-url>... [--all]            # until the first has merged or passed, or every one with --all
#   gh ouro-pr watch <number-or-url>... --comments         # the same, or until somebody writes on one
#   gh ouro-pr status <number-or-url>                     # where a pull request stands now
#
# Claim an issue before you build it, so two sessions never build the same fix:
#   gh ouro-pr status <issue>                            # claim, lapse, or the last release
#   gh ouro-pr status <issue-or-pr> --claim              # for programs: "ouro-claim-reader 4", then the claim line an issue gets
#   gh ouro-pr claim <issue> [--as name]                  # assigns you to it and keeps your claim in git, without a comment
#   gh ouro-pr claim <issue> --handing-out                # claims it to find a worker for it: the claim says nobody has started
#   gh ouro-pr claim <issue> --handing-out -- <command>   # the same, then starts the worker with <command>, and lets go if that fails
#   gh ouro-pr claim <issue> --renew                      # renews your own claim after checking the worker
#   gh ouro-pr claim <issue> --says "<notes>"             # puts your notes in your claim, in place of the ones before
#   gh ouro-pr claim <issue> --take-over "<reason>" --from <holder> # takes over the named holder's claim
# In a clone, <issue> can be a number. Its link, or owner/repo#12, works from any folder, so nothing is cloned to claim.
#   gh ouro-pr release <issue> "nothing was started"      # (also: unclaim) says you have stopped and what you left, such as
#                                                         # a branch or commit, and unassigns you
#   gh ouro-pr release <issue> --to <name> "<why>"       # hands the claim to that session without releasing it
# Your session's name is $OURO_SESSION, or --as. A claim stands until its session releases it, or until it lapses: no sign
# of life for claim_lapse_seconds (two hours). A sign of life is a push to a same-repository branch of an open PR that references the issue, a push to a
# branch of the same repository (never its default one) that somebody who can write to it linked on the issue since the
# session took it, or an explicit renewal. Other comments and edits do not renew it.
# A claim never stops a pull request: opening one for an open issue with a live claim by another
# session says who has it and tells them on the issue, with the link. --take-over "<reason>" takes the claim over instead.
# On an open pull request, a push to its same-repository branch counts too. A lapsed claim is said, and nobody is told. Claiming over one, or over
# one whose worker hasn't started, looks at its pushes again just before the claim goes up, and claims nothing if that session has been active since (#1428).
# It looks once more after the claim is up, and takes it back if a push came in between (#1458).
# OURO_PR_NOW (epoch seconds) replaces the clock; the tests use it.
# A probe, opened only to read a CI result, is a branch named probe/... or --probe: it gets the probe label and no
# auto-merge, and is never merged.
#
# One writer per issue: when another open PR already closes an issue this one closes (Fixes #n), it still opens this PR,
# turns the keyword into "Relates to #n" in its body, and prints the other PR's link to coordinate or close one.
#
# A closing word before an open pull request, here or in another repository, a colon included, would close that one when
# this merges. This PR still opens, with "Relates to" there in its body.
#
# One writer per advisory: a new PR that names a GHSA or RUSTSEC advisory another open PR names is refused before anything
# is pushed, unless --take-over "<reason>" says it is different work.
#
# Two reports of one fault share no issue number, so a new PR's files are compared with the other open ones (#964). When an
# earlier one changes mostly the same files (at least 60% of all the files either changes), the end of the output names it,
# three at most, unless this PR names it or builds on it. If it cannot compare, it says how to retry:
#   gh ouro-pr same-files <pull-request-url>     # compare the published pull request without changing it
# It never refuses or waits. Probes skip it.
#
# When this conflicts with a pull request already in the merge queue, the end of the output names it and its files, the front
# one first, three at most (#1156). It never refuses or waits, because one ahead may also leave the queue. Probes skip it.
#
# A fix says what catches it next time: a new PR whose title starts with a fix word (Fix..., Hotfix..., fix:), whose branch
# has a fix segment (fix/..., .../fix-...) or whose body fixes an issue (Fixes #n) is refused before anything is pushed
# unless its body has a "Caught by: <check>" line, or "Caught by: none, <why no check can>". Probes skip it.
#
# A new PR says who read it before it was published: a "Read by: <who, and what they found>" line in its body. Without one it
# adds "Read by: nobody but its writer." and publishes all the same. Either way, a PR nobody else read is told how to make
# it wait and get a reader. Probes skip it.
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

# Runs $2... for $1 seconds at most. Everything that starts is in one process group and has ended when this returns: Git leaves the programs it
# started running when it's killed. If this script is killed first, they end once the seconds are over. (Copilot's shell refuses "kill 0".)
# Ctrl-C reaches only the group this script is in, so it ends the others, and then itself by the same signal: a shell goes on after a command that just fails.
briefly() (
  group="" watcher="" seconds=$1; shift
  exec 3>&2 2>/dev/null # bash reports each group it ends
  end_both() { for job in $group $watcher; do kill -KILL -- "-$job" || true; done; }
  trap end_both EXIT
  for signal in INT TERM HUP; do trap "end_both; trap - EXIT $signal; exec sh -c 'kill -$signal \$\$'" "$signal"; done
  set -m
  "$@" </dev/null 2>&3 3>&- &
  group=$!
  (sleep "$seconds"; kill -KILL -- "-$group") >/dev/null 3>&- &
  watcher=$!
  set +m
  wait "$group"
)

# A copy saved in a clone never updates, and an old one keeps old rules: one without the claims lint opened pull
# requests whose text failed ouro-ui's Claims check. So every run starts main's copy, which the alias already
# fetched; this one fetches it (15 seconds at most) and runs it in its place unless the two are the same.
run_main_copy() {
  [ -z "${OURO_PR_MAIN:-}" ] || return 0
  local self=${BASH_SOURCE[0]} latest err status=0
  # The alias has just fetched this very file, under the name mktemp gives.
  case "${self##*/}" in tmp.*) [ -z "$(find "$self" -mmin -5 2>/dev/null)" ] || return 0 ;; esac
  latest=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-main.XXXXXX")
  err=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-err.XXXXXX")
  briefly 15 gh api -H "Accept: application/vnd.github.raw" repos/ourostack/.github/contents/tools/ouro-pr/ouro-pr.sh >"$latest" 2>"$err" || status=$?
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

# Most of this reads GitHub's answers with jq. Git for Windows doesn't come with it, and without it a claim that had lapsed looked
# like a failed read, so nobody could take the issue. There, a jq that's missing, too old or can't run is replaced by one fetched once,
# by its published checksum, and kept. jq for Windows ends each line with \r\n unless it's given -b, which came in 1.7, and the \r ends
# up in the last field read. watch.sh is a bash of its own, so the function is exported.
jq_version=1.8.2
jq_sum=a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627 # jq-windows-amd64.exe, which Windows 11 on Arm runs too
jq_ready() {
  local kept
  case $(uname -s) in
    MINGW*|MSYS*|CYGWIN*) ;;
    *) command -v jq >/dev/null 2>&1 || { say "jq isn't installed here, and this needs it. Install jq, then run this again."; return 1; }; return 0 ;;
  esac
  jq_program=$(type -P jq) && jq_works || {
    kept=${XDG_CACHE_HOME:-${HOME:-/tmp}/.cache}/ouro-pr jq_program=$kept/jq-$jq_version.exe
    if ! { jq_is_ours "$jq_program" || fetch_jq "$kept"; } || ! jq_works; then
      say "this needs jq 1.7 or later. There's none here that runs, and one couldn't be fetched, so nothing was read or changed. Install jq, then run this again."
      return 1
    fi
  }
  jq() { "$jq_program" -b "$@"; }
  export jq_program; export -f jq
}
jq_works() { [ "$("$jq_program" -b -n 1 2>/dev/null)" = 1 ]; }
jq_is_ours() { [ -f "$1" ] && [ "$(sha256sum <"$1" | cut -d' ' -f1)" = "$jq_sum" ]; }
# Two sessions can fetch it at once, so each has its own name until it's whole.
fetch_jq() (
  new=$jq_program.$$.$RANDOM
  trap 'rm -f "$new"' EXIT
  mkdir -p "$1" && curl -fsSL --retry 2 --max-time 60 -o "$new" "${OURO_PR_JQ_FROM:-https://github.com/jqlang/jq/releases/download/jq-$jq_version/jq-windows-amd64.exe}" &&
    jq_is_ours "$new" && chmod +x "$new" && { mv -f "$new" "$jq_program" 2>/dev/null || jq_is_ours "$jq_program"; }
)
say_watch() {
  say "to hear when it merges or needs you, without asking again and again, and what anyone writes on it: gh ouro-pr watch $1 --since $(date -u +%Y-%m-%dT%H:%M:%SZ). If an earlier wait on it gave you a --since, use that one. With several, it ends when the first one merges. If you have nothing to do until the last, add --all."
}
# The title and first line of prose as GitHub now has them, once: two sessions that share a body file can publish each
# other's text (ourostack/desk#3927). This only shows, and never refuses.
say_published() {
  [ -z "${published_said:-}" ] && [ "$dry" != 1 ] || return 0
  published_said=1
  local now pick kept=""
  # shellcheck disable=SC2016 # jq variables, not shell ones
  pick='((.body // "") | gsub("\r"; "") | gsub("(?s)<!--.*?-->"; "") | [split("\n")[] | select(test("\\S"))]) as $lines
    | ($lines | map(select(test("^\\s*#+\\s") | not))[0] // $lines[0] // "" | sub("^\\s+"; "")) as $first
    | "titled \"\(.title)\", and its description " + (if $first == "" then "is empty" else "starts \"\(if ($first | length) > 140 then $first[0:140] + "..." else $first end)\"" end)'
  now=$(gh pr view "$url" --json title,body --jq "$pick" 2>/dev/null) || now=$(rest_pull "$url" "$pick") || now=""
  [ -n "$now" ] ||
    { say "couldn't read the title and description back, so check that they're yours: gh pr view $url"; return 0; }
  [ -z "${text_unused:-}" ] || kept=" It was already open, so the title or description you gave wasn't used."
  say "on GitHub it's $now.$kept If that isn't what you meant to publish, replace it: gh ouro-pr edit $url --title \"...\" --body-file - <<'EOF'"
}
# The last lines, just above the address that ends the output: writers often keep only the last few (#754).
say_unread() {
  tell_claimants "$name" "$session" "$url"
  say_published
  if [ -n "${unread:-}" ] && [ "$dry" != 1 ]; then
    say "nobody but its writer has read this, by its \"Read by:\" line. If somebody has, name them there. If not, get a reader now, however small the change is and whatever tests pass: run gh ouro-pr wait $url \"a person: a reader, because nobody else has read it\", have a fresh agent read the issue and the diff, fix what it finds, put \"Read by: <who, and what they found>\" in the body with gh ouro-pr edit, then run gh ouro-pr merge $url --done-waiting \"<what they found>\". If it has merged by then, what the reader finds goes in a new pull request."
    unread=""
  fi
  say_same_files || true
  say_queue_clash
  say_too_long
}
# Some repositories limit how long their agent instructions may be. Their check says so minutes later, when the agent that
# opened this may have gone: ourostack/anyhoo#1661 stayed red for three hours over one line. This only tells, and never refuses.
say_too_long() {
  [ "$dry" != 1 ] && [ -z "${too_long_said:-}" ] && [ -f "$top/scripts/agents-md-budget.mjs" ] || return 0
  too_long_said=1
  local lines f at
  lines=$(git -C "$top" diff --name-only "$base_oid...HEAD" -- AGENTS.md CLAUDE.md GEMINI.md .github/copilot-instructions.md 2>/dev/null) && [ -n "$lines" ] || return 0
  # What was committed, because a loose file in the folder isn't in the pull request.
  at=$(mktemp -d "${TMPDIR:-/tmp}/ouro-pr-size.XXXXXX") && mkdir "$at/.github" || return 0
  for f in AGENTS.md CLAUDE.md GEMINI.md .github/copilot-instructions.md .github/agents-md-budget.json; do
    git -C "$top" show "HEAD:$f" >"$at/$f" 2>/dev/null || rm -f "$at/$f"
  done
  ! lines=$(cd "$at" && node "$top/scripts/agents-md-budget.mjs" 2>/dev/null) && [ -n "$lines" ] || return 0
  say "a check here will probably be red, and a rerun won't clear it: $lines"
  say "put that right and push before you go."
}
# The earlier open pull requests that change mostly the same files as this new one, closest first. It reads them after this
# one is published, for 30 seconds at most (OURO_PR_FILES_WAIT changes that). A list of files stops at 100, so the size
# of the other one comes from changedFiles. A fork's main isn't the branch this one is based on.
same_files_failed() {
  say "couldn't compare this pull request's files with the other open pull requests. Try: gh ouro-pr same-files $url"
  return 1
}
say_same_files() {
  { [ "${new_pr:-0}" = 1 ] && [ "$probe" != 1 ] && [ "$dry" != 1 ] || [ "${same_files_retry:-0}" = 1 ]; } &&
    [ -z "${same_files_said:-}" ] || return 0
  same_files_said=1
  local mine named commits found open data files count status=0 which="it" leave="both" close=""
  if [ "${same_files_retry:-0}" = 1 ]; then
    data=$(gh pr view "$url" --json url,title,body,baseRefName,files,changedFiles,commits 2>/dev/null) || { same_files_failed; return 1; }
    count=$(jq -er '.changedFiles | select(type == "number" and . > 0)' <<<"$data" 2>/dev/null) || { same_files_failed; return 1; }
    files=$(jq -ec '[.files[].path]' <<<"$data" 2>/dev/null) || { same_files_failed; return 1; }
    if [ "$(jq 'length' <<<"$files")" != "$count" ]; then
      files=$(gh api --paginate --slurp "repos/$name/pulls/${url##*/}/files?per_page=100" --jq '[.[][] | .filename]' 2>/dev/null) || { same_files_failed; return 1; }
    fi
    mine=$(jq -er --argjson count "$count" 'select(type == "array" and length == $count and all(.[]; type == "string" and length > 0)) | .[]' <<<"$files" 2>/dev/null) || { same_files_failed; return 1; }
    named=$(jq -er '[.title, .body // "", (.commits[] | .messageHeadline, .messageBody)] | join("\n")' <<<"$data" 2>/dev/null) || { same_files_failed; return 1; }
    commits=$(jq -er '[.commits[].oid] | join("\n")' <<<"$data" 2>/dev/null) || { same_files_failed; return 1; }
    base=$(jq -er '.baseRefName | select(type == "string" and length > 0)' <<<"$data" 2>/dev/null) || { same_files_failed; return 1; }
  else
    mine=$(git -c core.quotePath=false diff --name-only "$base_oid...HEAD" 2>/dev/null) && [ -n "$mine" ] || { same_files_failed; return 1; }
    named=$(printf '%s\n' "$title" && cat "$body_file" && git log --format=%B "$range") || { same_files_failed; return 1; }
    commits=$(git rev-list "$range") || { same_files_failed; return 1; }
  fi
  open=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-open.XXXXXX") || { same_files_failed; return 1; }
  briefly "${OURO_PR_FILES_WAIT:-30}" gh pr list --repo "$name" --state open --limit 300 --json number,title,url,files,changedFiles,headRefOid,headRefName,isCrossRepository >"$open" 2>/dev/null || status=$?
  if [ "$status" != 0 ]; then rm -f "$open"; same_files_failed; return 1; fi
  if ! jq -e 'type == "array" and all(.[]; (.number | type) == "number" and (.title | type) == "string" and
    (.url | type) == "string" and (.files | type) == "array" and (.changedFiles | type) == "number" and
    (.headRefOid | type) == "string" and (.headRefName | type) == "string" and (.isCrossRepository | type) == "boolean")' "$open" >/dev/null 2>&1; then
    rm -f "$open"; same_files_failed; return 1
  fi
  found=$(jq -r --arg url "$url" --arg base "$base" --arg repo "$name" --rawfile mine <(printf '%s' "$mine") --rawfile named <(printf '%s' "$named") --rawfile commits <(printf '%s' "$commits") '
      ($mine | split("\n")) as $mine | ($commits | split("\n")) as $commits | ($url | capture("/pull/(?<n>[0-9]+)$").n // null) as $n
      | [$named | match("(?<![\\w./-])(?:(?<at>[\\w.-]+/[\\w.-]+)#|#|https://github\\.com/(?<at2>[\\w.-]+/[\\w.-]+)/(?:pull|issues)/)(?<n>[0-9]+)"; "g").captures
          | map({(.name): .string}) | add | select((.at // .at2 // $repo) | ascii_downcase == ($repo | ascii_downcase)) | .n | tonumber] as $named
      | [.[] | select($n == null or .number < ($n | tonumber)) | . as $pr
          | select(($named | index($pr.number)) == null and ($commits | index($pr.headRefOid)) == null and (.isCrossRepository or .headRefName != $base))
          | ([.files[].path] | map(select(. as $f | $mine | index($f))) | length) as $both
          | select($both > 0) | . + {both: $both, part: ($both / (($mine | length) + .changedFiles - $both))} | select(.part >= 0.6)]
      | sort_by(-.part, .number)[:3][]
      | "  #\(.number) \(.title | gsub("[[:cntrl:]]"; " ")) (\(.both) of your \($mine | length) file\(if ($mine | length) == 1 then "" else "s" end)) \(.url)"' "$open" 2>/dev/null) || status=$?
  rm -f "$open"
  [ "$status" = 0 ] || { same_files_failed; return 1; }
  [ -n "$found" ] || return 0
  [[ $url != https://* ]] || close=": gh pr close $url"
  if [[ $found == *$'\n'* ]]; then
    which="one of them" leave="them all"
    say "these open pull requests already change mostly the same files:"
  else say "this open pull request already changes mostly the same files:"; fi
  printf '%s\n' "$found" >&2
  say "If $which fixes the same fault, comment there with what yours adds and close yours$close. If yours does something else, leave $leave open."
}
# The pull requests in the merge queue that commit $2 conflicts with, the front one first and three at most, into $1/found as
# "number<tab>title<tab>files", with how the queue merges in $1/method. It leaves out those GitHub says it can't merge as the
# queue stands because it has no build commit, and those behind this one. It moves no branch and changes no file. GitHub lists 100 files at most and no renamed
# file's old name, so one with more files or with a rename is compared whatever its list shows.
find_queue_clashes() {
  local number old at=0 size=8 refs=()
  old=$(git merge-base "$base_oid" "$2") && git -c core.quotePath=false diff --name-only --no-renames "$old" "$2" >"$1/mine" && [ -s "$1/mine" ] || return 0
  # shellcheck disable=SC2016
  gh api graphql --paginate -f owner="${name%%/*}" -f repo="${name##*/}" -f base="$base" -f query='
      query($owner:String!,$repo:String!,$base:String!,$endCursor:String){repository(owner:$owner,name:$repo){
        mergeQueue(branch:$base){configuration{mergeMethod} entries(first:100,after:$endCursor){pageInfo{hasNextPage endCursor}
          nodes{position state headCommit{oid} pullRequest{number title headRefOid changedFiles files(first:100){nodes{path changeType}}}}}}}}' >"$1/queue" || return 0
  jq -rs --rawfile mine "$1/mine" --arg this "${url##*/}" '
      ($mine | split("\n") | map(select(. != ""))) as $mine
      | [.[].data.repository.mergeQueue.entries.nodes[]?] | sort_by(.position)
      | .[:([.[].pullRequest.number | tostring] | index($this)) // length][]
      | select(.state != "UNMERGEABLE" or (has("headCommit") | not) or .headCommit != null) | .pullRequest
      | select(.changedFiles > 100 or any(.files.nodes[]; .changeType == "RENAMED" or (.path as $f | $mine | index($f))))
      | "\(.number)\t\(.headRefOid)\t\(.title | gsub("[[:cntrl:]]"; " "))"' "$1/queue" >"$1/rows" && [ -s "$1/rows" ] || return 0
  jq -rs '.[0].data.repository.mergeQueue.configuration.mergeMethod // ""' "$1/queue" >"$1/method"
  while IFS=$'\t' read -r number _; do refs+=("refs/pull/$number/head"); done <"$1/rows"
  (git_silently fetch -q --no-tags --refmap= --no-write-fetch-head --no-auto-maintenance "$base_remote" "${refs[@]}") || return 0
  # One that was pushed to since then wasn't fetched. Comparing it would make a partial clone fetch the whole history.
  cut -f2 "$1/rows" | GIT_NO_LAZY_FETCH=1 git cat-file --batch-check='%(objecttype)' | paste - "$1/rows" | sed -n $'s/^commit\t//p' >"$1/ahead"
  # A few at a time, so that the front ones, the likeliest to merge first, are known when time runs out.
  : >"$1/found"
  while [ "$at" -lt "$(wc -l <"$1/ahead")" ] && [ "$(wc -l <"$1/found")" -lt 3 ]; do
    sed -n "$((at + 1)),$((at + size))p" "$1/ahead" >"$1/some"
    conflicts_with "$2" "$1/some" >"$1/all"
    # What already conflicted with the main this branch started from isn't this one's doing.
    awk -F'\t' 'FILENAME == ARGV[1] { hit[$1]; next } $1 in hit' "$1/all" "$1/some" >"$1/again"
    conflicts_with "$old" "$1/again" >"$1/before"
    awk -F'\t' '
      FILENAME == ARGV[1] { before[$1, $3]; next }
      ($1, $3) in before { next }
      !($1 in n) { order[++count] = $1; title[$1] = $2 }
      ++n[$1] <= 3 { files[$1] = files[$1] (n[$1] > 1 ? ", " : "") $3 }
      END { for (i = 1; i <= count; i++) { k = order[i]; print k "\t" title[k] "\t" files[k] (n[k] > 3 ? " and " n[k] - 3 " more" : "") } }' "$1/before" "$1/all" >>"$1/found"
    at=$((at + size))
  done
  : >"$1/finished"
}
# Each file commit $1 conflicts in with each pull request in $2 ("number<tab>head<tab>title"), as "number<tab>title<tab>file".
# One Git for them all, because starting one each takes minutes on a busy Mac.
conflicts_with() {
  cut -f2 "$2" | sed "s/^/$1 /" | GIT_TERMINAL_PROMPT=0 git merge-tree --stdin --name-only --no-messages | tr '\0' '\n' |
    awk -F'\t' -v ahead="$2" '
      part == 0 { conflict = ($0 == "0"); getline row < ahead; split(row, pr, "\t"); part = 1; next }
      part == 1 { part = 2; next }
      $0 == "" { part = 0; next }
      conflict { print pr[1] "\t" pr[3] "\t" $0 }'
}
# In ouroboros two in three that conflicted with one ahead saw one merge, hours later, and were dropped after their writer had
# gone (#1156). One in three saw all of them come to nothing, so this only tells: it never refuses, waits or holds anything.
# It starts before the push, and at the end say_queue_clash waits 30 seconds more at most (OURO_PR_QUEUE_WAIT changes that).
# A failed read says nothing. A shallow clone lacks what it compares.
start_queue_clashes() {
  [ "$dry" != 1 ] && [ "$probe" != 1 ] && [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] || return 0
  queue_at=$(mktemp -d "${TMPDIR:-/tmp}/ouro-pr-queue.XXXXXX") || { queue_at=""; return 0; }
  set -m # a process group of its own, so that ending it ends the Git and gh it started too
  find_queue_clashes "$queue_at" "$(git rev-parse HEAD)" >/dev/null 2>&1 </dev/null &
  queue_pid=$!
  set +m
}
end_queue_clashes() {
  [ -n "${queue_at:-}" ] || return 0
  # All of it quiet: bash can say "No record of process" about the next command it starts after ending this group (#1348).
  { kill -- "-$queue_pid" || true; wait "$queue_pid" || true; rm -rf "$queue_at" || true; } 2>/dev/null
  queue_at=""
}
leave() {
  end_queue_clashes
  [ -n "$claims_tmp" ] || return 0
  rm -rf "$claims_tmp" 2>/dev/null || { sleep 0.2; rm -rf "$claims_tmp"; } # a Git that is just ending may have added to it
}
# After Ctrl-C the script waits for the command it runs, and then goes on if that one only failed. A subshell that writes has to say this again.
stop_on_interrupt() { trap 'exit 130' INT; }
say_queue_clash() {
  [ -n "${queue_at:-}" ] || return 0
  local watcher number title files links="" it="it" them="It" found="" method="" late="" again
  set -m # as above, so that its sleep ends too
  (sleep "${OURO_PR_QUEUE_WAIT:-30}" && : >"$queue_at/late" && kill -- "-$queue_pid") >/dev/null 2>&1 &
  watcher=$!
  set +m
  wait "$queue_pid" 2>/dev/null || true
  kill -- "-$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  found=$(head -n 3 "$queue_at/found" 2>/dev/null) || found=""
  if [ ! -e "$queue_at/finished" ] && [ -s "$queue_at/method" ] && [ -e "$queue_at/late" ]; then late=1; fi
  method=$(cat "$queue_at/method" 2>/dev/null) || method=""
  end_queue_clashes
  [ -z "$late" ] || [ -n "$found" ] || say "ran out of time comparing this with what is already in the merge queue, so it may conflict with one ahead of it."
  [ -n "$found" ] || return 0
  say "this conflicts with what is already in the merge queue, ahead of it:"
  while IFS=$'\t' read -r number title files; do
    printf '  #%s %s (%s) https://github.com/%s/pull/%s\n' "$number" "$title" "$files" "$name" "$number" >&2
    links="$links https://github.com/$name/pull/$number"
  done <<<"$found"
  [ -z "$late" ] || say "ran out of time comparing it with the rest, so there may be more."
  [[ $found != *$'\n'* ]] || { it="one of them"; them="Any of them"; }
  # A REBASE queue leaves merge commits out, and the resolved conflict with them.
  if [ "$method" = REBASE ]; then again="rebase this branch onto $base, resolve the conflict, push with --force-with-lease=<branch>:<the commit you last pushed>"
  else again="merge $base into this branch, resolve the conflict, push"; fi
  say "If $it merges first, GitHub can't merge this one and drops it from the queue. $them may also leave the queue without merging, so leave this one as it is. To hear what becomes of $([ "$it" = it ] && echo it || echo them): gh ouro-pr watch$links. If $it merged, $again, and run gh ouro-pr again."
}
run() { if [ "$dry" = 1 ]; then printf '[dry-run]' >&2; printf ' %q' "$@" >&2; echo >&2; else "$@"; fi; }
probe_description="Opened to read a CI result; never meant to merge"

# The first commit of $1..$2 that doesn't apply by itself on $1 with those before it, as a REBASE queue replays them, and the
# files it conflicts in. Nothing when they all apply, or when the whole branch conflicts, which GitHub says itself. Fails when
# it can't tell. It works in Git's own storage and changes no file.
replay_conflict() {
  local onto=$1 list commit out status
  list=$(git rev-list --reverse --topo-order --no-merges "$1..$2" 2>/dev/null) || return 1
  [[ $list == *$'\n'* ]] || return 0 # one commit replays exactly when the branch merges
  status=0; git merge-tree --write-tree "$1" "$2" >/dev/null 2>&1 || status=$?
  [ "$status" != 1 ] || return 0
  while read -r commit; do
    status=0
    out=$(git merge-tree --write-tree --name-only --no-messages --merge-base="$commit^" "$onto" "$commit" 2>/dev/null </dev/null) || status=$?
    case $status in
      0) onto=$out ;;
      1) printf '%s: %s\n' "$(git log -1 --format='%h (%s)' "$commit")" "$(sed 1d <<<"$out" | paste -sd, - | sed 's/,/, /g')"; return 0 ;;
      *) return 1 ;;
    esac
  done <<<"$list"
}
# Git, asking for no password or passphrase and printing nothing. It takes the place of the shell it runs in, so killing that
# stops Git: run it with briefly, with & or in ( ).
git_silently() {
  local ssh
  ssh=${GIT_SSH_COMMAND:-$(git config core.sshCommand || true)}
  [ -n "$ssh$(printenv GIT_SSH || true)" ] || ssh=ssh # Git prefers a command to GIT_SSH's program
  GIT_TERMINAL_PROMPT=0 exec env ${ssh:+"GIT_SSH_COMMAND=$ssh -o BatchMode=yes"} git "$@" >/dev/null 2>&1 </dev/null
}
# Fetches $2 from $1 into FETCH_HEAD and no other ref, asking for nothing and for 30 seconds at most (OURO_PR_FETCH_WAIT changes that).
fetch_briefly() { briefly "${OURO_PR_FETCH_WAIT:-30}" git_silently fetch -q --no-tags --refmap= "$1" "$2"; }
# The same for pull request $2 of $1, whose head is $3 and base branch $4, from a clone of that repository. A shallow one
# lacks the commits to compare, and fetching them can take the whole history.
replay_conflict_of() {
  local remote base
  [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] || return 1
  remote=$(git config --get-regexp '^remote\..*\.url$' 2>/dev/null | awk -v repo="$1" '
    { at = tolower($2); sub(/\/$/, "", at); sub(/\.git$/, "", at); whole = at; sub(/^.*github\.com(:[0-9]+)?[:\/]/, "", at) }
    at == tolower(repo) && at != whole { print $2; exit }')
  [ -n "$remote" ] || return 1
  fetch_briefly "$remote" "refs/heads/$4" || return 1
  base=$(git rev-parse FETCH_HEAD) || return 1
  # Asking a partial clone whether it has the head would make Git fetch the whole history for it, with no time limit.
  fetch_briefly "$remote" "refs/pull/$2/head" || return 1
  replay_conflict "$base" "$3"
}

# A conflict can be resolved on either side of a merge. For publication the local
# tip is authoritative; for `merge` the caller may be in an unrelated checkout.
warn_queue_replay() {
  local url=${1:-} target repo number method merges left right quoted merged="" count head conflict="" unsure=""
  if [ -z "$url" ]; then
    merges=$(git rev-list --parents --merges "$range") || return 0
    target=""
    while read -r _ left right _; do
      [ -n "$right" ] || continue
      if git merge-base --is-ancestor "$left" "$base_oid" || git merge-base --is-ancestor "$right" "$base_oid"; then
        merged=yes
        break
      fi
    done <<<"$merges"
    target=$base
    conflict=$(replay_conflict "$base_oid" HEAD) || unsure=yes
    [ -n "$merged$conflict$unsure" ] || return 0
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
    merged=$(gh api graphql -f owner="${repo%%/*}" -f repo="${repo##*/}" -F number="$number" -f query='
      query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
        baseRefName baseRefOid headRefOid mergeable mergeStateStatus mergeQueue{configuration{mergeMethod}}
        commits(last:100){totalCount nodes{commit{oid parents(first:2){nodes{oid}}}}}
      }}}' --jq '
      .data.repository.pullRequest
      | select(.mergeQueue.configuration.mergeMethod == "REBASE" and .mergeable != "CONFLICTING" and .mergeStateStatus != "DIRTY")
      | . as $pr | [.commits.nodes[].commit.oid] as $ids
      | select($pr.headRefOid and $ids[-1] == $pr.headRefOid and ($ids | all(. != null)))
      | any(.commits.nodes[].commit.parents.nodes | select(length == 2) | .[].oid; . as $side |
          $side and ($side == $pr.baseRefOid or (($ids | length) == $pr.commits.totalCount and ($ids | index($side)) == null)))
      | [(if . then "yes" else "no" end), $pr.commits.totalCount, $pr.headRefOid, ($pr.baseRefName // empty)] | map(tostring) | join(" ")' 2>/dev/null) || return 0
    [ -n "$merged" ] || return 0
    read -r merged count head target <<<"$merged"
    [ "$merged" = yes ] || merged=""
    if [ "$count" -gt 1 ]; then conflict=$(replay_conflict_of "$repo" "$number" "$head" "$target") || unsure=yes; fi
  fi
  [ -n "$merged$conflict$unsure" ] || return 0
  printf -v quoted '%q' "$target"
  if [ -n "$merged" ]; then
    say "Warning: the PR branch merged $target. The REBASE queue skips merge commits, so a resolved conflict can return."
  elif [ -n "$conflict" ]; then
    say "Warning: the REBASE queue replays each commit on $target by itself, and can't merge this one, though GitHub may call it mergeable."
  else
    say "Couldn't check that each commit applies to $target by itself, which its merge queue needs. That takes a clone of ${repo:-$name} with its whole history, a fetch that works, and Git 2.45 or newer."
    return 0
  fi
  if [ -n "$conflict" ]; then say "This commit conflicts there: $conflict"; fi
  say "If you pushed this branch's last commit yourself, keep the pull request. Make it one commit on the latest $target, resolve what conflicts, check the diff and retest. GitHub takes the push once it's out of the queue:"
  say "  git fetch origin && git reset --soft \"\$(git merge-base HEAD origin/$quoted)\" && git commit && git rebase origin/$quoted"
  say "  git push --force-with-lease=<branch>:<the commit you last pushed> origin <branch>"
  say "If you didn't, claim the pull request first, and right after that read which commit its branch is at (git ls-remote origin <branch>). Start from that commit, do the same, and name it in the lease. If the push is refused as stale and the pull request hasn't merged, somebody else has pushed, and their work stays. Fetch it. If their claim on the pull request or its issue is live, or they pushed in the last hour and haven't released their claim since (a bot or Desk itself never counts), leave it to them: save your work on another branch and say on the pull request where it is. If not, settle it again with what they pushed, check that all of their change is in the result, and push with the lease naming the exact commit you settled with. Write that commit down when you fetch, and don't look it up again: a newer one could be there by then. After a second refusal, stop and save your work the same way. Open a replacement only if GitHub won't let you push to the branch at all, for another reason than the queue or a stale lease: use git merge --squash with the PR head on a fresh branch from $target, and gh ouro-pr --base $quoted with \"Replaces #<the old one>\" in the description."
}

# The issues a pull request is for: those its body closes, fixes or resolves, and those it refs or relates to. Reads the
# body on stdin; $1 is owner/name. Another repository's #N never counts, so "fixes other/repo#4" is left out.
closing_issues() {
  local esc=${1//./\\.} text
  text=$(cat)
  { closes_here "$1" <<<"$text" | cut -f1
    grep -Eio "(^|[^[:alnum:]_])(refs|relates[[:space:]]+to)(:[[:space:]]*|[[:space:]]+)((${esc})?#|https://github\.com/${esc}/issues/)[0-9]+" <<<"$text" | grep -Eo '[0-9]+$'
  } | sort -un || true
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

# jq: what a text closes in repository $name, however it names it, as {n, ref}, where ref is what the text says.
# shellcheck disable=SC2016 # jq variables, not shell ones
closes_def='def closes: [match($re; "gi").captures[] | select(.name == "ref").string // empty] | unique[] | . as $ref
  | sub("^\\[.*\\]\\((?<u>.*)\\)$"; .u) | sub("^https://github\\.com/(?<r>[^/]+/[^/]+)/[a-z]+/"; .r + "#")
  | if startswith("#") then $name + . else . end | split("#")
  | select((.[0] | ascii_downcase) == ($name | ascii_downcase)) | {n: .[1], ref: $ref};'

# The issues in repository $1 that the text on stdin closes, as "number<tab>what the text says", one a line.
# shellcheck disable=SC2016 # jq variables, not shell ones
closes_here() { jq -Rrs --arg re "$closing_word" --arg name "$1" "$closes_def"' closes | "\(.n)\t\(.ref)"'; }

# The open pull requests the text on stdin would close, one a line, as written there. $1 is owner/name.
pulls_it_closes() {
  local ref at pull
  jq -Rrs --arg re "$closing_word" '[match($re; "gi").captures[] | select(.name == "ref").string // empty] | unique[]' | while IFS= read -r ref; do
    at=$(sed -E 's,^\[.*\]\((.*)\)$,\1,; s,^https://github\.com/([^/]+/[^/]+)/[a-z]+/,\1#,' <<<"$ref")
    case $at in '#'*) at="$1$at" ;; esac
    if pull=$(issue_now "${at%%#*}" "${at##*#}" --jq '.pull_request != null and .state == "open"' 2>/dev/null </dev/null); then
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

# The clock the claim rules read: OURO_PR_NOW (epoch seconds, set by the tests) or the time now.
now_epoch() { printf '%s' "${OURO_PR_NOW:-$(date +%s)}"; }

# Epoch seconds $1 as 14:05, or in the form $2, in UTC, with macOS's date or Linux's.
utc_time() { date -u -r "$1" "+${2:-%H:%M}" 2>/dev/null || date -u -d "@$1" "+${2:-%H:%M}"; }

# Epoch $1 as a UTC time, with its day when that isn't $2's.
utc_when() {
  if [ "$(utc_time "$1" %F)" = "$(utc_time "$2" %F)" ]; then utc_time "$1"; else utc_time "$1" "%Y-%m-%d %H:%M"; fi
}

# A claim with no sign of life for this long lapses. A sign of life is a push since the claim
# to an open PR that references the issue, or to a branch linked on it (issue_events). A claim that waits for
# one thing stands until that time too, but not for two hours more (claim_waits), so whoever holds it looks again before then.
claim_lapse_seconds=7200
# The first line of status --claim, "ouro-claim-reader <n>". It goes up whenever what decides the claim line changes (who holds a claim,
# what counts as a sign of life, the lapse, or the line's words), so a program that reads twice can tell both came from the same rules.
claim_reader_version=4
# The pushes in a page of a branch's activity that are somebody's work, newest first, each as "epoch|date". The merge keeper merges the default branch into
# open pull requests by itself, so its pushes show nothing about the worker (#1456). A full page ends with "epoch|more", the time of its oldest entry, because
# nobody can tell what came before.
# shellcheck disable=SC2016 # jq variables, not shell ones
worked_jq='[.[] | select(.activity_type != "branch_deletion" and .actor.login != "ouro-merge-keeper[bot]") | .timestamp] as $pushes
  | ($pushes[] | "\(fromdateiso8601)|\(.)"), (if length >= 100 then "\(.[-1].timestamp | fromdateiso8601)|more" else empty end)'
# Those lines for branch $2 of $1. Fails when GitHub's answer isn't a list: an empty answer isn't one that says there were no pushes. Asked afresh every
# time, because claim reads the pushes again seconds before it claims (still_free).
branch_pushes() {
  local got
  got=$(MS_DESK_GH_CACHE_TTL=1 gh api --method GET "repos/$1/activity" -f ref="refs/heads/$2" -F per_page=100 --jq "if type == \"array\" and all(.[]; (.timestamp | type) == \"string\" and (.activity_type | type) == \"string\") then \"read\", ($worked_jq) else empty end" </dev/null) || return 1
  [ "${got%%$'\n'*}" = read ] || return 1
  sed -e 1d -e '/^$/d' <<<"$got"
}
# What a claim says from --handing-out or release --to until its holder claims it itself (#1179). comment_events finds it by these words.
not_begun="eing handed to a worker, which has yet to say it has started."
# How long such a claim keeps an issue from everybody else. After it, whoever can start takes it (arimendelow/desk#891). UNSTARTED_MS in tools/pr-clock/red-owner.mjs is the same.
unstarted_seconds=1800
# How such a claim's line about that opens (say_takeable). A claim that says somebody is building doesn't have it.
take_it="Once nobody has started for half an hour, whoever can start now can take this issue, without asking: "

# The comments on an issue as "kind|session|login|epoch|created_at|url" lines, oldest first (a takeover line has the
# session it took the issue from in place of the login). A marker (<!-- ouro-claim: name --> to claim,
# <!-- ouro-claim-release: name --> to release, each a line of its own) makes a claim or release line, and a claim in a
# comment that opens "Taken over by <session> from <session>:" a takeover line, after a "by" line of the same form with its login; any other comment makes a note. A claim
# counts only from somebody who can write here, and so does the rest: anybody can comment. GitHub calls a private org
# member CONTRIBUTOR or NONE for some tokens, so the account every agent writes from also counts by name, as in
# tools/pr-clock/red-owner.mjs. A line "Ready for review: <commit link>" also makes a "ready|owner/name|held|epoch|commit|url" line,
# dated by the comment's last edit, because drains edit theirs. "held" is empty unless the comment also has a line that opens
# "Blocked" or "Waiting for", as Desk's drains write when the work isn't to be published yet. A link to a branch makes a
# "branch|names|owner/name|epoch|date|url" line, dated by its comment, or by the hand-on whose words it's in, with every name the link may mean, longest first and a space between: only
# GitHub knows whether lane/a_ is a branch or the end of _italics_, and where a branch's name ends and a folder's begins. A release that says more than
# "Released by <session>." also makes a "release-info" line, dated by its last edit, because the claim sends the next
# worker to it. A claim an older version handed on by editing it has a line "Handed on by <session> at <time>:" for each time. It
# makes the first holder's claim, dated by the comment, and a "handed" line each time, with who handed it on in place of the login, dated by that
# line but never after the last edit. One that still says its worker has yet to start ($not_begun) also makes a "handing" line. So a takeover posted before the edit still comes first, whoever reads it. Each text a claim
# has had that waits ("Look again by: <time>" and a line that opens "Blocked" or "Waiting for") or says what was "Checked:" also makes a "said" line, which claim_waits
# judges. A takeover with a line "<!-- ouro-tell: <session> -->" also makes a "tell" line, with that session in place of the login: it's to
# hear of the takeover in a comment, and that comment makes a "told" line. A line in a code fence is an example and never counts. gh's own jq reads the JSON and turns the dates into
# epoch seconds.
# shellcheck disable=SC2016 # jq variables, not shell ones
comment_jq='
  # The ways to say what the work waits for, with no look ahead, which the jq in gh refuses. A link to a part of a run or a pull request names the whole.
  def names_thing: "^([-*+] +)?(blocked( by| on)?|blocker|waiting (for|on)):? +((the )?(issue|pr|pull request|run) )?(\\[[^\\]]*\\]\\(|<)?(https://github\\.com/(?<r>[a-z0-9_.-]+/[a-z0-9_.-]+)/(?<k>issues|pull|actions/runs)/|(?<o>[a-z0-9_.-]+/[a-z0-9_.-]+)?#)(?<n>[0-9]+)($|[\\s\\x{a0}).,;:>\\x27\\x{2019}])";
  def names_form: "^([-*+] +)?(blocked( by| on)?|blocker|waiting (for|on)):? +(?<f>a (release|person|date)|something outside github): *\\S";
  def whole: gsub("(?<w>https://github\\.com/[a-z0-9_.-]+/[a-z0-9_.-]+/actions/runs/[0-9]+)[/?#][^\\s).,;>]*"; .w; "i")
    | gsub("(?<w>https://github\\.com/[a-z0-9_.-]+/[a-z0-9_.-]+/pull/[0-9]+)/(files|changes|checks|commits)\\b[^\\s).,;>]*"; .w; "i");
    def unfenced: reduce (split("\n")[] | rtrimstr("\r")) as $l ({open: null, out: []};
      ([$l | capture("^[ \\t]{0,3}(?<m>`{3,}|~{3,})").m] | first) as $m
      | if .open == null then (if $m then .open = $m else .out += [$l] end)
        elif $m and $m[0:1] == .open[0:1] and ($m | length) >= (.open | length) and ($l | test("^[ \\t]*[`~]+[ \\t]*$")) then .open = null
        else . end) | .out;
    # Every name a link to a branch may mean, longest first: whole, without the punctuation or words after it, and without each folder.
    def names: . as $r | [range(length; 0; -1) as $i | select($r[$i:] | test("^[._]*($|[/,;!(\u0027‘’“”…–—]|%2[Ff])")) | $r[:$i]];
    def handed: capture("^Handed on by (?<s>[A-Za-z0-9._-]+) at (?<t>[0-9T:-]+Z): ") | select(.t | try fromdateiso8601 catch null);
    def waits: any(.[]; test("^\\s*(blocked( by)?|blocker|waiting (on|for))([:.\\s]|$)"; "i"));
    # What ends a link: white space, visible or not, and what Markdown puts round one. No branch name has to hold any of it unescaped.
    "\\s\\p{Z}\\p{Cc}\\p{Cf}<>\\[\\]\"?#`*~^:|\\\\" as $ends
    | .[] | . as $c | ($c.user.login // "") as $who | (($c.body // "") | unfenced) as $lines
    | $c.created_at as $iso | ($iso | fromdateiso8601) as $t
    | [$lines[] | capture("^\\s*<!-- ouro-claim(?<r>-release)?: (?<s>[A-Za-z0-9._-]+) -->\\s*$")?] as $ms
    # Each hand-on written into the claim, with when it was, and each line with when it was said: the words of a hand-on are as late as it is.
    | [if ($ms | length) == 1 and ($ms[0].r | not) then $lines[] | handed | .at = ([$iso, ([.t, ($c.updated_at // $iso)] | min)] | max) else empty end] as $handed
    | (reduce $lines[] as $l ({i: 0, at: $iso, out: []};
        if .i < ($handed | length) and ([$l | handed] | length) > 0 then .at = $handed[.i].at | .i += 1 else . end | .out += [{l: $l, at}]) | .out) as $dated
    | ([($c.body // "") | capture("^Taken over by \\S+ from (?<f>[A-Za-z0-9._-]+): ").f] | first) as $from
    | (["OWNER", "MEMBER", "COLLABORATOR"] | index($c.author_association // "") != null or $who == "arimendelow") as $writer
    # A link that was edited away counted while it was there, so the earlier texts are read too.
    | (if $writer then ($dated[], (($c.was // [])[] | .body // "" | unfenced[] | {l: ., at: $iso})) | .at as $said | .l | split("https://github.com/")[1:][] | capture("^(?<repo>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/tree/(?<ref>(?:[^()\($ends)]|\\([^()\($ends)]*\\))+)")
          | ["branch", (.ref | names | join(" ")), .repo, ($said | fromdateiso8601), $said, $c.html_url, (if $c.sha then "@git" else $who end)] | join("|") else empty end),
      # The pull requests a claim names as its work, also in an earlier text: one whose own description no longer names the issue still counts.
      (if $writer and ($ms | length) == 1 and ($ms[0].r | not) then (($c.body // ""), (($c.was // [])[] | .body // "")) | unfenced[] | select(test("^(pull request|pr):? (#[0-9]+|https://github\\.com/[^ ]+/pull/[0-9]+)"; "i"))
          | scan("(?:https://github\\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/|(?:^|[ (])#)([0-9]+)") | ["pull", .[1], (.[0] // ""), $t, $iso, $c.html_url] | join("|") else empty end),
      (if $writer and $c.was == null and $c.node_id and ($c.updated_at // $iso) != $iso then ["edited", $c.node_id, "", $t, $c.updated_at, $c.html_url] | join("|") else empty end),
      (if $writer then
        ([$lines[] | capture("^\\s*Ready for review: https://github\\.com/(?<r>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/commit/(?<sha>[0-9a-f]{40})\\s*$")?] | last // empty
          | ["ready", .r, (if $lines | waits then "held" else "" end), (($c.updated_at // $c.created_at) | fromdateiso8601), .sha, $c.html_url] | join("|"))
      else empty end),
      if ($ms | length) == 0 or ($writer | not) then ["note", "", $who, $t, $iso, $c.html_url] | join("|")
      elif ($handed | length) > 0 then
        ($handed[0].s | (if $from then ["by", ., $who, $t, $iso, $c.html_url], ["takeover", ., $from, $t, $iso, $c.html_url] else ["claim", ., $who, $t, $iso, $c.html_url] end) | join("|")),
        (range($handed | length) as $i | ($handed[$i + 1].s // $ms[0].s) as $to | $handed[$i].at as $at
          | ["by", $to, $who], ["handed", $to, $handed[$i].s] | . + [($at | fromdateiso8601), $at, $c.html_url] | join("|"))
      else $ms[] | (if $from and (.r | not) then ["by", .s, $who, $t, $iso, $c.html_url] | join("|") else empty end),
        (if .r and any($lines[]; test("\\S") and (test("^\\s*<!-- ouro-claim(-release)?: [A-Za-z0-9._-]+ -->\\s*$") | not) and (test("^\\s*Released by [A-Za-z0-9._-]+\\.\\s*$") | not)) then
          ["release-info", .s, $who, (($c.updated_at // $c.created_at) | fromdateiso8601), $c.created_at, $c.html_url] | join("|") else empty end),
        ([(if .r then ["release", .s, $who] elif $from then ["takeover", .s, $from] else ["claim", .s, $who] end)[], $t, $iso, $c.html_url] | join("|")) end,
      (if $writer and ($ms | length) == 1 then $lines[] | capture("^<!-- ouro-tell: (?<f>[A-Za-z0-9._-]+) -->$") | ["tell", $ms[0].s, .f, $t, $iso, $c.html_url] | join("|") else empty end),
      (if $writer then ($c.body // "") | capture("^For (?<f>[A-Za-z0-9._-]+): (?<s>[A-Za-z0-9._-]+) took this issue over from you") | ["told", .s, .f, $t, $iso, $c.html_url] | join("|") else empty end),
      (if $writer and ($ms | length) == 1 and ($ms[0].r | not) and any($lines[]; test("^(Claimed by [A-Za-z0-9._-]+: b|B)'"$not_begun"'"))
        then ["handing", $ms[0].s, $who, $t, $iso, $c.html_url] | join("|") else empty end),
      # Each text the claim has had, oldest first, with what it said it waits for (claim_waits).
      (if $writer and ($ms | length) == 1 and ($ms[0].r | not) then
        [($c.was // [])[], {body: $c.body, at: ($c.updated_at // $iso)}] | length as $n | range($n) as $i | .[$i] as $v
        | (($v.body // "") | unfenced) as $l | ([$l[] | select((whole | test(names_thing; "i")) or test(names_form; "i"))] + [$l[] | select(test("^(blocked( by)?|blocker|waiting (on|for))([:. ]|$)"; "i"))] | first // "") as $why
        | ([$l[] | capture("^ {0,3}Look again by:[ \\t]*(?<d>[0-9]{4}-[0-9]{2}-[0-9]{2})(T(?<a>[0-9]{2}:[0-9]{2})Z| (?<b>[0-9]{2}:[0-9]{2})(Z| UTC))\\s*$")
          | (.d + "T" + (.a // .b) + ":00Z") as $m | (try ($m | fromdateiso8601) catch empty) | select(todateiso8601 == $m)] | max // 0) as $until
        | ([$why | whole | capture(names_thing; "i")
          | "\(if (.k // "" | ascii_downcase) == "actions/runs" then "run" else "issue" end) \(.r // .o // "") \(.n)"] | first) as $thing
        | (if $thing then $thing else ([$why | capture(names_form; "i") | "time " + (.f | ascii_downcase | gsub(" "; "-"))] | first // "") end) as $kind
        | [$l[] | select(test("^ {0,3}Checked: *\\S"))] as $checks | (if $why == "" then 0 else $until end) as $until
        | select($until > 0 or $checks != [] or $n > 1 or ($c.updated_at // $iso) != $iso) # a text that neither waits nor says what was checked changes nothing
        | ["said", $ms[0].s, $kind, ($v.at | fromdateiso8601), $until, $c.html_url, (if $i == $n - 1 then "now" else "" end), ($checks | tojson | @base64), ($why | @base64)] | join("|")
      else empty end)'

# The claims on issue $2 of $1 that are kept as commits in refs/ouro-claims/<issue>, as a JSON list in the form GitHub gives comments,
# oldest first; nothing when there are none. Such a claim needs no comment, which GitHub refuses our whole account once it has posted too
# many (#963). Each claim, takeover or release is a commit on the one before, with the comment's text as its message. "ouro-claim says <commit>"
# has new text for the claim in that commit, and "ouro-claim withdraws <commit>" takes that one back. Only somebody who can write
# to the repository can push there, so who they are isn't asked. Fails when what is there now can't be told.
commit_claims() {
  local commits
  commits=$(claim_commits "$1" "$2") || return 1
  [ -z "$commits" ] || fold_claims "$1" <<<"$commits"
}

# Those commits, newest first, one JSON line each. It asks git, because GitHub's list of a ref's commits can be behind what git has just taken. Where
# git can't be reached it asks GitHub which commit is newest, and for the list from that one, which can't be behind. No such ref is a 404, or a 409 in an
# empty repository. With claims_from it reads them there, in a repository they were fetched into. A read took up to 5 seconds on a busy Mac, so Git gets
# 15 (OURO_PR_CLAIMS_WAIT). A command reads many times, so once Git let that pass, or this account may not use Git there, the folder git_silent sends its
# other reads straight to GitHub.
# claims_tmp holds that and the repositories, so that nothing is left when a signal ends the shell that made one.
claims_from="" claims_tmp="" git_silent=""
claims_dir() { mktemp -d "${claims_tmp:-${TMPDIR:-/tmp}}/ouro-pr-claims.XXXXXX"; }
claim_commits() {
  local got=0 dir newest git_seconds=${OURO_PR_CLAIMS_WAIT:-15} began=$SECONDS
  if [ -n "$claims_from" ]; then commits_in "$claims_from"; return; fi
  if [ ! -d "$git_silent" ] && dir=$(claims_dir); then
    if git init -q --bare "$dir/git" 2>/dev/null && fetch_claims "$dir" "${OURO_PR_CLAIMS_GIT:-https://github.com}/$1.git" "$2"; then
      commits_in "$dir/git" || got=1
      rm -rf "$dir"
      return "$got"
    fi
    if [ -n "$git_silent" ] && { [ $((SECONDS - began)) -ge "$git_seconds" ] || grep -E 'Authentication failed|Repository not found|could not read Username' "$dir/said" >/dev/null 2>&1; }; then mkdir "$git_silent" 2>/dev/null || true; fi
    rm -rf "$dir"
  fi
  newest=$(gh api "repos/$1/git/ref/ouro-claims/$2" --jq .object.sha 2>&1) || case $newest in
    *"(HTTP 404)"*|*"(HTTP 409)"*) return 0 ;;
    *) printf '%s\n' "$newest" >&2; return 1 ;;
  esac
  [ -n "$newest" ] || return 1
  # The newest is there, so an answer with no commit in it is a failed read.
  newest=$(gh api --paginate "repos/$1/commits?sha=$newest&per_page=100" \
    --jq '.[] | {sha, at: .commit.committer.date, who: (.author.login // .commit.author.name), text: .commit.message} | tojson') && [ -n "$newest" ] || return 1
  printf '%s\n' "$newest"
}
commits_in() {
  git --git-dir="$1" rev-parse -q --verify refs/tip >/dev/null || return 0
  local got
  got=$(git --git-dir="$1" log --format='%x1e%H%x1f%ct%x1f%an%x1f%B' refs/tip) && [ -n "$got" ] || return 1
  jq -Rsc <<<"$got" 'split("\u001e")[1:][] | split("\u001f")
    | {sha: .[0], at: (.[1] | tonumber | todateiso8601), who: .[2], text: (.[3] | rtrimstr("\n") | rtrimstr("\n"))}'
}
fold_claims() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -cs --arg repo "$1" 'reverse | reduce .[] as $c ([];
    ([$c.text | capture("^ouro-claim (?<does>says|withdraws) (?<sha>[0-9a-f]{40})(\n(?<text>[\\s\\S]*))?$")] | first) as $on
    | if $on == null then . + [{sha: $c.sha, body: $c.text, created_at: $c.at, updated_at: $c.at, was: [], author_association: "MEMBER",
        user: {login: $c.who}, html_url: "https://github.com/\($repo)/commit/\($c.sha)"}]
      elif $on.does == "withdraws" then map(select(.sha != $on.sha))
      else map(if .sha == $on.sha then .was += [{body, at: .updated_at}] | .body = ($on.text // "") | .updated_at = $c.at else . end) end)'
}

# Issue $2 of $1 as it is now, read once for each claim, release, handover, status or published pull request. A gh that refuses a session's third look at the same
# thing counts the caller's own two looks at the issue, and then nothing was claimed and no worker started. It counts a claim's looks too, and then a worker that
# asked who had its issue was told nothing and let go of it. So this one is asked for as no repeat, and not from a copy.
issue_now() {
  local name=$1 n=$2
  shift 2
  MS_DESK_GH_CACHE_TTL=1 MS_DESK_GH_REPEAT_WINDOW=0 gh api "repos/$name/issues/$n" "$@"
}

# What filter $2 makes of the list at $1, 100 to a page. One page a call, because GitHub answers a page that hasn't changed for free, and a gh that
# refuses a session's repeated reads counts only the others: a claim reads the same comments four times or more, and every one matters. Each page
# starts with a word, because that gh can't keep an empty answer to compare the next with. It also answers from its own copy for a minute, unless told
# a second: a second look has to ask GitHub, or a claim made meanwhile on another machine goes unseen.
every_page() {
  local page got
  for ((page = 1; ; page++)); do
    got=$(MS_DESK_GH_CACHE_TTL=1 gh api "$1&per_page=100&page=$page" --jq "if type == \"array\" then . else error(\"no list\") end | (if length == 100 then \"more\" else \"last\" end), ($2)") || return 1
    case ${got%%$'\n'*} in more|last) ;; *) return 1 ;; esac # an answer that broke off
    printf '%s\n' "$got" | sed -e 1d -e '/^$/d' || return 1
    [ "${got%%$'\n'*}" = more ] || return 0
  done
}

# Both kinds' lines. A failed read of either fails, because what it missed may be a claim.
comment_events() {
  local kept
  every_page "repos/$1/issues/$2/comments?sort=created" "$comment_jq" && kept=$(commit_claims "$1" "$2") || return 1
  [ -z "$kept" ] || jq -r "$comment_jq" <<<"$kept"
}

# Those lines in the order they count, so a hand-on comes after everything posted up to then.
claim_events() {
  comment_events "$1" "$2" | awk -F'|' '$1 == "handed" { later = later $0 "\n"; next } { print } END { printf "%s", later }' | sort -s -t'|' -k4,4n | claim_waits "$1" "$2"
}

# From when a wait keeps a claim only by the rules below. One written before it keeps the time it had. Desk and tools/pr-clock/red-owner.mjs switch then too.
waits_strict_from=1798999200 # 2027-01-03T18:00:00Z
# Those events with each "said" line made into a "waits" line when its claim really waits, on issue $2 of $1. A wait keeps a claim when its first line names
# one thing: an issue, pull request or run, which counts while it's open and no later than its time, or a release, a person, a date or something outside
# GitHub, which counts until its time. That's once: a later time counts only with a "Checked:" line the claim has never had, whoever it waits for. Otherwise a worker who has gone
# keeps an issue for as long as somebody moves the time. A comment's earlier times are read from its edits.
# What can't be read makes a "maybe" line, and the claim is unknown, never free, while that could have kept it. Only what the holder said since taking the issue counts. Each of its claims
# that gives a time also makes a "timed|session|edited|until|allowed|url" line, where allowed is the time these rules give it before anybody looks at the thing, or 0.
claim_waits() {
  local events links held old="" lost=" " who edited until allowed url kind next repo num ended now grace known="" keep newest made floor lostold=""
  events=$(cat); now=$(now_epoch)
  printf '%s\n' "$events" | grep -v '^said|' | sed '/^$/d' || true
  links=$(claim_status "$now" "$claim_lapse_seconds" "" links <<<"$events")
  held=$(claim_status "$now" "$claim_lapse_seconds" "" held <<<"$events")
  [ -n "$links" ] || return 0
  # Live by the claim alone, it needs nothing more looked up than what it waits for now.
  awk -F'|' -v links=" $links" -v now="$now" -v lapse="$claim_lapse_seconds" '$1 ~ /^(claim|takeover|handed)$/ && index(links, " " $6 " ") && $4 + 0 > made { made = $4 + 0 } END { exit !(now - made > lapse) }' <<<"$events" && old=1
  # A hand-out nobody has started on is free long before that, so what it said earlier matters at once.
  [[ $(claim_status "$now" "$claim_lapse_seconds" "" worker <<<"$events") != 1\|\|* ]] || old=1
  for url in $links; do
    [ -n "$old" ] && [[ $url == *#issuecomment-* ]] || continue
    IFS='|' read -r who edited <<<"$(awk -F'|' -v url="$url" '$6 != url { next } $1 == "said" { at = $4; who = $2 } $1 ~ /^(claim|takeover|handed)$/ { made = $4 } END { if (at + 0 > made + 0) print who "|" at }' <<<"$events")"
    [ -n "$edited" ] || continue
    if newest=$(once "texts $url $edited" claim_texts "$1" "$url"); then events=$(awk -F'|' -v url="$url" '$1 != "said" || $6 != url' <<<"$events"; printf '%s\n' "$newest")
    # Nobody can tell what it said before that edit, so it may have stood until then.
    else
      lost+="$url "; made=$(awk -F'|' -v url="$url" '$6 == url && $1 ~ /^(claim|takeover|handed)$/ { print $4; exit }' <<<"$events")
      [ "${made:-$edited}" -ge "$waits_strict_from" ] || lostold=1
      printf 'maybe|%s|%s|%s||%s\n' "$who" "$held" "$edited" "$url"
    fi
  done
  # shellcheck disable=SC2016 # jq variables, not shell ones
  awk -F'|' '$1 == "said"' <<<"$events" | sort -s -t'|' -k4,4n | jq -Rrn --arg links " $links" --argjson from "$waits_strict_from" --argjson held "${held:-0}" --arg repo "$1" --arg n "$2" '
    ($repo | ascii_downcase) as $repo | reduce (inputs | split("|") | select(. as $e | $links | contains(" " + $e[5] + " ")) | select((.[3] | tonumber) >= $held)) as $e ({most: 0, checks: [], all: [], olds: []};
      ($e[3] | tonumber) as $at | ($e[4] | tonumber) as $until | ($e[7] | @base64d | fromjson) as $checks
      # A wait from before these rules keeps the time it had for as long as its own two lines stay as they were, whatever else the text says since.
      # Adding to a claim can move its notes to a newer claim, so any earlier text with the same lines will do.
      # One that is changed after the start keeps its old time, or the new one if that is sooner, until it is taken out.
      | "\($e[8])|\($until)" as $lines | ($at < $from or ($until > 0 and any(.olds[]; . == $lines))) as $old
      | (if $old and $until > 0 then .olds += [$lines] else . end)
      | ($e[2] | ascii_downcase | sub("^(?<k>issue|run)  "; "\(.k) \($repo) ") | if . == "issue \($repo) \($n)" then "" else . end) as $kind # its own issue is nothing to wait for
      | .most as $had # a later time needs a new "Checked:" line, also when it waits for something else
      | (if $until == 0 then $had elif $old then [$had, $until] | max
          elif $kind != "" and ($had == 0 or $until <= $had or ($checks - .checks | length) > 0) then $until else $had end) as $most
      | (.all | map(if .url != $e[5] or .next != null then . elif .old and ($old | not) and $e[8] != "" then .floor = "floor" | .until = (if $until > 0 then [.until, $until] | min else .until end) else .next = $at end)) as $before
      | .checks += $checks | .most = $most
      | .all = $before + [{who: $e[1], $at, $until, url: $e[5], $old, ok: ($old or $kind != ""), kind: (if $old then "" else $kind end), $most, next: null, floor: ""}])
    # What an earlier text waited for shows only whether the claim still stood when the next one was written. Each time is judged by what counted
    # when it was written, whatever a later "Checked:" line adds, and a newer, shorter wait does not cut short one from before these rules.
    | .most as $most | .all[] | select(.until > 0 and (.next == null or .ok))
    | [.who, .at, .until, (if .ok then [.until, .most, (if .next or .old then .most else $most end)] | min else 0 end), .url, .kind, (.next // ""), .floor] | map(tostring) | join("|")' |
  while IFS='|' read -r who edited until allowed url kind next floor; do
    [ -n "$next$floor" ] || printf 'timed|%s|%s|%s|%s|%s\n' "$who" "$edited" "$until" "$allowed" "$url"
    # When nobody can read what one of its holder's comments said before the rule, this wait may have stood since then, and keeps its old terms.
    [ -n "$next$floor" ] || [ -z "$lostold" ] || [ "$edited" -lt "$waits_strict_from" ] || printf 'maybe|%s|%s|%s||%s\n' "$who" "$edited" "$((until + claim_lapse_seconds))" "$url"
    [ "$allowed" -gt 0 ] || continue
    [ -z "$next" ] || [ -n "$old" ] || continue
    until=$allowed keep=waits
    # A wait ends at its time: only work gives a claim two more hours. One from before these rules keeps those it had.
    grace=0; [ -n "$kind" ] || grace=$claim_lapse_seconds
    if [[ $kind == issue\ * || $kind == run\ * ]] && { [ "$now" -le "$until" ] || [ -n "$old" ]; }; then
      # Each thing is asked about once.
      ended=$(awk -F'|' -v thing="$kind" '$1 == thing { print $2; exit }' <<<"$known")
      if [ -z "$ended" ]; then
        read -r ended repo num <<<"$kind"
        [ -n "$num" ] || { num=$repo repo=$1; }
        if [ "$ended" = run ]; then ended=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api "repos/$repo/actions/runs/$num" --jq 'if .status == "completed" then .updated_at | fromdateiso8601 elif (.status | type) == "string" then "open" else empty end' 2>/dev/null </dev/null)
        else ended=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api "repos/$repo/issues/$num" --jq 'if .state == "closed" then .closed_at | fromdateiso8601 elif (.state | type) == "string" then "open" else empty end' 2>/dev/null </dev/null); fi || ended=""
        [[ $ended =~ ^([0-9]+|open)$ ]] || ended=unread
        known+="$kind|$ended"$'\n'
      fi
      # What it waited for can end early, and its worker then has two hours to go on.
      case $ended in open) ;; unread) keep=maybe grace=$claim_lapse_seconds ;; *) [ "$ended" -ge "$until" ] || until=$ended grace=$claim_lapse_seconds ;; esac
    fi
    # Without its earlier texts, nobody can tell whether a later time counts.
    [[ $lost != *" $url "* ]] || keep=maybe
    if [ -n "$next" ]; then
      [ "$keep" = maybe ] || keep=stood
      until=$((until + grace)); [ "$until" -le "$next" ] || until=$next
      printf '%s|%s|%s|%s||%s\n' "$keep" "$who" "$edited" "$until" "$url"
    elif [ "$keep" = maybe ]; then printf 'maybe|%s|%s|%s||%s\n' "$who" "$edited" "$((until + grace))" "$url"
    # claim_status adds the lapse to every time it is given, so what has no such grace is given that much less.
    else printf 'waits|%s|%s|%s|%s|%s|%s\n' "$who" "$edited" "$((until + grace - claim_lapse_seconds))" "$(utc_time "$until" %Y-%m-%dT%H:%M:%SZ)" "$url" "$until"; fi
  done
}

# What command $2... prints, asked once a run for each key $1: an edit's texts never change, and a gh that refuses a session's repeated reads would
# otherwise refuse the third look one claim takes. A failure isn't kept.
once() {
  local key got
  if [ -z "$claims_tmp" ]; then "${@:2}"; return; fi
  key=$claims_tmp/once-$(cksum <<<"$1" | tr -d ' ')
  if [ -f "$key" ]; then cat "$key"; return 0; fi
  got=$("${@:2}") || return 1
  printf '%s\n' "$got" >"$key"
  printf '%s\n' "$got"
}

# The "said" lines of every text the claim in the comment at link $2 has had, for one edited since it was made: an edit counts only when the claim still stood
# then (ourostack/ouroboros#5867), and the list of comments shows only the newest text. Fails when GitHub doesn't give them all, or when there may be more than it lists.
claim_texts() {
  local id got
  id=$(gh api "repos/$1/issues/comments/${2##*#issuecomment-}" --jq .node_id 2>/dev/null </dev/null) && [ -n "$id" ] || return 1
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  got=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api graphql -f id="$id" -f query='query($id:ID!){node(id:$id){... on IssueComment{body createdAt updatedAt authorAssociation author{login} claimEdits:userContentEdits(first:100){totalCount nodes{editedAt diff}}}}}' --jq .data.node 2>/dev/null </dev/null) || return 1
  # shellcheck disable=SC2016 # jq variables, not shell ones
  got=$(jq -ce --arg url "$2" 'select(.claimEdits.totalCount > 0 and .claimEdits.totalCount < 100 and .claimEdits.totalCount == (.claimEdits.nodes | length) and all(.claimEdits.nodes[]; .diff != null and .editedAt != null) and (.body | type) == "string") | (.claimEdits.nodes | sort_by(.editedAt)) as $all
    | [{body, created_at: .createdAt, updated_at: .updatedAt, author_association: .authorAssociation, user: {login: .author.login}, html_url: $url,
        was: [$all[:-1][] | {body: .diff, at: .editedAt}]}]' <<<"$got") || return 1
  jq -r "$comment_jq" <<<"$got" | grep '^said|' || true
}

# An answer that is no list at all is a failed read, not one that says there is nothing.
text_edits() {
  local got
  got=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api graphql -f query="query{nodes(ids:[$1]){... on IssueComment{id body createdAt updatedAt authorAssociation author{login} linkEdits:userContentEdits(first:100){totalCount nodes{editedAt diff}}}}}" --jq '.data.nodes' 2>/dev/null </dev/null) || return 1
  jq -e 'type == "array"' >/dev/null 2>&1 <<<"$got" || return 1
  printf '%s\n' "$got"
}

# The "branch" lines of the texts that trusted comments written since $1 had before they were edited, from events on stdin: a link that was edited away counted
# while it was there. What GitHub doesn't give may have had one, which matters no longer than two hours after the edit, as a "more" line says.
edited_links() {
  local edited ids got
  edited=$(awk -F'|' -v held="$1" '$1 == "edited" && $4 + 0 >= held + 0')
  [ -n "$edited" ] || return 0
  ids=$(awk -F'|' '{ printf "%s\"%s\"", (NR > 1 ? "," : ""), $2 }' <<<"$(tail -n 100 <<<"$edited")")
  got=$(once "links $edited" text_edits "$ids") || got="[]"
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -c --arg edited "$edited" '[.[]? | select(. != null)] as $got | [$edited | split("\n")[] | split("|") | . as $e | ($got | map(select(.id == $e[1]))[0]) as $c
    | if $c and $c.linkEdits.totalCount > 0 and $c.linkEdits.totalCount < 100 and $c.linkEdits.totalCount == ($c.linkEdits.nodes | length) and all($c.linkEdits.nodes[]; .diff != null and .editedAt != null) and ($c.body | type) == "string"
      then {body: $c.body, created_at: $c.createdAt, updated_at: $c.updatedAt, author_association: $c.authorAssociation, user: {login: $c.author.login}, html_url: $e[5], was: [$c.linkEdits.nodes[] | {body: .diff, at: .editedAt}]}
      else {lost: $e[4]} end]' <<<"$got" | { read -r got; jq -r '.[] | select(.lost) | "more|||\(.lost | fromdateiso8601)|more|"' <<<"$got"; jq -c 'map(select(.lost | not))' <<<"$got" | jq -r "$comment_jq" | grep -E '^(branch|pull)[|]'; } || true
}

# The open PRs with heads in this repository that reference issue $2 (they close, fix or resolve it, or refs, relate to or say they are part of it), and $2 itself when it's such an open PR, as
# "push|how||epoch|date|url" lines, where how is "fixes" for one that closes, fixes or resolves it, "own" for $2 itself, and empty for the
# others. Publishing doesn't count "part of" (closing_issues): a larger issue's holder keeps it, and hears nothing of each piece.
# A body can name the issue by number, as owner/repo#number or by its link, as GitHub allows. They're dated by GitHub's
# own record of the last push to each PR's branch. A push since a claim is a sign of life. A commit's date isn't used: it can
# be any time its writer's clock said (#532). Everything claiming reads or writes goes over REST, because GraphQL's allowance
# runs out on its own (#744). A PR whose pushes can't be read gives an "unread" line of the same form, because a claim that looks old
# may still be live, and one with no push on record a "quiet" line. A fork's pushes cannot keep another repository's claim live.
open_pr_pushes() {
  local name=$1 n=$2 refs url head_repo ref how dated issue
  issue="(:[ \\t]*|[ \\t]+)((${name//./[.]})?#|https://github[.]com/${name//./[.]}/issues/)$n([^0-9]|\$)"
  refs=$(every_page "repos/$name/pulls?state=open" '.[] | if (.html_url | type) == "string" and has("body") and has("head") then . else error("a field is missing") end | {html_url, body, head: {ref: .head.ref, repo: {full_name: .head.repo.full_name}}} | tojson') || return 1
  # Picked out here, because a gh that keeps answers keeps one for each filter: a run that claims ten issues would ask ten times.
  # shellcheck disable=SC2016 # jq variables, not shell ones
  refs=$(jq -r '
    select((.head.repo.full_name // "" | ascii_downcase) == ("'"$name"'" | ascii_downcase)) |
    (.html_url | endswith("/pull/'"$n"'")) as $own | select($own or ((.body // "") | test("(?i)\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)'"$issue"'"))) | [.html_url, (.head.repo.full_name // empty), .head.ref,
      (if $own then "own" elif (.body | test("(?i)\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)'"$issue"'")) then "fixes" else "" end)] | select(length == 4) | @tsv' <<<"$refs") || return 1
  while IFS=$'\t' read -r url head_repo ref how; do
    [ -n "$url" ] || continue
    [ "${3:-}" != checked ] || printf 'checked|%s|%s|0||\n' "$ref" "$head_repo"
    # Asked of GitHub every time, as every_page's lists are: claim reads the pushes again seconds before it claims (still_free).
    # shellcheck disable=SC2016 # jq variables, not shell ones
    dated=$(branch_pushes "$head_repo" "$ref") || { printf 'unread|%s||0||%s\n' "$how" "$url"; continue; }
    [ -n "$dated" ] || { printf 'quiet|%s||0||%s\n' "$how" "$url"; continue; }
    push_lines "$how" "$url" <<<"$dated"
  done <<<"$refs"
}

# What worked_jq gives, as a "push|how||epoch|date|url" line for each push, and "more|how||epoch|more|url" when there may be pushes before that time.
push_lines() {
  awk -v how="$1" -v url="$2" 'NF { print (/[|]more$/ ? "more" : "push") "|" how "||" $0 "|" url }'
}

# The branch a link calls $1, with its escapes read. Fails when Git allows no such name.
branch_called() {
  local ref
  [[ ! "$1" =~ %([^[:xdigit:]]|$|[[:xdigit:]]([^[:xdigit:]]|$)) && ! "$1" =~ %([01][[:xdigit:]]|7[fF]) ]] || return 1
  ref=$(printf '%b' "${1//%/\\x}")
  git check-ref-format "refs/heads/$ref" >/dev/null 2>&1 && printf '%s' "$ref" | iconv -f UTF-8 -t UTF-8 2>/dev/null
}

# What bears on an issue's claim, oldest first: its comments, then the pushes to open PRs that reference it. A failed
# read of the comments fails the call; a failed read of the PRs or their pushes is said, and is an "unread" line. When the
# claim would otherwise look lapsed, or its worker has yet to start, the pushes to this repository's branches linked since its holder took the issue come last, renewals
# included: a worker links its branch once. The default branch doesn't count, because everybody's merges move it, and deleting a
# branch is no push, though GitHub lists it as the branch's newest activity. Their lines have "branch" for how, because no pull
# request is open. Anybody who can write here may link one: every agent has the same login, so nothing shows whose branch it is.
# When they aren't read, a "linked" line says so, because the claim's last sign of life may then be later than the one given.
# Given claim_events lines as $3, it uses those and reads only the pushes.
issue_events() {
  local events held now lapse=$claim_lapse_seconds
  events=$(open_events "$@") || return 1
  printf '%s\n' "$events"
  now=$(now_epoch)
  # Before it's called lapsed, the pull requests that have closed since are read too: a push to one of them may have kept it.
  # So it is before a hand-out counts as not started.
  [[ $(claim_status "$now" "$lapse" <<<"$events") == lapsed\|* || $(claim_status "$now" "$lapse" "" worker <<<"$events") == 1\|\|* ]] || return 0
  held=$(claim_status "$now" "$lapse" "" held <<<"$events")
  closed_pr_pushes "$1" "$2" "$held" || { say "could not read the pushes to closed PRs that reference #$2."; printf 'unread|||0||\n'; }
  named_pr_pushes "$1" "$held" <<<"$events"
  rewritten_pr_pushes "$1" "$2" "$held" || { say "could not read which PRs referenced #$2 before."; printf 'unread|||0||\n'; }
}

# The pushes, as open_pr_pushes gives them, to pull requests closed since $3 that reference issue $2. A pull request's pushes came before it closed, so what
# a full page leaves out is no newer than its last entry.
closed_pr_pushes() {
  local name=$1 n=$2 refs url head_repo ref until dated issue
  issue="(:[ \\t]*|[ \\t]+)((${name//./[.]})?#|https://github[.]com/${name//./[.]}/issues/)$n([^0-9]|\$)"
  refs=$(MS_DESK_GH_CACHE_TTL=1 gh api "repos/$name/pulls?state=closed&sort=updated&direction=desc&per_page=100" --jq 'if type == "array" and all(.[]; (.html_url | type) == "string" and (.updated_at | type) == "string" and has("closed_at") and has("body") and has("head")) then "read" else empty end, (if length == 100 then "more\t\(.[-1].updated_at | fromdateiso8601)" else empty end),
    (.[] | select(.closed_at != null and (.closed_at | fromdateiso8601) >= '"$3"' and (.head.repo.full_name // "" | ascii_downcase) == ("'"$name"'" | ascii_downcase)
      and ((.html_url | endswith("/pull/'"$n"'")) or ((.body // "") | test("(?i)\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)'"$issue"'")))) | [.html_url, .head.repo.full_name, .head.ref, (.closed_at | fromdateiso8601)] | @tsv)' 2>/dev/null </dev/null) || return 1
  [ "${refs%%$'\n'*}" = read ] || return 1 # an answer that is no list
  refs=$(sed 1d <<<"$refs")
  while IFS=$'\t' read -r url head_repo ref until; do
    [ -n "$url" ] || continue
    if [ "$url" = more ]; then printf 'more|||%s|more|\n' "$head_repo"; continue; fi
    dated=$(branch_pushes "$head_repo" "$ref" 2>/dev/null </dev/null) || return 1
    # What came to its branch after it closed isn't its own.
    awk -F'|' -v until="$until" '$2 == "more" || $1 + 0 <= until + 0' <<<"$dated" | push_lines closed "$url"
  done <<<"$refs"
}

# The pushes to the pull requests that the holder's claims since $2 have named as their work, from events on stdin, in the same form. A number can be an
# issue's, which has none.
named_pr_pushes() {
  local name=$1 held=$2 events links number got url head_repo ref until dated
  events=$(cat)
  links=$(claim_status "$(now_epoch)" "$claim_lapse_seconds" "" links <<<"$events")
  while read -r number; do
    [ -n "$number" ] && [[ $'\n'$events$'\n' != *"/pull/$number"$'\n'* ]] || continue
    if ! got=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} MS_DESK_GH_CACHE_TTL=1 gh api "repos/$name/pulls/$number" --jq 'select(. != null and (.html_url | type) == "string" and has("closed_at") and has("head")) | [.html_url, (.head.repo.full_name // "none"), (.head.ref // "none"), (if .closed_at then .closed_at | fromdateiso8601 else "open" end)] | @tsv' 2>/dev/null </dev/null); then
      # Why it failed is asked apart, because a gh can write other lines beside its answer.
      got=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api "repos/$name/pulls/$number" 2>&1 >/dev/null </dev/null) || true
      [[ $got == *"HTTP 404"* ]] || printf 'unread|||0||\n'
      continue
    fi
    IFS=$'\t' read -r url head_repo ref until <<<"$got"
    [ -n "$ref" ] || { printf 'unread|||0||\n'; continue; }
    [ "$(tr '[:upper:]' '[:lower:]' <<<"$head_repo")" = "$(tr '[:upper:]' '[:lower:]' <<<"$name")" ] || continue
    [ "$until" = open ] || [ "$until" -ge "$held" ] || continue
    dated=$(branch_pushes "$head_repo" "$ref" 2>/dev/null </dev/null) || { printf 'unread|||0||\n'; continue; }
    awk -F'|' -v until="$until" 'until == "open" || $2 == "more" || $1 + 0 <= until + 0' <<<"$dated" | push_lines closed "$url"
  done <<<"$(awk -F'|' -v repo="$name" -v held="$held" -v links=" $links" '$1 == "pull" && index(links, " " $6 " ") && $4 + 0 >= held + 0 && ($3 == "" || tolower($3) == tolower(repo)) { print $2 }' <<<"$events" | sort -un)"
}

# The pushes to pull requests whose description named issue $2 and no longer does, until it stopped. Only the issue's timeline still has those.
rewritten_pr_pushes() {
  local name=$1 held=$3 seen ids got issue url head_repo ref until dated
  seen=$(every_page "repos/$name/issues/$2/timeline?" '.[] | if (.event | type) == "string" and (.event != "cross-referenced" or .source.issue) then . else error("a field is missing") end | select(.event == "cross-referenced") | .source.issue
    | if .pull_request == null or (.node_id and .updated_at and .repository.full_name) then . else error("a field is missing") end | select(.pull_request and (.repository.full_name // "" | ascii_downcase) == ("'"$name"'" | ascii_downcase) and (.updated_at | fromdateiso8601) >= '"$held"') | "\(.node_id) \(.updated_at)"' 2>/dev/null </dev/null) || return 1
  [ -n "$seen" ] || return 0
  seen=$(sort -u <<<"$seen")
  ids=$(awk '{ printf "%s\"%s\"", (NR > 1 ? "," : ""), $1 }' <<<"$(tail -n 100 <<<"$seen")")
  got=$(once "pulls $seen" pull_texts "$ids") || return 1
  # One GitHub doesn't give, or not with the words of every edit, may have named the issue until it last changed.
  jq -r --arg seen "$seen" '[.[]? | select((.body | type) == "string" and has("closedAt") and has("headRefName") and has("headRepository") and .textEdits and .textEdits.totalCount == (.textEdits.nodes | length) and .textEdits.totalCount < 100 and all(.textEdits.nodes[]; .diff != null and .editedAt != null)) | .id] as $whole
    | $seen | split("\n")[] | split(" ") | select(.[0] as $id | $whole | index($id) | not) | "more|||\(.[1] | fromdateiso8601)|more|"' <<<"$got" || return 1
  issue="\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)(:[ \\t]*|[ \\t]+)((${name//./[.]})?#|https://github[.]com/${name//./[.]}/issues/)$2([^0-9]|$)"
  # shellcheck disable=SC2016 # jq variables, not shell ones
  got=$(jq -r --arg names "$issue" --arg repo "$name" --argjson held "$held" --argjson now "$(now_epoch)" '.[]? | select(. != null and (.headRepository.nameWithOwner // "" | ascii_downcase) == ($repo | ascii_downcase))
    | select((.body // "") | test($names; "i") | not) | (.textEdits.nodes // [] | map(select(.editedAt)) | sort_by(.editedAt)) as $texts
    | ([$texts | to_entries[] | select(.value.diff // "" | test($names; "i")) | .key] | max) as $last | select($last != null)
    | ([($texts[$last + 1].editedAt // empty), (.closedAt // empty)] | map(fromdateiso8601) | min // $now) as $until | select($until >= $held)
    | [.url, .headRepository.nameWithOwner, .headRefName, $until] | @tsv' <<<"$got") || return 1
  while IFS=$'\t' read -r url head_repo ref until; do
    [ -n "$url" ] || continue
    dated=$(branch_pushes "$head_repo" "$ref" 2>/dev/null </dev/null) || return 1
    awk -F'|' -v until="$until" '$2 == "more" || $1 + 0 <= until + 0' <<<"$dated" | push_lines closed "$url"
  done <<<"$got"
}
pull_texts() {
  local got
  got=$(MS_DESK_GH_LOOP=${MS_DESK_GH_LOOP:-ouro-pr-claim} gh api graphql -f query="query{nodes(ids:[$1]){... on PullRequest{id number url body closedAt headRefName headRepository{nameWithOwner} textEdits:userContentEdits(first:100){totalCount nodes{editedAt diff}}}}}" --jq '.data.nodes' 2>/dev/null </dev/null) || return 1
  jq -e 'type == "array"' >/dev/null 2>&1 <<<"$got" || return 1
  printf '%s\n' "$got"
}

open_events() {
  local name=$1 n=$2 pushes events status now links names raw ref dated held main known seen author permission permissions="" eligible=""
  if [ $# -ge 3 ]; then events=$3; else events=$(claim_events "$name" "$n") || return 1; fi
  printf '%s\n' "$events"
  pushes=$(open_pr_pushes "$name" "$n" checked 2>/dev/null) || pushes="unread|||0||"
  case "$pushes" in *"unread|"*) say "could not read every push to the open PRs that reference #$n." ;; esac
  [ -z "$pushes" ] || printf '%s\n' "$pushes"
  case $'\n'"$events" in *$'\nbranch|'* | *$'\nedited|'*) ;; *) return 0 ;; esac
  now=$(now_epoch)
  held=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds" "" held)
  [ -n "$held" ] || return 0
  if [[ $(printf '%s\n%s\n' "$events" "$pushes" | claim_status "$now" "$claim_lapse_seconds") != live\|* || $(claim_status "$now" "$claim_lapse_seconds" "" worker <<<"$events") == 1\|\|* ]]; then
    raw=$(edited_links "$held" <<<"$events")
    [ -z "$raw" ] || { printf '%s\n' "$raw"; events+=$'\n'$raw; }
  fi
  links=$(awk -F'|' -v repo="$name" -v held="$held" '$1 == "branch" && tolower($3) == tolower(repo) && $4 >= held && !had[$2 FS $7]++ { print $2 "|" $7 }' <<<"$events")
  [ -n "$held" ] && [ -n "$links" ] || return 0
  status=$(printf '%s\n%s\n' "$events" "$pushes" | claim_status "$now" "$claim_lapse_seconds")
  # The branches of open pull requests here, whose pushes were just read.
  known=$(awk -F'|' -v repo="$name" '$1 == "checked" && tolower($3) == tolower(repo) { print $2 }' <<<"$pushes")
  # One made for a worker still to start is anybody's once nobody has begun (unstarted_since), so its links are looked up while it's live.
  case "$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds" "" worker)/$status" in "1||"*) ;; *"/live|"*)
    while IFS='|' read -r names author; do
      for raw in $names; do
        ref=$(branch_called "$raw") && grep -qxF -- "$ref" <<<"$known" && continue 2
      done
      printf 'linked|||0||\n'; return 0
    done <<<"$links"
    return 0 ;;
  esac
  while IFS='|' read -r names author; do
    [ -n "$names" ] || continue
    if [ "$author" = @git ]; then permission=write
    # A login that a company manages has an underscore before the company's short name.
    elif [[ ! "$author" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*(\[bot\])?$ ]]; then
      printf 'unread|||0||\n'; continue
    else
      permission=$(awk -F'|' -v author="$author" '$1 == author { print $2; exit }' <<<"$permissions")
      if [ -z "$permission" ]; then
        permission=$(gh api "repos/$name/collaborators/$author/permission" --jq .permission 2>/dev/null) || permission=unread
        case "$permission" in admin|maintain|write|read|triage|none) ;; *) permission=unread ;; esac
        permissions+="$author|$permission"$'\n'
      fi
    fi
    case "$permission" in admin|maintain|write) eligible+="$names"$'\n' ;; unread) printf 'unread|||0||\n' ;; esac
  done <<<"$links"
  [ -n "$eligible" ] || return 0
  links=$eligible
  main=$(gh api "repos/$name" --jq .default_branch 2>/dev/null) && [ -n "$main" ] || { printf 'unread|||0||\n'; return 0; }
  # The names already looked up: "live" for one with a push recent enough, and "old" for any other. An open pull request's
  # branch exists, so no folder of its name is a branch.
  seen=$'\n'$(awk '{ do print "old " $0; while (sub(/\/[^\/]*$/, "")) }' <<<"$known")$'\n'
  while IFS= read -r names; do
    # The first name with a push recent enough is the link's branch. An older push doesn't settle which name was meant: that branch
    # may be gone, and a shorter name may be the branch now. A name Git refuses, or with no activity, is no branch.
    # Git allows no branch under another's name, so a folder of the default branch is none, nor is a part of its name.
    for raw in $names; do
      ref=$(branch_called "$raw") || continue
      case "$ref/" in "$main/"*) continue ;; esac
      case "$main/" in "$ref/"*) continue ;; esac
      case "$seen" in
        *$'\n'"live $ref"$'\n'*) break ;;
        *$'\n'"old $ref"$'\n'*) continue ;;
      esac
      dated=$(branch_pushes "$name" "$ref" 2>/dev/null </dev/null) || {
        printf 'unread|||0||\n'; seen+="old $ref"$'\n'; continue
      }
      [ -n "$dated" ] || { seen+="old $ref"$'\n'; continue; }
      push_lines branch "https://github.com/$name/tree/$ref" <<<"$dated"
      if [[ ${dated%%$'\n'*} != *'|more' ]] && [ $((now - ${dated%%|*})) -le "$claim_lapse_seconds" ]; then seen+="live $ref"$'\n'; break; fi
      seen+="old $ref"$'\n'
    done
  done <<<"$links"
}

# Why the last sign of life claim_status gives for these issue_events lines may be too early. Fails when it's exact.
may_be_later() {
  case $'\n'"$1" in
    *$'\nlinked|'*$'\nunread|'* | *$'\nunread|'*$'\nlinked|'*) printf "not every linked branch was looked up, and a read failed" ;;
    *$'\nlinked|'*) printf "not every linked branch was looked up" ;;
    *$'\nunread|'*) printf "a read failed" ;;
    *) return 1 ;;
  esac
}

# The claim that stands on an issue, from issue_events on stdin, given "now" and the lapse in epoch seconds. The first
# claim stands until a release from its own session, a takeover that names it, or a claim made more than the lapse after
# it. A wait doesn't change who holds it, only until when that claim is live: do_claim posts no other claim meanwhile, and
# a comment shows only what it says now, so nobody could tell later whether a wait ran then. A claim is handed on only by the session that holds it then. Any other claim counts for nothing, so when two sessions claim together only the first has the issue. A push never
# decides who holds it, because a pull request's head commit keeps only the date of its last push. Its last sign of life is
# the latest of: the claim, a push after it that came while it still stood, and the time the claim says it waits until, which can be still to come. Once it has lapsed, only a claim brings it back, never a push. Other comments never count. Prints nothing when no claim stands,
# else "live|session|claimed_at|claim_url|last_activity", or the same with "lapsed" when the last sign is over the lapse,
# or "unknown" when it looks lapsed but the pushes could not be read. Given a session too, it prints instead the links of that
# session's claims that came second and that it hasn't released, one a line. With a fourth argument, a free issue gives
# "free|session|released_at|release_url|" for the last release that actually freed it, or "free||||" if never released.
# When that argument is "held", it prints only when the holder took the issue, in epoch seconds: its first claim, not its renewals. A free issue gives nothing then.
# When it is "links", it prints instead the links of the claims its holder made since it took the issue, oldest first.
# With "worker" there, it prints instead "<1 when that claim says its worker has yet to start>|<1 when that worker has claimed it all the same>".
# The worker has when, since the holder got the issue, one of its claims says something else, however the two landed. A claim that says so over
# the lapse after the one before it is for another worker, because --handing-out posts none while the claim before it stands.
claim_status() {
  local now=$1 lapse=$2 second=${3:-} include_release=${4:-} kind sess from epoch iso url events waiting begun="" says="" held=""
  local first="" hs="" hep="" hiso="" hurl="" hurls="" wait_ep wait_iso last_ep last_iso may claim_state lost="" released=""
  events=$(cat)
  waiting=$'\n'$(awk -F'|' '$1 == "handing" { print $2 "|" $6 }' <<<"$events")$'\n'
  while IFS='|' read -r kind sess from epoch iso url; do
    case $kind in
      claim|takeover)
        if [ -z "$hs" ] || [ "$sess" = "$hs" ] || [ $((epoch - hep)) -gt "$lapse" ] || [ "$kind|$from" = "takeover|$hs" ]; then
          [ "$sess" = "$hs" ] || hurls="" begun="" first=$epoch held=$epoch
          if [[ $waiting != *$'\n'"$sess|$url"$'\n'* ]]; then begun=1; elif [ -n "$hs" ] && [ $((epoch - hep)) -gt "$lapse" ]; then begun="" first=$epoch; fi
          hs=$sess; hep=$epoch; hiso=$iso; hurl=$url; hurls+="$url "; released=""
        elif [ "$sess" = "$second" ]; then lost+="$url"$'\n'
        fi ;;
      handed) if [ "$from" = "$hs" ]; then
          hs=$sess; hep=$epoch; hiso=$iso; hurl=$url; hurls="$url "; begun=1 first=$epoch held=$epoch
          [[ $waiting != *$'\n'"$sess|$url"$'\n'* ]] || begun=""
        fi ;;
      release)
        if [ -n "$hs" ] && [ "$sess" = "$hs" ]; then hs=""; hurls=""; begun=""; released="$sess|$iso|$url"; fi
        if [ "$sess" = "$second" ]; then lost=""; fi ;;
    esac
  done <<<"$events"
  if [ -n "$second" ]; then printf '%s' "$lost"; return 0; fi
  if [ "$include_release" = held ]; then printf '%s' "${hs:+$held}"; return 0; fi
  if [ "$include_release" = links ]; then printf '%s' "$hurls"; return 0; fi
  if [ -z "$hs" ]; then
    [ -z "$include_release" ] || printf 'free|%s|\n' "${released:-||}"
    return 0
  fi
  if [ "$include_release" = worker ]; then
    [[ $waiting != *$'\n'"$hs|$hurl"$'\n'* ]] || says=1
    printf '%s|%s|%s\n' "$says" "$begun" "$first"
    return 0
  fi
  # A push, or a wait written on the claim, counts only while the claim stands. One that comes after it has run out is often somebody else's, such as a
  # worker who took the pull request and then reads its own push as the old claim being alive. Every agent has the same login, so nothing else tells them
  # apart. So this walks over the signs of life in order, with two ends: the claim surely stands until "sure", and until "may" if what couldn't be read
  # kept it ("maybe" lines, and a full page of pushes, which says nothing of earlier ones). Between them nobody can tell.
  IFS='|' read -r last_ep last_iso wait_ep wait_iso may <<<"$(awk -F'|' -v who="$hs" -v urls=" $hurls" -v lapse="$lapse" '
      $1 == "push" { print $4 "|push|" $5 "|" $4 + lapse }
      $1 == "more" { print "0|maybe||" $4 + lapse }
      $2 != who || !index(urls, " " $6 " ") { next }
      $1 == "stood" || $1 == "maybe" { print $3 "|" $1 "||" $4 }
      $1 == "waits" { print $3 "|waits|" $5 "|" $4 + lapse }' <<<"$events" | sort -s -t'|' -k1,1n |
    awk -F'|' -v from="$hep" -v iso="$hiso" -v lapse="$lapse" -v strict="$waits_strict_from" '
      BEGIN { last = from; sure = may = from + lapse }
      $2 == "push" && $1 + 0 <= from + 0 { next }
      # A wait written before the rule keeps what it had, even when the claim had run out by then.
      { early = $2 != "push" && $1 + 0 < strict + 0 }
      ($1 + 0 <= may || early) && $4 + 0 > may { may = $4 + 0 }
      $2 == "maybe" || ($1 + 0 > sure && !early) { next }
      $2 == "push" { last = $1; iso = $3 }
      $2 == "waits" && $4 - lapse > wait { wait = $4 - lapse; until = $3 }
      $4 + 0 > sure { sure = $4 + 0 }
      END { print last "|" iso "|" wait + 0 "|" until "|" may }')"
  if [ "${wait_ep:-0}" -gt "$last_ep" ]; then last_ep=$wait_ep; last_iso=$wait_iso; fi
  if [ $((now - last_ep)) -le "$lapse" ]; then claim_state=live
  elif printf '%s\n' "$events" | grep '^unread|' >/dev/null; then claim_state=unknown
  elif [ "$now" -le "$may" ]; then claim_state=unknown
  else claim_state=lapsed; fi
  printf '%s|%s|%s|%s|%s\n' "$claim_state" "$hs" "$hiso" "$hurl" "$last_iso"
}

# A single machine-readable line on stdout. A failed read that could change the answer is an error, never a free issue. Pushes
# that can't be read matter only to a claim that looks lapsed: they never free an issue, and a fresh claim stands without them.
issue_status() {
  local name=$1 n=$2 state=$3 events status kind who since url last later
  if [ "$state" = closed ]; then printf 'closed %s#%s\n' "$name" "$n"; return 0; fi
  if ! events=$(issue_events "$name" "$n"); then
    say "could not read #$n's comments."; return 1
  fi
  status=$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds" "" yes)
  IFS='|' read -r kind who since url last <<<"$status"
  case $kind in
    live|lapsed)
      [ "$kind" != live ] || kind=claimed
      printf '%s %s since %s comment %s last-activity %s\n' "$kind" "$who" "$since" "$url" "$last"
      if [ -z "$(still_waits "$last" "$events")" ] && later=$(may_be_later "$events"); then say "$who may have been active on #$n after $last: $later."; fi ;;
    free)
      if [ -n "$who" ]; then printf 'free released-by %s at %s comment %s\n' "$who" "$since" "$url"; say_release "$name" "$url"
      else printf 'free no-release\n'; fi ;;
    *) say "could not read #$n's claim activity, so whether $who's claim from $since has lapsed is unknown."; return 1 ;;
  esac
}

# Why a claim whose last sign of life is $1 has lapsed, from its events ($2): a wait that ended is no activity.
lapsed_how() {
  if awk -F'|' -v at="$1" '$1 == "waits" && $5 == at { found = 1 } END { exit !found }' <<<"$2"; then printf 'its wait ended at %s' "$1"
  else printf 'no activity since %s' "$1"; fi
}

# When the claim whose last sign of life is $1 waits until that time and it's still to come, says so, for the end of a sentence about it.
still_waits() {
  local now; now=$(now_epoch)
  awk -F'|' -v at="$1" -v now="$now" '$1 == "waits" && $5 == at && $7 + 0 > now + 0 { found = 1 } END { exit !found }' <<<"$2" && printf ' It waits until %s at the latest, and is kept while it waits.' "$1"
  return 0
}

# The gh user whose newest claim or takeover is session $1's, from claim_events lines ($2), and the link to it.
claimant_user() { awk -F'|' -v who="$1" '($1 == "claim" || $1 == "by") && $2 == who { user = $3 } END { print user }' <<<"$2"; }

# Takes back session $3's claims on issue $2 that came second, given the issue's comments as claim_events lines ($4), so the page shows one owner.
drop_second_claims() {
  local name=$1 n=$2 session=$3 lost url
  lost=$(printf '%s\n' "$4" | claim_status 0 "$claim_lapse_seconds" "$session")
  for url in $lost; do
    if ! take_back "$name" "$n" "$session" "$url"; then say "your claim on #$n came second, but it could not be taken back ($url). It counts for nothing. Claiming again takes it back."
    elif [ "$dry" != 1 ]; then say "took back your claim on #$n, which came second, so the issue shows one owner."; fi
  done
}

# Takes this run's gh user off issue $2 for session $3. Sessions share GitHub accounts, so this may take off the user of a
# session that has just claimed the issue. A claim assigns after it's posted, so one posted after the read below assigns
# itself. One posted before it is seen here, and put back.
# A holder that runs claim again in the seconds before the removal assigns without claiming anew, and the same account can't tell that apart.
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

# A push is refused when another session's landed first, so git settles who is first by itself, as long as each session looks at what is there
# before it pushes. So a claim is only ever pushed onto commits it was judged against (may_claim), and what's left to settle afterwards is a
# claim in a comment: git couldn't take that one, and neither side stops the other. Each looks again after writing. The one in the comment
# gives way as soon as it sees one in git. The one in git waits for that, and gives way itself if the comment stays, because whoever wrote
# it may have looked before this one was there and been told yes.
mine=""     # the links of the claims this run has made on the issue
late=""     # those of them whose push got no answer
base=""     # the link of the claim that stood when the caller judged that this session may claim: a newer one is an answer to it
replaces="" # the holder this run takes the issue over from
guard=""    # the session that claims, while it does
again=""    # the command that repeats this claim, for a run that hands the issue out
renewal="your renewal" # what a claim that only the holder may make is called
let_go=1    # the exit status when the holder let the issue go before that claim, so say_begun can tell it from one GitHub refused
rival=""    # the last claim in a comment that this one gave way to, as "session|date|link"
gone=""     # the links of claims that were taken back, which GitHub can list for a moment more

# Reads issue $2's claims into looked.
looked=""
look() { looked=$(claim_events "$1" "$2"); }

# The claim that stands in looked, leaving out the ones taken back and those in $1: sets held, held_since and held_at, all empty when none does.
who_has() {
  IFS='|' read -r _ held held_since held_at _ <<<"$(awk -F'|' -v out=" $gone $1 " '$6 == "" || !index(out, " " $6 " ")' <<<"$looked" | claim_status "$(now_epoch)" "$claim_lapse_seconds")"
}

# Whether the claim at link $2 is a comment that is gone, or has no claim in it any more.
taken_back() {
  local said
  [[ $2 == *"#issuecomment-"* ]] || return 1
  said=$(gh api "repos/$1/issues/comments/${2##*#issuecomment-}" --jq 'if .body | contains("<!-- ouro-claim: ") then "stands" else "taken back" end' 2>&1) || true
  case $said in "taken back"|*"HTTP 404"*) gone="$gone $2" ;; *) return 1 ;; esac
}

# Who has issue $2 of $1 apart from session $3's claims in this run, as who_has. Returns 0 when that is another session that claimed it since
# the caller judged. A list can be behind either way, so a comment is asked for by itself: one it shows may be gone, and one it showed
# before may be missing from an older copy.
other_has() {
  who_has "$mine"
  # A renewal's base was this session's own, so when somebody else has it there, an older version has handed it on by editing it.
  while [ -n "$held" ] && [ "$held" != "$3" ] && { [ "$held_at" != "$base" ] || [ "${renew_claim:-0}" = 1 ]; }; do
    if ! taken_back "$1" "$held_at"; then
      [[ $held_at == */commit/* ]] || rival="$held|$held_since|$held_at"
      return 0
    fi
    who_has "$mine"
  done
  if [ -n "$rival" ] && [[ $looked$'\n' != *"|${rival##*|}"$'\n'* ]] && [[ "$gone " != *" ${rival##*|} "* ]] && ! taken_back "$1" "${rival##*|}"; then
    IFS='|' read -r held held_since held_at <<<"$rival"
    return 0
  fi
  return 1
}

# Whether session $guard may claim issue $2 now. Returns 0 when it may, 3 when somebody else has it (held), 4 when it has it already, 5 when
# the issue can't be read, and 6 when the session it claims over ($judged) has been active since this run judged it. $3 has the claims just
# fetched, when a push onto them is next.
may_claim() {
  local try
  for try in 1 2 3; do
    [ "$try" = 1 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
    if [ -n "${3:-}" ]; then looked=$(claims_from=$3; claim_events "$1" "$2") || continue
    else look "$1" "$2" || continue; fi
    if other_has "$1" "$2" "$guard"; then return 3; fi
    if [ "$held" = "$guard" ] && [ "$held_at" != "$base" ]; then return 4; fi
    if [ "${renew_claim:-0}" = 1 ] && [ -z "$held" ]; then return 3; fi
    if [ -n "$judged" ] && [ "$held" != "$guard" ]; then claims_from=${3:-} still_free "$1" "$2" || return; fi
    return 0
  done
  return 5
}

# Why this run may claim over another session's claim, as "lapsed|<session>" or "unstarted|<session>": set only while it claims.
judged=""
# Whether that is still so on issue $2, just before the claim goes up. It was read once, and a push can land before the claim does: once the
# claim is there, nobody can tell that the push came first, because a claim made that long after the holder's stands whatever came between (#1428).
# Returns 0 when it is, 6 when that session has been active since, and 5 when its pushes can't be read. It keeps the claims it read in
# judged_claims. Given those as $3, it reads only the pushes again, for recheck_holder.
judged_claims=""
still_free() {
  local events why holder state who since claims
  IFS='|' read -r why holder <<<"$judged"
  if [ $# -ge 3 ]; then claims=$3; else claims=$(claim_events "$1" "$2") || return 5; judged_claims=$claims; fi
  events=$(issue_events "$1" "$2" "$claims") || return 5
  IFS='|' read -r state who _ <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")"
  [ "$who" = "$holder" ] || return 0 # released, or somebody else's now, which the caller sees
  if [ "$why" = lapsed ]; then
    case $state in lapsed) return 0 ;; unknown) return 5 ;; *) return 6 ;; esac
  fi
  since=$(unstarted_since "$1" "$2" <<<"$events") && [ -n "$since" ] && [ $(($(now_epoch) - since)) -ge "$unstarted_seconds" ] || return 6
}

# Takes back all that session $3 claimed on issue $2 in this run, for the session in $4. When git can't take its own claim back, a comment gives the issue to the
# other, which also holds if a push that got no answer still lands. Returns 1 when a claim is left (stays) that may count.
stays=""
give_way() {
  local name=$1 n=$2 session=$3 other=$4 other_at=$5 url
  stays=""
  for url in $mine; do
    if [[ "$gone " == *" $url "* ]] || take_back "$name" "$n" "$session" "$url"; then continue; fi
    # Whoever pushed after this run read the claims has made its unanswered push fail.
    if [[ " $late " == *" $url "* && $looked != *"|$url"* && $other_at == */commit/* ]]; then continue; fi
    stays="$stays $url"
  done
  [ -n "$stays" ] || return 0
  [[ -n $other && $stays == *"/commit/"* && $stays != *"#issuecomment-"* ]] || return 1
  gh api --method POST "repos/$name/issues/$n/comments" --jq .html_url -f body="$(printf 'Taken over by %s from %s: they claimed it at the same moment.\n\n<!-- ouro-claim: %s -->' "$other" "$session" "$other")" >/dev/null 2>&1 || return 1
  stays=""
}

# Says that $held has issue $2 and not session $3, and stops this run. $4 is who was assigned before the claim, and $5 when the other claimed it.
lose() {
  local name=$1 n=$2 session=$3 holder came="so nothing was claimed" kept=""
  # The claim assigned this run's user before it knew. It stays, and is said when it isn't the holder's too and wasn't there before.
  holder=$(claimant_user "$held" "$looked")
  if [ -n "$mine" ] && [ -n "$assigned_here" ] && [ -n "$user_login" ] && [ -n "$holder" ] && [ "$holder" != "$user_login" ] && [[ ",$4," != *",$user_login,"* ]]; then kept=1; fi
  [ -z "$mine" ] || came="so your claim was taken back"
  claim_tried="" # nothing of this run's is left
  if [ -z "$held" ]; then say "#$n was released just before $renewal, so nothing was renewed. Nobody holds it now."; exit "$let_go"
  elif [ "${renew_claim:-0}" = 1 ]; then say "$held holds #$n ($held_since, $held_at), so your claim wasn't renewed. Leave it to them; there is nothing to release."
  elif [ "$held" = "$replaces" ]; then say "$held still has #$n: they claimed it again ($held_since, $held_at). Leave it to them and take another issue; there is nothing to release."
  elif [ "$5" = over ]; then say "$held took #$n over just after you claimed it ($held_since, $held_at). Leave it to them and take another issue; there is nothing to release."
  else say "$held claimed #$n $5 ($held_since, $held_at), $came. Leave it to them and take another issue; there is nothing to release."; fi
  [ -z "$kept" ] || say_kept_assigned "$name" "$n" "your claim was taken back"
  exit 1
}

# Says why issue $2 stays assigned to this run's user though $3. GitHub answers an assignment with the assignees it has then, so when
# somebody else, such as a maintainer, assigned the same account just before, the answer is the same as when this run did, and taking
# the account off would delete their assignment (#1547). assigner is the run that asked, when it wasn't this one.
assigner=""
say_kept_assigned() {
  say "#$2 stays assigned to $user_login, though $3: ${assigner:-this run} asked GitHub to assign it, and GitHub's answer can't show whether somebody else, such as a maintainer, assigned $user_login at the same moment. If nobody else did, take it off: gh issue edit https://github.com/$1/issues/$2 --remove-assignee $user_login"
}

# Whether the claim at link $3 is $1's takeover from session $2, by the events in $4.
took_over() { awk -F'|' -v who="$1" -v from="$2" -v at="$3" '$1 == "takeover" && $2 == who && $3 == from && $6 == at { found = 1 } END { exit !found }' <<<"$4"; }

# Says that session $4 has issue $2 too and this one's claim couldn't be taken back.
say_stuck() {
  local url why=""
  for url in $stays; do [[ " $late " != *" $url "* ]] || why=". Its push got no answer, so it may still appear"; done
  say "$4 claimed #$2 at the same moment ($5, $6), and your claim could not be taken back (${stays# })$why. Leave the issue to them: gh ouro-pr release https://github.com/$1/issues/$2 --as $3 --to $4 \"they have it\"."
}

# The worker may have released it between the read and the renewal, which would then claim it again for nobody. A renewal assigns only once
# it stands (post_claim), so this one assigned nobody, and takes nobody off.
undo_renewal() {
  if give_way "$1" "$2" "$3" "" ""; then
    say "#$2 was released just before $renewal was posted, so ${renewal/your/the} was deleted. Nobody holds it now."
  else say "#$2 was released just before $renewal was posted, and ${renewal/your/the} (${stays# }) could not be deleted. Run gh ouro-pr release https://github.com/$1/issues/$2 --as $3, or it looks taken."; fi
  exit "$let_go"
}

claim_kind() { if [[ $1 == */commit/* ]]; then echo git; else echo comment; fi; }

# Looks at issue $2 again after session $3 claimed it or took it over. Returns 0 when two looks show that $3 has it, because one list of
# comments can be behind, and 3 when it gave way and its claims are taken back. Else it stops this run (exit 1). $4 is who was assigned before the claim.
confirm_claim() {
  local name=$1 n=$2 session=$3 before=$4 try tries=5 clean=0 waited=0 listed other other_since other_at when stuck=""
  for ((try = 1; try <= tries; try++)); do
    [ "$try" = 1 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
    look "$name" "$n" || continue
    # A comment by an account that can't write here is listed, but not as a claim.
    listed=$(awk -F'|' -v mine=" $mine " '($1 == "claim" || $1 == "takeover" || $1 == "handed") && index(mine, " " $6 " ") { print 1; exit }' <<<"$looked")
    [ -n "$listed" ] || continue
    if other_has "$name" "$n" "$session"; then other=$held; else other=""; fi
    other_since=$held_since other_at=$held_at
    if [ "${renew_claim:-0}" = 1 ] && [ -z "$held" ]; then
      undo_renewal "$name" "$n" "$session"
    fi
    who_has ""
    # Taking this one back would undo that session's takeover of it. One that came before this claim took an older one.
    if [ -n "$held" ] && took_over "$held" "$session" "$held_at" "$(awk -F'|' -v mine=" $mine " 'seen { print } index(mine, " " $6 " ") { seen = 1 }' <<<"$looked")"; then lose "$name" "$n" "$session" "$before" over; fi
    if [ -n "$other" ] && [ "$other" != "$replaces" ]; then
      case "$(claim_kind "$posted") $(claim_kind "$other_at")" in
        "comment git") ;;
        "git comment") waited=$((waited + 1)); if [ "$waited" -lt 3 ]; then clean=0; continue; fi ;;
        *) [ "$held" != "$session" ] || other="" ;; # Of two of a kind the first stands.
      esac
    fi
    if [ -n "$other" ]; then
      when=first; [ "$held" != "$session" ] || when="at the same moment"
      if give_way "$name" "$n" "$session" "$other" "$other_at"; then
        gave_way_when=$when
        [ "$other" = "$replaces" ] || return 3
        held=$other held_since=$other_since held_at=$other_at
        lose "$name" "$n" "$session" "$before" "$when"
      fi
      stuck="$other|$other_since|$other_at" clean=0
      # The other one, in git, waits for this comment to go and then gives way itself.
      if [ "$other" != "$replaces" ] && [[ $posted == *"#issuecomment-"* && $other_at == */commit/* ]]; then tries=15; continue; fi
      break
    fi
    if [ "$held" != "$session" ]; then clean=0; continue; fi
    stuck="" clean=$((clean + 1))
    [ "$clean" -lt 2 ] || return 0
  done
  if [ -n "$stuck" ]; then
    IFS='|' read -r other other_since other_at <<<"$stuck"
    say_stuck "$name" "$n" "$session" "$other" "$other_since" "$other_at"
  elif [ "${renew_claim:-0}" = 1 ]; then
    say "$renewal on #$n may have been posted, but could not read it back. Check gh ouro-pr status https://github.com/$name/issues/$n before retrying; the claim may not have been accepted."
  else
    say "claimed #$n as $session, but could not read it back. Claim it again before you build${again:+, with $again}. If that keeps happening, ${user_login:-this account} may not be able to write to $name, and then its claims don't count."
  fi
  exit 1
}
gave_way_when=first

# Says who has issue $2 now that session $3 and another one both gave way, and stops this run. $4 is who was assigned before.
say_who_is_left() {
  local rest="nobody has it" kept=""
  if ! look "$1" "$2"; then say "another session claimed #$2 too, and your claim was taken back, but #$2 couldn't be read then. See who has it: gh ouro-pr status https://github.com/$1/issues/$2."; exit 1; fi
  if other_has "$1" "$2" "$3"; then lose "$1" "$2" "$3" "$4" "$gave_way_when"; fi
  if [ -z "$held" ]; then [ -z "$user_login" ] || [ -z "$assigned_here" ] || [[ ",$4," == *",$user_login,"* ]] || kept=1
  elif [ "$held" = "$3" ]; then rest="your claim wasn't renewed and lapses when it would have"
  else rest="it's still $held's"; fi
  say "another session claimed #$2 at the same moment as this one, and both gave way, so $rest. Try again in a minute."
  [ -z "$kept" ] || say_kept_assigned "$1" "$2" "nobody has it"
  exit 1
}

# Session $3 holds issue $2 by the dates, but the run that claimed it may have ended before it looked again. Another session may have
# claimed it meanwhile, seen nothing of this one's push, and been told yes. So before this one is told it's its own, a claim of the
# other kind made up to five minutes after it is settled as it would have been then. $4 has the issue's events. With $5, a claim
# with none in sight isn't looked at twice, however new it is. $6 is who it's about to be handed to, who then needn't be settled with.
settled_within=300
settle() {
  local name=$1 n=$2 session=$3 first kind got=0
  mine=$(printf '%s\n' "$4" | claim_status "$(now_epoch)" "$claim_lapse_seconds" "" links)
  looked=$4 base="" posted=${mine%% *}
  IFS='|' read -r first posted <<<"$(awk -F'|' -v mine=" $mine" '($1 == "claim" || $1 == "takeover" || $1 == "handed") && index(mine, " " $6 " ") { print $4 "|" $6; exit }' <<<"$4")"
  [ -n "$first" ] || { mine=""; return 0; }
  who_has "$mine"
  kind=$(awk -F'|' -v at="$held_at" -v first="$first" -v posted="$posted" '$6 == at && ($1 == "claim" || $1 == "takeover" || $1 == "handed") && $4 - first >= 0 && $4 - first <= '"$settled_within"' && (at ~ /\/commit\//) != (posted ~ /\/commit\//) { print 1; exit }' <<<"$4")
  if [ -n "$held" ] && [ "$held" != "$session" ] && [ -n "$kind" ]; then [ "$held" != "${6:-}" ] || { mine=""; return 0; }
  else
    base=$held_at
    if [ -n "${5:-}" ] || [ $(($(now_epoch) - first)) -gt "$settled_within" ]; then mine="" base=""; return 0; fi
  fi
  [ -n "$user_login" ] || read_user "$name"
  # A renewal of its own isn't what this looks for. The run that was cut off assigned in the very next call after its claim, and
  # whether GitHub took that can't be read now, so a claim taken back here says that the user stays assigned.
  local renew_claim=0 assigned_here=1 assigner="an earlier run of yours, which was cut off,"
  confirm_claim "$name" "$n" "$session" "" || got=$?
  [ "$got" = 0 ] || say_who_is_left "$name" "$n" "$session" ""
  mine="" base="" rival=""
}

# Finds the finished work somebody saved for issue $2, from its events ($3): the newest "Ready for review:" commit in this
# repository. Sets saved_note, a line for the claim's comment, because the worker who reads the issue may not be the one who
# claimed it, and saved_say, what to tell this session. Both are empty when no commit is saved. left_at is the newest release that says what's left.
saved_note="" saved_say="" left_at=""
find_saved_work() {
  local name=$1 n=$2 events=$3 hold sha at dated release_at link found pr pr_state into use other how first="" unread=""
  saved_note="" saved_say=""
  IFS='|' read -r _ _ _ release_at _ left_at <<<"$(awk -F'|' '$1 == "release-info"' <<<"$events" | sort -t'|' -k4,4n | tail -n 1)"
  IFS='|' read -r _ _ hold dated sha at <<<"$(awk -F'|' -v name="$name" '$1 == "ready" && tolower($2) == tolower(name)' <<<"$events" | sort -t'|' -k4,4n | tail -n 1)"
  [ -n "$sha" ] || return 0
  link="https://github.com/$name/commit/$sha"
  use="git fetch origin $sha && git switch -c <branch> FETCH_HEAD"
  # Branches built on the commit contain it too, so their pull requests are listed beside the one that is this work (#914).
  # One that merged into the default branch comes first, then an open one that ends at the commit. One that merged into
  # another branch comes last, because that hasn't shipped it.
  found=$(gh api "repos/$name/commits/$sha/pulls" --jq '([.[] | select(.merged_at and .base.ref == .base.repo.default_branch)] + [.[] | select(.state == "open" and .head.sha == "'"$sha"'")] + [.[] | select(.state == "open")] + [.[] | select(.merged_at)])[0] // empty | "\(.state)|\(.html_url)|\(if .base.ref == .base.repo.default_branch then "" else .base.ref end)"' 2>/dev/null) || { found="" unread=1; }
  IFS='|' read -r pr_state pr into <<<"$found"
  [ -z "$into" ] || into=", but only into the branch $into"
  # An open pull request for the issue that doesn't contain the commit: one that says it fixes the issue, or else one that mentions it.
  IFS='|' read -r _ how _ _ _ other <<<"$(awk -F'|' '$1 ~ /^(push|more|unread|quiet)$/ && $2 != "branch" && $2 != "own" && $2 != "closed" && $6 != "" { if ($2 == "fixes") { best = $0; exit } if (best == "") best = $0 } END { print best }' <<<"$events")"
  if [ "$how" = fixes ]; then how="says it fixes"; else how=mentions; fi
  if [ -n "$release_at" ] && [ "$release_at" -gt "$dated" ] && [ "$left_at" != "$at" ]; then
    saved_note="Read $left_at first: it's newer than the saved commit. Saved work: $at ($link)."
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

# Says the whole text of the release at link $2, since one kept in git shows nowhere on the page. Says nothing when it's only "Released by <session>."
say_release() {
  local text
  if [[ $2 == */commit/* ]]; then text=$(gh api "repos/$1/commits/${2##*/}" --jq .commit.message 2>/dev/null)
  elif [[ $2 == *"#issuecomment-"* ]]; then text=$(gh api "repos/$1/issues/comments/${2##*-}" --jq .body 2>/dev/null)
  else return 0; fi || { say "couldn't read what the last release says: open $2."; return 0; }
  text=$(tr -d '\r' <<<"$text" | sed '/^[[:space:]]*<!-- ouro-claim-release: /d')
  [[ $text =~ ^Released\ by\ [A-Za-z0-9._-]+\.$ ]] || say "the last release, $2, says:"$'\n'"$text"
}

# Tells a session that has an issue of $1 what the one before it left, and what work is saved.
say_saved() {
  [ -z "$left_at" ] || [ "$renew_claim" = 1 ] || say_release "$1" "$left_at"
  [ -z "$saved_say" ] || say "$saved_say"
}

# GitHub's own time, because a claim's date decides who was first and this machine's clock can be wrong. Asking costs no allowance.
github_epoch() {
  local at
  if [ -n "${OURO_PR_NOW:-}" ]; then printf '%s' "$OURO_PR_NOW"; return 0; fi
  at=$(gh api -i rate_limit 2>/dev/null | tr -d '\r' | awk 'tolower($1) == "date:" { sub(/^[^ ]* /, ""); print; exit }')
  [ -n "$at" ] && jq -nr --arg at "$at" '$at | strptime("%a, %d %b %Y %H:%M:%S GMT") | mktime' 2>/dev/null
}

# Runs git $2... in the temporary repository $1/git, signed in as gh is. It asks nothing, and is stopped after the
# caller's git_seconds, in case GitHub doesn't answer. What git says goes to $1/said.
claims_git() {
  local dir=$1
  shift
  briefly "$git_seconds" env GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=true LC_ALL=C git --git-dir="$dir/git" -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
    -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@" >/dev/null 2>"$dir/said"
}

# Keeps each text from $3 on, for issue $2, as a commit on refs/ouro-claims/<issue> (commit_claims says what one may hold), all in one
# push, and sets posted, the last one's link.
# Each commit goes on the newest one and is never dated before it, so when two sessions write together, the one GitHub took first
# is first. While guard names a session that claims, may_claim judges each push by the commits it goes on, and what it returns but 0 is returned.
# Returns 1 when git couldn't: this account may not push there, or GitHub doesn't answer. Each fetch and push gets 45 seconds
# (OURO_PR_CLAIMS_WAIT), because one took up to 18 on a busy Mac. The first without an answer is the last, so a silent GitHub costs that
# once. When it was a push, it asks GitHub whether the commit is there. If it isn't, it may still come, so unsure then has its link.
unsure=""
# The session whose claim free_unstarted releases. Once its worker's own claim is there, nothing is written and it returns 7. GitHub takes a push only
# onto the commits this looked at, so a worker that claims in the meantime keeps its claim.
letting_go=""
write_claim() {
  local name=$1 n=$2 url="${OURO_PR_CLAIMS_GIT:-https://github.com}/$1.git" dir _ tip prev at tree commit="" text wrote=1 git_seconds=${OURO_PR_CLAIMS_WAIT:-45}
  shift 2
  unsure=""
  if [ "$dry" = 1 ]; then for text in "$@"; do posted=$(run git push "$url" "<a commit that says: $text>:refs/ouro-claims/$n"); done; return 0; fi
  [ -n "$user_login" ] || read_user "$name"
  [ -n "$user_login" ] || return 1
  dir=$(claims_dir) || return 1
  if git init -q --bare "$dir/git" 2>/dev/null && tree=$(git --git-dir="$dir/git" mktree </dev/null); then
    for _ in 1 2 3 4 5; do
      fetch_claims "$dir" "$url" "$n" || break
      if [ -n "$guard" ]; then
        wrote=0
        may_claim "$name" "$n" "$dir/git" || wrote=$?
        [ "$wrote" = 0 ] || break
        wrote=1
      fi
      if [ -n "$letting_go" ] && git --git-dir="$dir/git" log --format=%B refs/tip 2>/dev/null | grep -E "^(Claimed by ${letting_go//./\\.}: building this now|Claim renewed by ${letting_go//./\\.}: )" >/dev/null; then wrote=7; break; fi
      at=$(github_epoch) && [ -n "$at" ] || break
      [ "$at" -ge "$prev" ] || at=$prev
      commit=$tip
      for text in "$@"; do
        commit=$(printf '%s\n' "$text" | GIT_AUTHOR_NAME=$user_login GIT_AUTHOR_EMAIL="$user_login@users.noreply.github.com" GIT_AUTHOR_DATE="@$at +0000" \
          GIT_COMMITTER_NAME=$user_login GIT_COMMITTER_EMAIL="$user_login@users.noreply.github.com" GIT_COMMITTER_DATE="@$at +0000" \
          git --git-dir="$dir/git" -c commit.gpgsign=false commit-tree "$tree" ${commit:+-p "$commit"}) || break 2
      done
      if claims_git "$dir" push -q "$url" "$commit:refs/ouro-claims/$n"; then wrote=0; break; fi
      # Another session wrote since the fetch: look at what it wrote.
      if grep -E '\[rejected\]|cannot lock ref|reference already exists|failed to update ref' "$dir/said" >/dev/null; then continue; fi
      if ! grep -E '\[remote rejected\]|denied|not found|returned error: 4|Authentication failed|could not read Username|does not (exist|appear)' "$dir/said" >/dev/null; then
        unsure="https://github.com/$name/commit/$commit"
        if claim_landed "$name" "$n" "$unsure"; then wrote=0; unsure=""; fi
      fi
      break
    done
  fi
  rm -rf "$dir"
  [ "$wrote" != 0 ] || posted="https://github.com/$name/commit/$commit"
  return "$wrote"
}

# Fetches issue $3's claims from $2 into the temporary repository $1/git, and sets tip, the newest one, and prev, its date. No claims is no failure.
fetch_claims() {
  tip="" prev=0
  if claims_git "$1" fetch -q --no-tags "$2" "+refs/ouro-claims/$3:refs/tip"; then
    IFS=' ' read -r tip prev <<<"$(git --git-dir="$1/git" log -1 --format='%H %ct' refs/tip)"
    [ -n "$tip" ]
  else grep "couldn't find remote ref" "$1/said" >/dev/null; fi
}

# Whether commit $3 (its link) is among the claims kept in git for issue $2.
claim_landed() {
  local try list
  for try in 1 2; do
    [ "$try" = 1 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
    # gh sorts the keys, and a list that breaks off can have it already.
    list=$(claims_from=""; claim_commits "$1" "$2" 2>/dev/null) || true
    if grep -F "\"sha\":\"${3##*/}\"" >/dev/null <<<"$list"; then return 0; fi
  done
  return 1
}

# Prints the link of the comment on issue $2 that says $3, if it was posted since $SECONDS was $4: GitHub can post one and its answer get lost.
comment_landed() {
  local now found
  [ "$dry" != 1 ] && now=$(github_epoch) && [ -n "$now" ] || return 1
  now=$((now - (SECONDS - $4) - 1))
  found=$(OURO_PR_SAYS=$3 gh api --method GET "repos/$1/issues/$2/comments" -f since="$(utc_time "$now" %Y-%m-%dT%H:%M:%SZ)" -F per_page=100 --jq '
    [.[] | select((.body | gsub("\r"; "")) == env.OURO_PR_SAYS and (.created_at | fromdateiso8601) >= '"$now"') | .html_url] | last // empty' 2>/dev/null) || return 1
  [ -n "$found" ] && printf '%s' "$found"
}

# Posts comment $3 on issue $2 and sets posted, its link. $4 says what isn't done if GitHub refuses it.
posted=""
issue_comment() {
  local began=$SECONDS
  if posted=$(run gh api --method POST "repos/$1/issues/$2/comments" --jq .html_url -f body="$3") || posted=$(comment_landed "$1" "$2" "$3" "$began"); then return 0; fi
  if [ -n "$unsure" ]; then
    if claim_landed "$1" "$2" "$unsure"; then posted=$unsure; unsure=""; return 0; fi
    say "GitHub refused the comment on #$2 and didn't say whether it took the same words in git, so it isn't known whether this was done. See what stands: gh ouro-pr status https://github.com/$1/issues/$2. If that doesn't show it, run the same command again."
    exit 1
  fi
  say "GitHub refused the comment on #$2, so $4."; exit 1
}

# Keeps claim or release $3 on issue $2 in git, where it needs no comment, or posts it as a comment when git can't. $4 says what isn't done if GitHub refuses
# both. Returns what may_claim does when this session may not claim it.
keep_claim() {
  local got=0
  write_claim "$1" "$2" "$3" || got=$?
  [ "$got" = 1 ] || return "$got"
  if [ -n "$guard" ]; then
    got=0; may_claim "$1" "$2" || got=$?
    if [ "$got" = 4 ] && [ "$held_at" = "$unsure" ]; then posted=$unsure unsure=""; return 0; fi # The push landed after all.
    [ "$got" = 0 ] || return "$got"
  fi
  say "git couldn't keep this with #$2's claims, so it's a comment."
  issue_comment "$1" "$2" "$3" "$4"
}

# Takes back session $3's claim on issue $2, by its link $4. A comment somebody has edited may hold notes, so it keeps those and loses only its claim.
take_back() {
  local id=${4##*#issuecomment-} plain body guard="" posted=""
  if [[ $4 == */commit/* ]]; then write_claim "$1" "$2" "ouro-claim withdraws ${4##*/}" || return 1
  else
    plain=$(gh api "repos/$1/issues/comments/$id" --jq '.created_at == .updated_at and (.body | startswith("Claimed by '"$3"': ") or startswith("Claim renewed by '"$3"': ") or startswith("Taken over by '"$3"' from "))' 2>&1) || case "$plain" in
      *"HTTP 404"*) gone="$gone $4"; return 0 ;; # The list was behind.
      *) return 1 ;;
    esac
    if [ "$plain" != true ] || ! run gh api --method DELETE "repos/$1/issues/comments/$id" --silent; then
      body=$(gh api "repos/$1/issues/comments/$id" --jq '.body | gsub("\r"; "") | split("\n") | map(if test("^\\s*<!-- ouro-claim: ") then "This claim was taken back: another session has the issue." else . end) | join("\n")') \
        && [ -n "$body" ] && run gh api --method PATCH "repos/$1/issues/comments/$id" --silent -f body="$body" || return 1
      [ "$plain" = true ] || say "your comment on #$2 isn't deleted, because it was edited since ($4). It keeps its notes, without the claim."
    fi
  fi
  gone="$gone $4"
}

# What somebody wrote for a claim, on standard input. Words copied from an older claim can hold its marks, its "Handed on by" lines or that nobody has started,
# which would change who has the issue, since when, or whether others may take it.
plain_words() { tr -d '\r' | sed -E -e 's/<!-- ouro-(claim|tell)/<!-- ouro \1/g' -e 's/^Handed on by /Was handed on by /' -e "s/^((Claimed by [A-Za-z0-9._-]+: b|B)$not_begun)/Before: \1/"; }

# gh ouro-pr claim <issue> --says "<text>": puts text $4 below session $3's newest claim in git, in place of what was there, and takes the
# notes off its claims before that one: a renewal is a new claim, and a wait on any of them counts. A wait in one that is a comment is
# struck there. It doesn't renew the claim.
say_on_claim() {
  local name=$1 n=$2 session=$3 text=$4 events who links url sha="" kept said mark words waits left=""
  local -a texts=()
  [ -n "$session" ] || { say "claim needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  events=$(claim_events "$name" "$n") || { say "could not read #$n's claims, so nothing was changed."; exit 1; }
  IFS='|' read -r _ who _ url _ <<<"$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds")"
  [ "$who" = "$session" ] || { say "#$n is not claimed by $session, so nothing was changed.${who:+ $who has it.}"; exit 1; }
  [ "$dry" = 1 ] || settle "$name" "$n" "$session" "$events" seen
  finish_telling "$name" "$n" "$session" "$events"
  links=$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds" "" links)
  for said in $links; do [[ $said != */commit/* ]] || sha=${said##*/}; done
  [ -n "$sha" ] || { say "your claim on #$n is a comment, so edit it there instead: $url"; exit 1; }
  mark="<!-- ouro-claim: $session -->"
  kept=$(commit_claims "$name" "$n") || { say "could not read #$n's claims, so nothing was changed."; exit 1; }
  text=$(plain_words <<<"$text")
  for url in $links; do
    if [[ $url != */commit/* ]]; then continue; fi
    said=$(jq -r --arg sha "${url##*/}" '.[] | select(.sha == $sha).body' <<<"$kept")
    [[ $said == *"$mark"* ]] || { say "could not read your claim on #$n ($url), so nothing was changed."; exit 1; }
    words=${said#*"$mark"} said=${said%%"$mark"*}$mark
    if [ "${url##*/}" = "$sha" ]; then texts+=("ouro-claim says $sha"$'\n'"$said${text:+$'\n\n'$text}")
    elif [ -n "${words//[[:space:]]/}" ]; then texts+=("ouro-claim says ${url##*/}"$'\n'"$said"); fi
  done
  if ! write_claim "$name" "$n" "${texts[@]}"; then
    if [ -n "$unsure" ]; then say "GitHub didn't say whether it took it, so it isn't known what your claim on #$n says now. Run the same command again: that does no harm if it did."
    else say "GitHub didn't take it, so your claim on #$n still says what it did. Run the same command again."; fi
    exit 1
  fi
  waits=$(awk -F'|' -v who="$session" -v urls=" $links" '$1 == "timed" && $2 == who && $6 ~ /#issuecomment-/ && index(urls, " " $6 " ") { print $6 }' <<<"$events" | sort -u)
  for url in $waits; do
    said=$(gh api "repos/$name/issues/comments/${url##*#issuecomment-}" --jq '.body | gsub("\r"; "") | split("\n") | map(if test("^( {0,3}Look again by:|([-*+] +)?(blocked( by| on)?|blocker|waiting (for|on))([:. ]|$))"; "i") then "No longer: " + ltrimstr(" ") else . end) | join("\n")') \
      && [ -n "$said" ] && run gh api --method PATCH "repos/$name/issues/comments/${url##*#issuecomment-}" --silent -f body="$said" || left="$left $url"
  done
  if [ "$dry" = 1 ]; then say "dry run: nothing was changed on #$n."; return 0; fi
  if [ -n "$left" ]; then say "your claim on #$n now says it: $posted. But the time it waited until is still in a comment, and counts until you take it out there:$left"; exit 1; fi
  if [[ $(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events") == lapsed\|* ]] && [[ $(issue_events "$name" "$n" "$events" 2>/dev/null | claim_status "$(now_epoch)" "$claim_lapse_seconds") == lapsed\|* ]]; then
    say "your claim on #$n now says it: $posted. But that claim has run out, and no text brings it back. If you're still on it, claim it again: gh ouro-pr claim https://github.com/$name/issues/$n --as $session"; return 0
  fi
  say "your claim on #$n now says it: $posted. It lapses when it would have."
  say_wait_kept "$name" "$n" "$session" "$sha" "$kept" "${texts[@]}"
}

# Tells session $3 when the wait it has just written on its claim $4 on issue $2 of $1 doesn't keep the claim, and what to write. $5 has the
# claims as they were, and the rest are the new texts for them. Told at once, because nobody looks at a claim again before it has lapsed.
say_wait_kept() {
  local name=$1 n=$2 session=$3 sha=$4 was=$5 events until allowed kept unread kind text; shift 5
  for text in "$@"; do
    was=$(jq -c --arg text "$text" --arg at "$(utc_time "$(now_epoch)" %Y-%m-%dT%H:%M:%SZ)" '($text | capture("^ouro-claim says (?<sha>[0-9a-f]+)\n(?<text>[\\s\\S]*)$")) as $new
      | map(if .sha == $new.sha then .was += [{body, at: .updated_at}] | .body = $new.text | .updated_at = $at else . end)' <<<"$was") || return 0
  done
  events=$(jq -r "$comment_jq" <<<"$was") || return 0
  kind=$(awk -F'|' -v sha="$sha" '$1 == "said" && $7 == "now" && substr($6, length($6) - 39) == sha { print $3 }' <<<"$events")
  IFS='|' read -r until allowed kept unread <<<"$(claim_waits "$name" "$n" <<<"$events" | awk -F'|' -v sha="$sha" 'substr($6, length($6) - 39) != sha { next } $1 == "maybe" { unread = 1 }
    $1 == "timed" { until = $4; allowed = $5 } $1 == "waits" { kept = $7 } END { print until + 0 "|" allowed + 0 "|" kept + 0 "|" unread }')"
  if [ "$until" = 0 ]; then
    # A time that was read, on a claim these don't show as the one that stands, is no fault of its words.
    [ -z "$(awk -F'|' -v sha="$sha" '$1 == "said" && $7 == "now" && $5 > 0 && substr($6, length($6) - 39) == sha' <<<"$events")" ] || return 0
    text=$(jq -r --arg sha "$sha" '.[] | select(.sha == $sha) | .body' <<<"$was" | awk '{ sub(/\r$/, "") } match($0, /^ ? ? ?(```+|~~~+)/) { m = substr($0, RSTART, RLENGTH); sub(/^ +/, "", m)
      if (open == "") { open = m; next } if (substr(m, 1, 1) == substr(open, 1, 1) && length(m) >= length(open)) { open = ""; next } } open == ""') # not what a code fence shows
    if grep -qiE '^([-*+] +)?(blocked( by| on)?|blocker|waiting (on|for))([:. ]|$)' <<<"$text"; then
      say "that wait doesn't keep your claim, because it gives no time that can be read. Add a line of its own, like this, and run this again: Look again by: 2027-01-03T10:00Z"
      return 0
    fi
    grep -qE '^ {0,3}Look again by:' <<<"$text" || return 0
  elif [ "$kept" = "$until" ]; then
    [ "$until" -gt "$(now_epoch)" ] || say "the time that wait gives has passed already, so it keeps nothing. Check the date."
    return 0
  fi
  if [ -z "$kind" ]; then
    say "that wait doesn't keep your claim, because its first line doesn't name one thing that can happen. Start it with one of these, and run this again: Waiting for #12 (or an issue's, pull request's or run's link) / Waiting for a release: <which, and what must be in it> / Waiting for a person: <who, by role on a public issue, and the link of the question> / Waiting for a date: <why that date> / Waiting for something outside GitHub: <what>. What your own worker or author owes you never counts."
  elif [ "$allowed" != 0 ] && [ "$allowed" != "$until" ]; then say "the later time doesn't count yet, also when it waits for something else, so your claim is kept only as long as before. Add a new line that says what you looked at, and run this again: Checked: <what you looked at, and why it still isn't there>"
  elif [ -n "$unread" ]; then say "what that wait names can't be read, so nobody can tell whether it keeps your claim. Check its number or link."
  else say "that wait keeps your claim no longer than two hours after what it names has ended, and not at all if that is #$n itself. Look whether the work can go on."; fi
}

# gh pr create with "$@". GitHub refuses every new post from our shared account for about half an hour once it has posted too
# much, or used up the hour's calls, and the branch is pushed by then: ourostack/poopalz#467 had no pull request 40 minutes
# later, because its agent had stopped meanwhile (#1252). So that one refusal is waited out, and any other failure ends it. A
# refusal after the pull request opened, over its labels say, gives a link or says "update failed", and isn't tried again. A run that was cut off can
# be repeated: GitHub opens no second pull request for a branch. The checks for another one with the same work ran before the
# wait, so each try looks whether one opened since. same_work is what it would name, or nothing.
same_work=""
# What GitHub says once our account has used up the hour's calls of one kind. It has them again within the hour.
CALLS_SPENT='API rate limit (already )?exceeded'
open_pr() {
  stop_on_interrupt
  local err link other since try=0 tries=${OURO_PR_CREATE_TRIES:-65} wait=${OURO_PR_CREATE_SECONDS:-60}
  err=$(mktemp) since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  until link=$(gh pr create "$@" 2>"$err"); do
    try=$((try + 1))
    if [ -n "$link" ] || grep -qi 'update failed' "$err" || ! grep -qiE "submitted too quickly|secondary rate limit|blocked from content creation|$CALLS_SPENT" "$err"; then
      cat "$err" >&2; rm -f "$err"; [ -z "$link" ] || say "it did open: $link"
      return 1
    fi
    if [ "$try" = 1 ]; then
      cat "$err" >&2
      say "GitHub refuses new posts from this account for now, usually for less than an hour. The branch is pushed. Leave this running: it tries again every $wait seconds and opens the pull request itself. If it gets cut off, run the same command again."
    fi
    if [ "$try" -ge "$tries" ]; then
      say "GitHub still refuses new posts from this account, so there's no pull request yet. The branch is pushed. Run the same command again later."
      rm -f "$err"; return 1
    fi
    sleep "$wait"
    [ -n "$same_work" ] || continue
    other=$(gh pr list --repo "$name" --state open --limit 100 --json url,title,body,createdAt 2>/dev/null | jq -r --arg since "$since" --arg re "$same_work" '[.[] | select((.createdAt // "") >= $since) | select((.title + " " + (.body // "")) | test($re; "i")) | .url] | first // empty' || true)
    if [ -n "$other" ]; then
      say "$other opened meanwhile and may have the same work, so this stopped. The branch is pushed. Read that one, then run the same command again if yours is still needed."
      rm -f "$err"; return 1
    fi
  done
  cat "$err" >&2; rm -f "$err"; printf '%s\n' "$link"
}

# Assigns this session's gh user, user_login, to issue $2. GitHub answers with success when it ignores an assignee, so the
# answer is kept for say_assigned. A token that belongs to no user, such as GitHub Actions', has nobody to assign.
# assigned_here is set once GitHub's answer lists the user. Taking a claim back never takes the user off, because that answer is the same
# when somebody else, such as a maintainer, assigned the same account just before (#1547). It says the user stays assigned instead,
# when assigned_here is set. A claim that can wait to assign until it stands, a takeover or a renewal, does (post_claim).
user_login="" assign_got="" assigned_here=""
# Where gh itself is a wrapper that picks the account by the folder's repository, a claim made from any other folder would name, sign and assign
# another account than the one that makes it. So it's asked in a repository of $1's owner, and never where this was run. That's the same folder each
# time, because such a gh can refuse a session that asks who it is too often, and takes a new folder for a new question: then a claim had no name
# to be kept in git with. It's made beside its place and moved there whole, and a folder that isn't right is left alone.
read_user() {
  local kept="${HOME:-/nowhere}/.cache/ouro-pr-user/${1%%/*}" dir="" new=""
  [ -z "$user_login" ] || return 0
  if mkdir -p "${kept%/*}" 2>/dev/null; then
    if [ ! -e "$kept" ] && new=$(mktemp -d "$kept.XXXXXX" 2>/dev/null); then
      # Another run may have moved its own there meanwhile, and then this one lands inside it.
      if own_folder "$new" "$1"; then mv "$new" "$kept" 2>/dev/null || true; fi
      rm -rf "$new" "$kept/${new##*/}"
    fi
    [[ $(git --git-dir="$kept/.git" config remote.origin.url 2>/dev/null) != "https://github.com/${1%%/*}/"* ]] || dir=$kept
  fi
  if [ -z "$dir" ]; then
    new=$(claims_dir) || return 0
    if own_folder "$new" "$1"; then dir=$new; fi
  else new=""; fi
  # An answer that is an error has the error's text on standard output too.
  if [ -n "$dir" ]; then user_login=$(unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE; cd "$dir" && gh api user --jq .login 2>/dev/null) || user_login=""; fi
  [ -z "$new" ] || rm -rf "$new"
}
# Makes folder $1 a repository of $2. A Git hook sets GIT_DIR to the caller's own repository, and this must not write there.
own_folder() {
  (unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
    git init -q "$1" && git --git-dir="$1/.git" config remote.origin.url "https://github.com/$2.git") >/dev/null 2>&1
}
assign_user() {
  assign_got=""
  [ -n "$user_login" ] || return 0
  assign_got=$(gh api --method POST "repos/$1/issues/$2/assignees" -f "assignees[]=$user_login" --jq '[.assignees[].login] | join(",")') || assign_got=""
  [[ ",$assign_got," != *",$user_login,"* ]] || assigned_here=1
}
# Says whether assign_user assigned issue $1, and that $2 finishes it if not. The claim is already posted, so if GitHub refused, the claim stands.
say_assigned() {
  if [ -z "$user_login" ]; then say "#$1 is claimed. It isn't assigned, because GitHub gave no user for this token."; return 0; fi
  case ",$assign_got," in
    *",$user_login,"*) say "assigned #$1 to $user_login." ;;
    *) say "#$1 is claimed, but GitHub didn't assign it to $user_login. Run ${2:-the same command again} to finish."; exit 1 ;;
  esac
}

# Makes session $3's claim, with text $4, on issue $2, assigns the issue and stops this run unless the claim stands. $5 says
# what isn't done if GitHub refuses it, and $6 who was assigned before. already then says that this session had it, so nothing was written.
#
# The assignment is the very next call after the claim. Reading the claim back can take a minute on a busy machine, and a
# run cut off in it left an issue claimed that looked free to everyone who searches for one (ourostack/desk#3843).
# A claim over another session's (judged) assigns only once it has stood its last look at that session's pushes (recheck_holder), and a renewal
# once it stands. One taken back then has assigned nothing. Once GitHub lists the account, this run can't tell its own assignment from one
# somebody else made just before, such as a maintainer's, so it never takes the account off (#1538, #1547). A run cut off before it
# assigns leaves the takeover unassigned, and claiming again assigns it. A renewal's issue was assigned when it was first claimed.
already=""
post_claim() {
  local name=$1 n=$2 session=$3 round got holder
  already="" mine="" late="" rival=""
  if [ "$dry" = 1 ]; then
    keep_claim "$name" "$n" "$4" "$5"
    run gh api --method POST "repos/$name/issues/$n/assignees" -f "assignees[]=@me"
    return 0
  fi
  read_user "$name"
  for round in 1 2 3; do
    got=0; guard=$session claim_tried=1
    keep_claim "$name" "$n" "$4" "$5" || got=$?
    guard=""
    case $got in
      3)
        if [ -n "$unsure" ]; then
          # A push without an answer came before this, and may still land.
          mine="$mine $unsure" late="$late $unsure" posted=$unsure
          [ -n "$held" ] || undo_renewal "$name" "$n" "$session"
          if ! give_way "$name" "$n" "$session" "$held" "$held_at"; then say_stuck "$name" "$n" "$session" "$held" "$held_since" "$held_at"; exit 1; fi
        fi
        lose "$name" "$n" "$session" "$6" "$gave_way_when" ;;
      4) posted=$held_at already=1 ;;
      5)
        [ -z "$unsure" ] || { say "GitHub didn't say whether git took this claim on #$n ($unsure), and #$n can't be read now, so it isn't known whether this was done: it may be there, or may still appear. Run the same command again before you build."; exit 1; }
        say "could not read #$n just before claiming it, so $5. Run the same command again."; exit 1 ;;
      6)
        holder=${judged#*|}
        if [ -n "$unsure" ]; then
          mine="$mine $unsure" late="$late $unsure" posted=$unsure
          if ! give_way "$name" "$n" "$session" "" ""; then
            say "$holder has been active on #$n since this run looked, and GitHub didn't say whether git took your claim ($unsure), which couldn't be taken back. If gh ouro-pr status https://github.com/$name/issues/$n shows it, release it: gh ouro-pr release https://github.com/$name/issues/$n --as $session"
            exit 1
          fi
        fi
        still_theirs "$name" "$n" "$session" "$5" ;;
      *) late="$late $unsure" ;;
    esac
    mine="$mine $posted $unsure"
    [ "$round" = 1 ] || say "another session claimed #$n too, and both gave way, so this claims it again."
    [ -n "$judged" ] || [ "${renew_claim:-0}" = 1 ] || assign_user "$name" "$n"
    got=0; confirm_claim "$name" "$n" "$session" "$6" || got=$?
    if [ "$got" = 0 ]; then
      recheck_holder "$name" "$n" "$session"
      [ -z "$judged" ] && [ "${renew_claim:-0}" != 1 ] || assign_user "$name" "$n"
      return 0
    fi
  done
  say_who_is_left "$name" "$n" "$session" "$6"
}

# Once this run's claim over the session in judged stands on issue $2, reads that session's pushes once more, by the same rules as just
# before the claim went up, against the claims read then. GitHub can show a push only after that read and before it stores the claim, and
# later nobody could tell that takeover from one of a quiet claim (#1458). When there is such a push, or the pushes can't be read, session
# $3's claim is taken back, as release does, and the holder keeps the issue. This run hasn't assigned anybody yet, so the assignees stay as they are.
recheck_holder() {
  local name=$1 n=$2 session=$3 got=0
  [ -n "$judged" ] && [ -n "$judged_claims" ] && [ -z "$already" ] || return 0
  still_free "$name" "$n" "$judged_claims" || got=$?
  [ "$got" != 0 ] || return 0
  if ! give_way "$name" "$n" "$session" "" ""; then
    say "${judged#*|} may have been active on #$n while this run claimed it, and your claim (${stays# }) couldn't be taken back. Release it: gh ouro-pr release https://github.com/$name/issues/$n --as $session"
    exit 1
  fi
  if [ "$got" = 5 ]; then
    say "could not read ${judged#*|}'s pushes to #$n again after claiming it, so your claim was taken back, and ${judged#*|} still has it. Run the same command again."
    exit 1
  fi
  still_theirs "$name" "$n" "$session" "your claim was taken back, and ${judged#*|} still has it"
}

# Says that the session in judged has been active on issue $2 since this run judged it, so $4, and how session $3 can take it over, and stops this run.
# A claim over the one in judged hasn't assigned anybody by then (post_claim), so there is nobody to take off.
still_theirs() {
  local name=$1 n=$2 session=$3 holder=${judged#*|}
  if [ "${judged%%|*}" = lapsed ]; then say "$holder's claim on #$n is live again: GitHub now shows a push this run hadn't seen, so $4."
  else say "$holder's worker may have started on #$n since this run looked, so $4."; fi
  say "Coordinate with that session, or, once you know it has stopped, take the issue over: gh ouro-pr claim https://github.com/$name/issues/$n --as $session${handing_out:+ --handing-out} --take-over \"<reason>\" --from $holder"
  exit 1
}

# When the claim that stands in the events on standard input was made for a worker who still hasn't started, or nothing when one has or may have,
# or when it waits for something. A push since then to a pull request that names the issue, or to a branch linked on it, may be that worker's, whatever was renewed after it.
# A pull request's claim never counts, because it's often for a cloud agent, which works without ever claiming.
unstarted_since() {
  local events says begun first since last
  events=$(cat)
  IFS='|' read -r says begun first <<<"$(claim_status 0 "$claim_lapse_seconds" "" worker <<<"$events")"
  [ -n "$says" ] && [ -z "$begun" ] || return 0
  ! awk -F'|' -v first="$first" '$1 == "unread" || $1 ~ /^(push|more)$/ && $4 + 0 >= first + 0 { found = 1 } END { exit !found }' <<<"$events" || return 0
  IFS='|' read -r _ _ since _ last <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")"
  [ "$last" = "$since" ] || return 0
  ! awk -F'|' -v now="$(now_epoch)" '$1 == "waits" && $7 + 0 >= now + 0 || $1 == "maybe" && $4 + 0 >= now + 0 { found = 1 } END { exit !found }' <<<"$events" || return 0
  [ "$(issue_now "$1" "$2" --jq 'if .pull_request then "pull" else .state end' 2>/dev/null </dev/null)" = open ] || return 0
  printf '%s\n' "$first"
}

# The paragraph that tells whoever can start that they may take issue $2, for a claim whose worker has yet to start: agents read one that only waits
# in line as somebody at work, and asked about it instead of taking the issue. A pull request's can't be taken like that, so it gets none.
say_takeable() {
  [ "$(issue_now "$1" "$2" --jq 'if .pull_request then "pull" else .state end' 2>/dev/null </dev/null)" != open ] \
    || printf '\n\n%s`gh ouro-pr claim https://github.com/%s/issues/%s --as <your name>`' "$take_it" "$1" "$2"
}

# Takes an issue over from its live claimant, whose claim is at link $7. The text carries the new session's marker, so the issue is claimed by it. With
# $8 the claimant itself hands it on, and needs no comment to hear of it. $9 is a paragraph for the text, such as that its worker has yet to start.
take_over_issue() {
  local name=$1 n=$2 session=$3 from=$4 reason=$5 assigned=$6 handed=${8:-} begun=${9:-} gap=$'\n\n' tell=""
  [ -n "$handed" ] || tell="<!-- ouro-tell: $from -->"$'\n'
  reason=$(plain_words <<<"$reason")
  replaces=$from base=$7
  # The hand-out and the worker it hands to often both take it over, so a second takeover by the same session writes nothing.
  post_claim "$name" "$n" "$session" "$(printf 'Taken over by %s from %s: %s%s\n\n%s<!-- ouro-claim: %s -->' "$session" "$from" "$reason" "${saved_note:+$gap$saved_note}${begun:+$gap$begun}" "$tell" "$session")" "it was not taken over" "$assigned"
  replaces="" base=""
  if [ "$dry" = 1 ]; then say "dry run: #$n would be taken over from $from."
  elif [ -n "$already" ]; then
    say "#$n was just taken over by $session ($posted), so nothing more was posted."
    # The run that took it over is about to tell them, unless it was cut off.
    [ -z "$(not_told "$session" "$looked")" ] || say "$from hasn't been told yet. If no comment on #$n tells them in a minute, run the same command again."
  elif [ -n "$handed" ]; then say "handed #$n on to $session ($posted)."
  else
    say "took #$n over from $from."
    [[ $posted != */commit/* ]] || tell_holder "$name" "$n" "$session" "$from" ": $reason"
  fi
}

# Who session $1 took its issue over from, when the takeover is in git and no comment has told them, by the events in $2.
not_told() {
  awk -F'|' -v who="$1" -v links=" $(claim_status "$(now_epoch)" "$claim_lapse_seconds" "" links <<<"$2")" '
    $1 == "tell" && $2 == who && $6 ~ /\/commit\// && index(links, " " $6 " ") { from = $3; at = $4 }
    $1 == "told" && $2 == who { told[$3] = $4 }
    END { if (from != "" && told[from] + 0 < at) print from }' <<<"$2"
}

# Tells session $4 on issue $2 that session $3 took it over, with the reason in $5: a claim in git shows nowhere on the page, and they may still be at work.
tell_holder() {
  local note="For $4: $3 took this issue over from you$5"$'\n\n'"If you have finished work, push it and say here where it is, so they can use it. Once you know they have stopped, you can take the issue back: gh ouro-pr claim https://github.com/$1/issues/$2 --as $4 --take-over \"<reason>\" --from $3"
  gh api --method POST "repos/$1/issues/$2/comments" --silent -f body="${note//<!-- ouro-/<!-- ouro }" 2>/dev/null || say "GitHub refused the comment that tells $4, who hears of it only from gh ouro-pr status. Claim #$2 again later to tell them."
}

# The run in which session $3 took issue $2 over may have been cut off before it told the holder. $4 has the issue's events.
finish_telling() {
  local from
  from=$(not_told "$3" "$4")
  [ -z "$from" ] || [ "$dry" = 1 ] || tell_holder "$1" "$2" "$3" "$from" .
}

# Makes $4, a claim that says session $3 has started on issue $2, over its own claim at link $6. $5 is who was assigned. Like a renewal it claims
# nothing when the session let the issue go meanwhile. When GitHub doesn't take it or doesn't show it, the issue is still this session's, so that is
# said and the command goes on. It stops when the session let go, or somebody else has the issue.
say_begun() {
  local name=$1 n=$2 session=$3 base=$6 status=0 events who="" renew_claim=1 renewal="the claim that says it's being built"
  if [ "$dry" = 1 ]; then post_claim "$name" "$n" "$session" "$4" "" "$5"; return 0; fi
  read_user "$name"
  (stop_on_interrupt; let_go=3; post_claim "$name" "$n" "$session" "$4" "the claim still says nobody has started" "$5") || status=$?
  # Never read again after that one: the list can still show the comment that was just deleted.
  [ "$status" != 3 ] || exit 1
  if [ "$status" != 0 ]; then
    events=$(claim_events "$name" "$n") || exit "$status"
    IFS='|' read -r _ who _ <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")"
    [ "$who" = "$session" ] || exit "$status"
    say "#$n is $session's all the same. Its claim may still say nobody has started, so have $session run this later: gh ouro-pr claim https://github.com/$name/issues/$n --as $session"
  fi
  assign_user "$name" "$n"
}

# After session $3's claim or takeover of issue $2: when the claim that stands says its worker has yet to start, and that worker has, makes
# one that says so. A hand-out and the worker it hands to often claim together, and either can land first. looked has the issue's claims.
settle_begun() {
  local name=$1 n=$2 session=$3 who at says begun
  stop_on_interrupt
  [ "$dry" != 1 ] && [ -n "$looked" ] || return 0
  IFS='|' read -r _ who _ at _ <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$looked")"
  IFS='|' read -r says begun _ <<<"$(claim_status 0 "$claim_lapse_seconds" "" worker <<<"$looked")"
  [ "$who" = "$session" ] && [ -n "$says" ] || return 0
  if [ -n "$again" ]; then
    [ -n "$begun" ] || return 0
    say "#$n has its worker's claim too, made at the same moment, so the claim has to say it's being built."
  elif [ -n "$posted" ] && [ -z "$already" ]; then return 0; fi # Its own claim says so, and a run whose claim came after that sees it.
  say_begun "$name" "$n" "$session" "$(printf 'Claimed by %s: building this now.\n\n<!-- ouro-claim: %s -->' "$session" "$session")" "$user_login" "$at"
}

# Every hold on pull request $1, oldest first, as "on <comment id> <its first line>", then those that ended, as "off ...", and
# last "is <comment id> <its node id> <its whole text as JSON>" for each that stands.
# A hold is a "Waiting on ..." comment by somebody with write access, or a "Waiting for ..." one with a "Look again by: <time>" line of its own,
# passed or not, since people also write "Waiting for CI" and mean no hold, and a claim's wait keeps only the claim. A "No longer waiting ..." one ends the hold its marker
# names (<!-- ouro-hold-ended: id -->), or the only one standing when it names none and no end before it did, but "No longer waiting for CI" may mean something else, so that one has to name it. One in a sentence or a code block may be an example, and ends nothing. A quoted line is neither. One
# whose marker names itself is a wait that ended in its own comment (end_wait). The PR clock's everyWait reads them the same way. A failed read is said and fails, since what it missed may be a hold.
holds() {
  local found pick
  # shellcheck disable=SC2016 # jq variables, not shell ones
  pick='
    # The lines of a comment outside its code blocks. plain is false when a fence is indented, quoted, in a list or never closed, or when there is HTML: then
    # nobody can tell here what is code, so every line is given, and that doubt leaves a hold standing. Desk reads it the same way (relays.js).
    def outside_code: (gsub("\r\n?"; "\n") | split("\n")) as $all
      | reduce $all[] as $l ({open: null, lines: [], plain: true}; .open as $open
        | if .plain | not then .
          elif ($l | test("^[\\s>*+\\-\\d.)]+(`{3}|~{3})")) or ($open == null and ($l | test("^[\\s>*+\\-\\d.)]*<")) and ($l | test("^ {0,3}<!-- [^<>]* -->[ \\t]*$") | not)) then .plain = false
          else ([$l | capture("^(?<f>`{3,})[^`]*$").f, capture("^(?<f>~{3,})").f][0]) as $fence
            | if $open then (if $fence and ($fence | startswith($open)) and ($l[($fence | length):] | test("^[ \\t]*$")) then .open = null else . end)
              elif $fence then .open = $fence else .lines += [$l] end end)
      | if .plain and .open == null then {lines, plain} else {lines: $all, plain: false} end;
    def holds_for: outside_code | any(.lines[]; test("^ {0,3}Look again by:[ \\t]*[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}Z[ \\t]*$"))
      and ((.plain and any(.lines[]; test("^ {0,3}<!-- ouro-claim: [A-Za-z0-9._-]+ -->[ \\t]*$"))) | not);
    def marked: capture("^ {0,3}<!-- ouro-hold-ended: (?<id>[0-9]+) -->[ \\t]*$").id;
    # The hold that comment $id ends: null for the only one standing, or "" when it may mean another than it shows. What somebody typed stands above the
    # marker and can hold an open code block, so the two forms end_wait writes are known by what else they say.
    def hold_ended($id): . as $body | (sub("\\s+$"; "") | gsub("\r\n?"; "\n") | split("\n")) as $all
      | (if $all[0] | startswith("No longer waiting: ") | not then null
          elif any($all[]; . == "<!-- ouro-hold-ended: \($id) -->") then $id
          else ([$all[-1:][] | marked][0]) as $last
            | if $last and $all[-2:-1] == [""] and ($all[-3:-2][0] // "" | startswith("That ends [this wait](") and endswith("#issuecomment-\($last)).")) then $last else null end end) as $own
      | if $own then $own else ($body | outside_code) as $o | ([$o.lines[] | marked][0]) as $named
          | if $named and $o.plain then $named elif $body | contains("ouro-hold-ended:") then "" else null end end;
    [.comments[] | select((.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR")) or .author.login == "arimendelow")
     | {id: (.url | split("-") | last), node: .id, body, said: (.body | split("\n")[0] | gsub("[*]{2}|^[\\s_*]+|\\s+$"; ""))}]
    | reduce .[] as $c ({on: [], off: [], named: false};
        if ($c.said | test("^waiting on"; "i")) or (($c.said | test("^waiting for([^a-z]|$)"; "i")) and ($c.body | holds_for)) then .on += [$c]
        elif $c.said | test("^no longer waiting( (on|for)([^a-z]|$)|:|$)"; "i") then
          ($c.body | hold_ended($c.id)) as $end
          | if $end == "" or ($end == null and (($c.said | test("^no longer waiting for"; "i")) or (.on | length) != 1 or .named)) then
              .on |= map(.unended = " (\"\($c.said)\" came later, and ended nothing, because it does not say clearly which wait it means)") | .named = (.named or $end != null)
            else ($end // .on[0].id) as $id
              | .named = (.named or $end != null) | .off += [(.on[], (select($end == $c.id) | $c)) | select(.id == $id)] | .on |= map(select(.id != $id)) end
        else . end)
    | (.on[] | "on \(.id) \(.said)\(.unended // "")"), (.off[] | "off \(.id) \(.said)"), (.on[] | "is \(.id) \(.node) \(.body | tojson)")'
  if ! found=$(gh pr view "$1" --json comments --jq "$pick" 2>/dev/null) && ! found=$(rest_comments "$1" | jq -r "$pick" 2>/dev/null); then
    say "could not read the comments on $1, so a wait on it can't be seen. Try again."
    return 1
  fi
  printf '%s' "$found"
}
# GraphQL and REST each have an hourly allowance, so what gh pr view can't read because the first is spent is asked of the second:
# the comments of pull request $1 as gh gives them, and field $2 (a jq filter) of pull request $1.
rest_comments() {
  local repo=${1#https://github.com/}
  gh api --paginate "repos/${repo%/pull/*}/issues/${1##*/}/comments?per_page=100" 2>/dev/null |
    jq -s '{comments: (add | map({id: .node_id, body, url: .html_url, authorAssociation: .author_association, author: {login: .user.login}}))}'
}
rest_pull() {
  local repo=${1#https://github.com/}
  [[ $1 == https://github.com/*/pull/* ]] || return 1 # a dry run has no pull request to ask about
  gh api "repos/${repo%/pull/*}/pulls/${1##*/}" --jq "$2" 2>/dev/null
}
standing() { sed -n 's/^on //p' <<<"$1"; }

# What this tool writes in a wait about the merge queue: that it was left there, and once it's out, that it left.
queue_words='def left: "It left the merge queue after this was written.";
  def stays: "It was left in the merge queue[^`]*take it out: `gh ouro-pr wait [^ `]+ \"<the fix>, because <why>\" --take-out`( <!-- ouro-stays -->)?";'
# The text on stdin without those, and with everything somebody else wrote.
own_words() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -Rrs "$queue_words"'[rtrimstr("\n") | split("\n")[] | (gsub("^" + stays; "") | gsub(" *<!-- ouro-stays -->"; "")) as $kept
    | select(($kept | sub("\\s+$"; "")) != left and ($kept == . or ($kept | test("\\S")))) | $kept] | join("\n")'
}

# The text comment $1 (its node id) has had since it was written, newest first, against the text this run read ($2, as JSON). Says
# "unread" when GitHub doesn't answer. Otherwise the first line is what it is now:
#   ours     as read, and a wait that this tool wrote on pull request $3 under our account and nobody else has changed
#   same     as read, and somebody's own words
#   ended    a wait that ended in its own comment, with nothing unread before that
#   lost     as ended, or as this run's new wait ($4, as JSON), but written over text this run never read, which follows
#   renewed  this run's new wait, written over the text it read
#   changed  something else
wait_now() {
  local got
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  got=$(gh api graphql -f id="$1" -f query='query($id:ID!){viewer{login} node(id:$id){... on IssueComment{databaseId body viewerDidAuthor userContentEdits(first:100){nodes{diff editor{login}}}}}}' --jq '.data | select(.node.body)' 2>/dev/null) && [ -n "$got" ] || { echo unread; return 0; }
  # A comment nobody has edited has no history. A person's edit on the web leaves \r\n, which this tool never writes.
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -r --argjson was "$2" --arg url "$3" --argjson new "${4:-null}" '
    def plain: gsub("\r"; "") | sub("\\s+$"; "");
    .viewer.login as $me | .node as $c | ($was | plain) as $was | (($new // "") | plain) as $new
    | def ends: startswith("No longer waiting: ") and contains("<!-- ouro-hold-ended: \($c.databaseId) -->");
    [$c.userContentEdits.nodes[] | .diff // "" | plain] as $texts
    | (if ($texts | length) == 0 then [$c.body | plain] else $texts end) as $texts
    | ([$texts[] | select(ends | not)][0] // $was) as $before
    | ($c.body | plain) as $is | ($is | split("\n")) as $lines
    | if $is == $was then
        if $c.viewerDidAuthor and ([$c.userContentEdits.nodes[].editor.login] | all(. == $me)) and ($c.body | contains("\r") | not)
          and ($lines[0] | test("^Waiting (on|for) ")) and $lines[1] == "" and (($lines[2] // "") | test("^Look again by: [0-9T:-]+Z$"))
          and ($lines[-2:][0] | startswith("Once that has happened, or if nobody is on it any more") and endswith(", anyone can end the wait: `gh ouro-pr merge \($url) --done-waiting \"<what came of it>\"`"))
          and ($lines[-1:][0] | sub(" --stay-for [0-9,]+`$"; "`") | sub(" --hold (?=<the link of this comment>`$)"; " --which ")) == "To set a new time or change what it says: `gh ouro-pr wait \($url) \"<all of it again>\" --which <the link of this comment>`"
        then "ours" else "same" end
      elif $new != "" and $is == $new then
        (if ($texts | length) < 2 or $texts[1] == $was or $texts[1] == $new then "renewed" else "lost\n" + $texts[1] end)
      elif $is | ends then (if $before == $was then "ended" else "lost\n" + $before end)
      else "changed" end' <<<"$got" 2>/dev/null || echo unread
}

# Puts back text ($3) that this run's edit of comment $2 on pull request $1 was written over, because somebody wrote it in the same moment.
put_back() {
  if [ -n "$3" ] && gh api --method PATCH "repos/$GH_REPO/issues/comments/$2" --silent -f body="$3" 2>/dev/null; then
    say "Somebody changed that comment in the same moment, so their text is back in it: $1#issuecomment-$2"
  else
    say "Somebody changed that comment in the same moment, and this run wrote over it. GitHub refused to put their text back. It is in the comment's edit history: $1#issuecomment-$2"
  fi
}

# Ends the wait in comment $2 on pull request $1, with what came of it ($3), going by what holds read ($4). It rewrites that comment,
# because GitHub often refuses our account new ones for half an hour or more and still takes an edit (#963). Its first line and
# marker are those of an end in a comment of its own, so every reader takes it as ended, and what it waited for stays below them,
# quoted. GitHub lets us edit anybody's comment, so only a wait this tool wrote is rewritten. A person's own words stay as they
# are, and a new comment ends them. What somebody writes in the comment meanwhile isn't ended: GitHub can't be asked to edit a comment
# only if it's unchanged, so this looks just before and just after.
end_wait() {
  local url=$1 id=$2 came=$3 node was text now out="" posted link="$1#issuecomment-$2" marker="<!-- ouro-hold-ended: $2 -->" try
  local changed="not merged: somebody changed the waiting comment while this ran, so it still waits. Read it, then run the same command again if that has ended too: $link"
  came=${came//<!-- ouro-/<!-- ouro } # another wait's marker, copied in, could be taken for this end's own
  read -r node was <<<"$(sed -n "s/^is $id //p" <<<"$4")"
  now=$(wait_now "$node" "$was" "$url")
  case ${now%%$'\n'*} in
    ended) say "Another run has ended that wait already: $link"; return 0 ;;
    changed|lost) say "$changed"; return 1 ;;
    ours)
      # Its time to look again, its place in the queue and how to end it are over with it.
      text=$(jq -r . <<<"$was" | own_words | sed -E -e '/^Look again by: [^ ]+$/d' -e '/^Once that has happened, or if nobody is on it any more/d' -e '/^To set a new time or change what it says:/d')
      text=$(printf 'No longer waiting: %s\n\n%s\n\nThis wait ended at %s. It was:\n\n%s' "$came" "$marker" "$(utc_minute "$(now_epoch)")" "$(sed 's/^/> /' <<<"$text")")
      out=$(run gh api --method PATCH "repos/$GH_REPO/issues/comments/$id" --jq .html_url -f body="$text" 2>&1) || out="refused: $out"
      if [ "$dry" = 1 ]; then printf '%s\n' "$out"; return 0; fi
      # GitHub can make an edit and lose the answer, so the comment itself decides.
      for try in 1 2 3; do
        now=$(wait_now "$node" "$was" "$url")
        case ${now%%$'\n'*} in
          ended) printf '%s\n' "$link"; return 0 ;;
          changed) say "$changed"; return 1 ;;
          lost) say "not merged."; put_back "$url" "$id" "${now#*$'\n'}"; say "Read it, then run the same command again if that has ended too."; return 1 ;;
        esac
        [ "$try" = 3 ] || sleep "${OURO_PR_REREAD_SECONDS:-2}"
      done
      if [ "${out#refused: }" = "$out" ]; then
        say "not merged: GitHub took the edit that ends the wait, but the comment can't be read back to see that nobody changed it meanwhile. Look at $link, then run the same command again."
        return 1
      fi ;;
  esac
  if posted=$(run gh pr comment "$url" --body "$(printf 'No longer waiting: %s\n\nThat ends [this wait](%s).\n\n%s' "$came" "$link" "$marker")" 2>&1); then
    printf '%s\n' "$posted"
    [ "$dry" = 0 ] || return 0
    now=$(wait_now "$node" "$was" "$url")
    case ${now%%$'\n'*} in changed|lost) ;; *) return 0 ;; esac
    # Our comment would end words nobody here has read.
    say "$changed"
    posted=$(sed -nE 's/.*#issuecomment-([0-9]+).*/\1/p' <<<"$posted" | head -n 1)
    [ -n "$posted" ] && gh api --method DELETE "repos/$GH_REPO/issues/comments/$posted" --silent 2>/dev/null ||
      say "But the new comment, which ends it, could not be taken back. Delete that one if the wait goes on: $url"
    return 1
  fi
  # Either may have arrived with its answer lost.
  if text=$(holds "$url" 2>/dev/null); then
    if grep -q "^off $id " <<<"$text"; then printf '%s\n' "$link"; return 0; fi
    say "not merged: GitHub took no comment that ends the wait, so it still stands: $link. Run the same command again later."
  else
    say "not merged: GitHub refused the comment that ends the wait or lost its answer, and its comments can't be read now, so this can't tell whether the wait has ended. Look at $link, or run the same command again later."
  fi
  [ -z "$out" ] || say "The edit of the waiting comment: ${out#refused: }"
  say "The new comment: $posted"
  return 1
}

# Says what pull request $1 still waits on ($2, from standing), and how to end each. One left in the merge queue may not wait that long.
say_holds() {
  local id text queued
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  queued=$(gh api graphql -f url="$1" -f query='query($url:URI!){resource(url:$url){... on PullRequest{isInMergeQueue}}}' --jq '.data.resource.isInMergeQueue' 2>/dev/null) || queued=""
  if [ "$queued" = true ]; then
    say "It is STILL IN THE MERGE QUEUE, so it can merge before that. If it is wrong, take it out: gh ouro-pr wait $1 \"<the fix>, because <why>\" --take-out"
    say "It waits on:"
  else
    say "It merges once everything it waits on has ended:"
  fi
  while read -r id text; do
    say "- $text"
    say "  When that has ended, run: gh ouro-pr merge $1 --which $id --done-waiting \"<what came of it>\""
  done <<<"$2"
}

# The pull requests and issues that text $2, written in repository $1, names as #6, owner/repo#6 or a link: each once, as
# owner/repo#6 in small letters. As on GitHub, _#6_ names one, and the colour #6b6b6b, step_#6 and #6th don't. Another site's
# address is passed over whole, with any #6 in it.
named_in() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -nr --arg repo "$1" --arg text "$2" '
    "[^\\s<>()\\[\\]\"]*" as $to_its_end
    | [$text | ascii_downcase
     | scan("(?:(?<![a-z0-9.-])(?:https?://)?(?:www\\.)?github\\.com/([a-z0-9_-]+/[a-z0-9._-]+)/(?:pull|issues)/|(?<![a-z0-9])([a-z0-9][a-z0-9_-]*/[a-z0-9._-]+)#|(?<![a-z0-9&])(?<![a-z0-9]_)(?<![a-z0-9]__)#)([0-9]+)(?!_*[a-z0-9])|https?://" + $to_its_end + "|(?<![a-z0-9])(?:[a-z0-9-]+\\.)+[a-z]{2,}/" + $to_its_end)
     | select(.[2]) | "\(.[0] // .[1] // ($repo | ascii_downcase))#\(.[2])"] | unique[]'
}
# Says which open pull requests named in the wait $2 on pull request $1 have a standing wait that names $1 too (#1147). It only
# tells, since two waits can name each other without being stuck, and passes over whatever can't be read.
say_mutual_waits() {
  local repo this ref url held label
  repo=${1#https://github.com/}; repo=${repo%/pull/*}
  this=$(named_in "$repo" "#${1##*/}")
  for ref in $(named_in "$repo" "$2" || true); do
    [ "$ref" != "$this" ] || continue
    url="https://github.com/${ref%#*}/pull/${ref##*#}"
    [ "$(rest_pull "$url" .state || true)" = open ] || continue
    held=$(holds "$url" 2>/dev/null) || continue
    # The whole of each wait: what ends it is often below its first line.
    held=$(sed -nE 's/^is [^ ]+ [^ ]+ //p' <<<"$held" | jq -r . 2>/dev/null) || continue
    named_in "${ref%#*}" "$held" | grep -xF -- "$this" >/dev/null || continue
    label=$ref; [ "${ref%#*}" != "${this%#*}" ] || label="#${ref##*#}"
    say "The wait on $label names this pull request too, so neither may be able to go first. If each waits for the other, decide which goes first, and move the other's condition to it: $url"
  done
}
# The same, for 30 seconds at most, however this command ends: the look has its own process group with its own timer in it, and
# what it finds goes through a file, so it never holds this command's output open.
look_for_mutual_waits() {
  local pid found status=0
  found=$(mktemp "${TMPDIR:-/tmp}/ouro-pr.XXXXXX") || return 0
  set -m
  {
    set +m
    # shellcheck disable=SC2016 # the inner sh's parent: this group's number, which bash 3.2 has no name for. Copilot refuses kill 0.
    pid=$(exec sh -c 'echo "$PPID"')
    (sleep "${OURO_PR_MUTUAL_WAIT:-30}"; rm -f "$found"; kill -- "-$pid") &
    say_mutual_waits "$1" "$2"
  } </dev/null >/dev/null 2>"$found" &
  pid=$!
  set +m
  exec 7<"$found"
  wait "$pid" 2>/dev/null || status=$?
  kill -- "-$pid" 2>/dev/null || true
  cat <&7 >&2
  exec 7<&-
  rm -f "$found"
  [ "$status" = 0 ] || say "ran out of time seeing whether every pull request it names waits for this one."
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
  say "This description seems to say the pull request waits, and no comment that it's waiting stands. If it does wait, record it so someone can end it: gh ouro-pr wait $url \"<what>, because <why>\""
  say "If it needs a release after the merge, merge and keep the issue open instead."
  say "If the merge queue runs the awaited test and a required check enforces it, queue the pull request instead of waiting for a separate run."
}

queue_failed_checks() {
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  gh api graphql --paginate -f owner="${1%%/*}" -f repo="${1#*/}" -f oid="$2" -f endCursor="$3" -f query='
    query($owner:String!,$repo:String!,$oid:GitObjectID!,$endCursor:String){repository(owner:$owner,name:$repo){
      object(oid:$oid){... on Commit{statusCheckRollup{contexts(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{
        ... on CheckRun{name conclusion detailsUrl checkSuite{workflowRun{url}}}
        ... on StatusContext{context state targetUrl}
      }}}}}}}' --jq '.data.repository.object.statusCheckRollup.contexts.nodes[]?
        | select((.conclusion // .state // "") | IN("FAILURE","ERROR","CANCELLED","TIMED_OUT","ACTION_REQUIRED","STARTUP_FAILURE"))
        | ((.name // .context // "check") | gsub("[[:cntrl:]]"; " ")) as $name
        | (.checkSuite.workflowRun.url // .detailsUrl // .targetUrl // "") as $url
        | $name + (if $url == "" then "" else " (" + $url + ")" end)' |
    jq -Rrs 'split("\n") | map(select(. != "")) | join(", ")'
}

merge_status() {
  local url repo number info state queue position enqueued auto held waits id text elapsed behind reason failed strategy extra oid cursor
  url=$(gh pr view "$1" --json url --jq .url) || { say "could not read the pull request."; return 1; }
  repo=${url#https://github.com/}; number=${repo##*/}; repo=${repo%/pull/*}
  # Like watch.sh, a queue entry takes precedence over autoMergeRequest, which GitHub clears on enqueue.
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  if ! info=$(gh api graphql -f owner="${repo%%/*}" -f repo="${repo#*/}" -F number="$number" -f query='
    query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
      state isInMergeQueue mergeQueueEntry{state position enqueuedAt mergeQueue{configuration{mergingStrategy} entries(first:1){totalCount}}
        headCommit{oid statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage endCursor} nodes{
          ... on CheckRun{name conclusion detailsUrl checkSuite{workflowRun{url}}}
          ... on StatusContext{context state targetUrl}
        }}}}} autoMergeRequest{enabledAt}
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
    if [ "$(jq -r '.mergeQueueEntry.state // ""' <<<"$info")" = UNMERGEABLE ]; then
      reason=$(jq -r '.mergeQueueEntry | if has("headCommit") and .headCommit == null then "conflict" elif .headCommit.statusCheckRollup.state == "FAILURE" then "failed" else "unknown" end' <<<"$info")
      case $reason in
        conflict)
          say "GitHub calls it UNMERGEABLE there: it conflicts with its base branch or with one ahead of it, and the queue can't merge it like that."
          warn_queue_replay "$url" ;;
        failed)
          failed=$(jq -r '[.mergeQueueEntry.headCommit.statusCheckRollup.contexts.nodes[]?
            | select((.conclusion // .state // "") | IN("FAILURE","ERROR","CANCELLED","TIMED_OUT","ACTION_REQUIRED","STARTUP_FAILURE"))
            | ((.name // .context // "check") | gsub("[[:cntrl:]]"; " ")) as $name
            | (.checkSuite.workflowRun.url // .detailsUrl // .targetUrl // "") as $url
            | $name + (if $url == "" then "" else " (" + $url + ")" end)] | if length == 0 then "failed check details are unavailable" else join(", ") end' <<<"$info")
          if [ "$(jq -r '.mergeQueueEntry.headCommit.statusCheckRollup.contexts.pageInfo.hasNextPage // false' <<<"$info")" = true ]; then
            oid=$(jq -r '.mergeQueueEntry.headCommit.oid' <<<"$info")
            cursor=$(jq -r '.mergeQueueEntry.headCommit.statusCheckRollup.contexts.pageInfo.endCursor' <<<"$info")
            extra=$(queue_failed_checks "$repo" "$oid" "$cursor") || { say "could not read the remaining queue check details for $url. Try again."; return 1; }
            if [ -n "$extra" ]; then
              if [ "$failed" = "failed check details are unavailable" ]; then failed=$extra; else failed+=", $extra"; fi
            fi
          fi
          say "GitHub calls it UNMERGEABLE there: its queue build failed: $failed."
          strategy=$(jq -r '.mergeQueueEntry.mergeQueue.configuration.mergingStrategy // ""' <<<"$info")
          if [ "$strategy" = HEADGREEN ]; then
            say "In this HEADGREEN queue, it can stay queued and still merge if a build behind it passes, unless the failure is its own."
          fi ;;
        *) say "GitHub calls it UNMERGEABLE there, but the reason is not known." ;;
      esac
    else
      say "Something to add? If it is right as it is, leave it queued and put the rest in a second pull request. If that needs this change or touches the same lines, push its branch now and open its pull request once this has merged (gh ouro-pr --help says how)."
    fi
    say "If it is wrong or would hurt someone, take it out: gh ouro-pr wait $url \"<the fix>, because <why>\" --take-out"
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

# gh ouro-pr wait <pr> "<what>, because <why>". With --which, it rewrites that wait instead of adding one, unless it ended or changed
# since this began.
do_wait() {
  local url held n behind="" text
  # Without this tool's own lines, which hold a "because" of their own.
  text=$(own_words <<<"$2" | tr -d '\r') # Windows' line ends would make the comment somebody else's words
  [[ $text == *[![:space:]]* ]] || { say "say what it waits for and why: gh ouro-pr wait $1 \"<what>, because <why>\""; exit 2; }
  url=$(gh pr view "$1" ${repo_args[@]+"${repo_args[@]}"} --json url --jq .url)
  GH_REPO=${url#https://github.com/}; GH_REPO=${GH_REPO%/pull/*}; export GH_REPO
  for n in $stay_for; do
    # GitHub takes a repository's name in any capitals.
    [[ $n != https:* || $(tr '[:upper:]' '[:lower:]' <<<"${n%/*}") == "$(tr '[:upper:]' '[:lower:]' <<<"https://github.com/$GH_REPO/pull")" ]] ||
      { say "$n is in another repository, so it isn't in this one's queue. Nothing was changed."; exit 2; }
    n=${n##*/}; n=${n#\#}; behind+=${behind:+ }$((10#$n))
  done
  stay_for=$behind
  if [ -n "$hold" ]; then
    held=$(holds "$url") || {
      say "So nothing was changed.$([ "$take_out" = 0 ] || printf ' If it is in the merge queue, it is STILL THERE. To take it out now, run this without --which.')"; exit 1
    }
    grep -q "^on $hold " <<<"$held" || { say "comment $hold is no standing wait on $url, so nothing was changed."; exit 1; }
  fi
  post_wait "$url" "$text" "${held:-}"
}
# $1 (epoch seconds) as the minute a "Look again by:" line gives.
utc_minute() { date -u -d "@$1" +%Y-%m-%dT%H:%MZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%MZ; }
# The pull requests of repository $1 named in the text on stdin, one number a line: "#12", "PR 12", "PR#12", "#11/#12" or a link. A list
# goes on without the sign, as in "PRs 11, 12 and 13", as long as what follows a number doesn't make it a count, as in "#11 and 12 builds".
pulls_named() {
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -Rrs --arg repo "$1" '($repo | gsub("[.]"; "[.]")) as $own
    | "(?=\\s*$|[,;.)!?](?:\\s|$)|\\s+(?:&|(?:to|and|or|has|have|is|are|both|all|first|then|lands?|merges?|merged|pass|because|before|which)\\b))" as $goes_on
    | "(0*[1-9][0-9]{0,8}\\b(?:(?:\\s*,)?\\s*(?:,|\\band\\b|\\bor\\b|&)\\s*0*[1-9][0-9]{0,8}\\b\($goes_on))*)" as $numbers
    | [match("(?:^|[^\\w/.@-]|(?<=[0-9])/)(?:\($own))?#\($numbers)|\\b(?:PRs?|pulls?(?: requests?)?) ?#?\($numbers)|https://github[.]com/\($own)/pull/\($numbers)"; "gi").captures[].string // empty
      | scan("[0-9]+") | sub("^0+"; "")] | unique[]'
}
# The ids of the standing waits in $1 (from holds) that say it was left in the merge queue, one a line.
staying() { sed -n '/<!-- ouro-stays -->/s/^is \([0-9]*\) .*/\1/p' <<<"$1"; }
# Where queued pull request $1 stands in its queue, given the numbers $2 it may wait for, as "<builds>|<why not>|<numbers>" (#1176):
# how many builds taking it out restarts, or "unknown"; why it can't be left in, or nothing; and those of the numbers that are behind it and
# can merge there. It can be left in only when the queue merges on its newest green build, so one behind lands it whatever its own build said,
# and when a required check failed on its own build, so it can't land alone, before what it waits for. One behind it that failed its own build
# can land the same way. One the queue can't build, for a conflict, can't.
place_in_queue() {
  local url=$1 repo n ask="" seen
  local IFS=$' \t\n' # bash 3.2 runs this with the IFS of the read that takes its answer
  repo=${url#https://github.com/}; repo=${repo%/pull/*}
  for n in $2; do ask+=" p$n:pullRequest(number:$n){mergeQueueEntry{position state headCommit{oid} mergeQueue{id}}}"; done
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  seen=$(gh api graphql -f url="$url" -F number="${url##*/}" -f owner="${repo%%/*}" -f repo="${repo#*/}" -f query='query($url:URI!,$number:Int!,$owner:String!,$repo:String!){
    resource(url:$url){... on PullRequest{mergeQueueEntry{position headCommit{statusCheckRollup{contexts(first:100){nodes{
        ... on CheckRun{conclusion isRequired(pullRequestNumber:$number)} ... on StatusContext{state isRequired(pullRequestNumber:$number)}}}}}
      mergeQueue{id configuration{mergingStrategy} entries(first:100){nodes{position headCommit{oid}}}}}}}
    repository(owner:$owner,name:$repo){nameWithOwner'"$ask"'}}' 2>/dev/null) || true
  # shellcheck disable=SC2016 # jq variables, not shell ones
  jq -er --arg numbers "$2" '.data as $data | $data.resource.mergeQueueEntry as $me | ($me.position | numbers) as $place
    | ([$me.mergeQueue.entries.nodes[] | select(.position > $place and .headCommit != null)] | length) as $builds
    | [$numbers | splits("\\s+") | select(. != "") | select($data.repository["p" + .].mergeQueueEntry
        | . != null and .mergeQueue.id == $me.mergeQueue.id and .position > $place and (.state != "UNMERGEABLE" or .headCommit != null))] as $behind
    | (if $me.mergeQueue.configuration.mergingStrategy != "HEADGREEN" then "its queue needs every build to pass"
        elif any($me.headCommit.statusCheckRollup.contexts.nodes[]?; .isRequired and ((.conclusion // .state) | IN("FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"))) | not
          then "no required check is known to have failed on its own build, so that could still merge it first"
        else "" end) as $why
    | "\($builds)|\($why)|\($behind | join(" "))"' <<<"$seen" 2>/dev/null || echo "unknown|its queue couldn't be read|"
}
# What taking it out does to $1 builds, in words.
builds_restart() {
  case $1 in
    0) echo "restarts no other build" ;;
    1) echo "restarts the 1 build behind it" ;;
    unknown) echo "restarts every build behind it (GitHub didn't say how many)" ;;
    *) echo "restarts the $1 builds behind it" ;;
  esac
}
# Stops $1 merging, for a wait that says $2. It takes it out of the merge queue if it is in one: turning auto-merge off leaves it there, and it would still merge.
# With --stay-for it returns 3 and leaves it there, when it can be left. Words can't show whether the change is right, so when it could be left
# for a pull request the wait names, and neither --stay-for nor --take-out says which, it changes nothing and returns 4. A wait that already
# left it there is only rewritten: the queue has moved on since, and that is no reason to take it out, so it returns 5. When another wait
# doesn't let it stay, it changes nothing and returns 4. $3 is what holds read, for a wait that's rewritten. A dry run looks and says the same.
stop_merging() {
  local url=$1 text=$2 held=$3 info id named="$stay_for" builds why behind place n tried=0 already=0 kept other others=""
  # Auto-merge first: with it on, a pull request can join the queue right after the look below. This fails when it was off
  # already, and GitHub ignores it for one that's queued.
  run gh pr merge --disable-auto "$url" >/dev/null 2>&1 || true
  while :; do
    # shellcheck disable=SC2016 # GraphQL variables, not shell ones
    info=$(gh api graphql -f url="$url" -f query='query($url:URI!){resource(url:$url){... on PullRequest{id state isInMergeQueue autoMergeRequest{enabledAt}}}}' \
      --jq '.data.resource | if .state == "MERGED" then "merged" elif .isInMergeQueue then "queued \(.id)" elif .autoMergeRequest then "auto" elif .isInMergeQueue == false then "off" else "unknown" end' 2>/dev/null) || info=unknown
    case $info in
      off)
        if [ "$tried" = 1 ]; then say "It is out of the merge queue."
        elif [ -n "$stay_for" ]; then say "It isn't in a merge queue, so --stay-for changes nothing."; fi
        return 0 ;;
      merged)
        say "$url HAS ALREADY MERGED, so it can't wait. If it's wrong, fix or revert it in a new pull request now."
        return 2 ;;
      auto)
        if [ "$dry" = 1 ]; then say "This would turn auto-merge off."; return 0; fi
        say "AUTO-MERGE IS STILL ON, so it can merge: GitHub refused to turn it off. Run gh ouro-pr wait again, or choose Disable auto-merge on $url"
        return 1 ;;
      queued\ *)
        if [ "$tried" = 1 ]; then
          say "It is STILL IN THE MERGE QUEUE and can merge: GitHub refused to take it out. Run gh ouro-pr wait again, or choose Remove from queue on $url"
          return 1
        fi
        id=${info#queued }
        [ -n "$stay_for" ] || [ "$take_out" = 1 ] || named=$(pulls_named "$GH_REPO" <<<"$text" | tr '\n' ' ')
        place=$(place_in_queue "$url" "$named")
        IFS='|' read -r builds why behind <<<"$place"
        if [ -n "$held" ] || held=$(holds "$url" 2>/dev/null); then
          kept=$(staying "$held")
          while read -r other _; do
            if [ -z "$other" ]; then continue
            elif [ "$other" != "$hold" ]; then grep -qx "$other" <<<"$kept" || others+="${others:+ and }$url#issuecomment-$other"
            elif grep -qx "$other" <<<"$kept"; then already=1; fi
          done <<<"$(standing "$held")"
          [ -n "$why" ] || [ -z "$others" ] || why="something else holds it too: $others"
        else why=${why:-"its comments couldn't be read, and something else may hold it"}; fi
        if [ "$take_out" = 0 ] && [ "$already" = 1 ] && [ -n "$others" ]; then
          say "NOTHING WAS CHANGED: something else holds $url too, and it is STILL IN THE MERGE QUEUE, so it can merge before that ends: $others"
          say "If that has ended, end it there first: gh ouro-pr merge $url --which <that link> --done-waiting \"<what came of it>\""
          say "If it still holds, take it out: run this again with --take-out instead. That $(builds_restart "$builds")."
          return 4
        elif [ -n "$stay_for" ]; then
          for n in $stay_for; do
            [ -n "$why" ] || [[ " $behind " == *" $n "* ]] || why="#$n isn't behind it in the queue, or can't merge there"
          done
          if [ -z "$why" ]; then
            say "It stays in the merge queue, where any green build behind it merges it. Taking it out $(builds_restart "$builds")."
            return 3
          elif [ "$already" = 1 ]; then
            say "It stays in the merge queue, as this wait already said, and can merge at any time. The queue has moved on: $why. If it is wrong, take it out: run this again with --take-out instead."
            return 5
          fi
          say "It can't be left in the merge queue: $why."
        elif [ "$take_out" = 0 ] && [ "$already" = 1 ]; then
          say "NOTHING WAS CHANGED: this wait left $url in the merge queue, where it is STILL and can merge at any time. Run this again and say which is true:"
          say "- This change is right as it is and may still merge: add --stay-for $([ -n "$behind" ] && echo "${behind// /,}" || echo "<the pull request it waits for>")"
          say "- It is wrong, needs something merged first, or waits for anything else too: add --take-out. That $(builds_restart "$builds")."
          return 4
        elif [ "$take_out" = 0 ] && [ -z "$why" ] && [ -n "$behind" ]; then
          say "NOT WAITING YET: $url is STILL IN THE MERGE QUEUE, and any green build behind it merges it. Your reason names #${behind// /, #}, queued behind it, so run this again and say which is true:"
          say "- This change is right as it is and may merge with any of them, such as when a test it doesn't touch failed: add --stay-for ${behind// /,}"
          say "- It is wrong, needs something merged first, or waits for anything else too: add --take-out. That $(builds_restart "$builds")."
          return 4
        fi
        if [ "$dry" = 1 ]; then say "This would take it out of the merge queue, which $(builds_restart "$builds")."; return 0; fi
        say "Taking it out of the merge queue $(builds_restart "$builds")."
        # shellcheck disable=SC2016
        gh api graphql -f id="$id" -f query='mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}' >/dev/null || true
        tried=1 ;;
      *)
        say "COULD NOT SEE whether it is set to merge or in a merge queue, so it may still merge. Look: gh ouro-pr status $url"
        return 1 ;;
    esac
  done
}
# Waits on $1 that say it was left in the merge queue, and stand once it's out, say that no longer. The one being rewritten is written anew.
unstay() {
  local url=$1 held id body
  held=$(holds "$url" 2>/dev/null) || { say "An earlier wait may still say it was left in the merge queue, and it is out now: its comments couldn't be read."; return 0; }
  while read -r id; do
    [ -n "$id" ] && [ "$id" != "$hold" ] || continue
    # Where somebody changed the tool's sentence, theirs stays and this follows it.
    body=$(sed -n "s/^is $id [^ ]* //p" <<<"$held" | jq -r "$queue_words"'[split("\n")[] | gsub("^" + stays; left) | gsub(" *<!-- ouro-stays -->"; "\n\n" + left)
      | if startswith("To set a new time") then sub(" --stay-for [0-9,]+`"; "`") else . end] | join("\n")') &&
      run gh api --method PATCH "repos/$GH_REPO/issues/comments/$id" --silent -f body="$body" ||
      say "Comment $id still says it was left in the merge queue, and it is out now: GitHub didn't take the edit."
  done <<<"$(staying "$held")"
}
# What the text on stdin says was looked at, one a line, without a list's or bold's marks. A line in a code block isn't one.
looks() {
  awk 'match($0, /^ ? ? ?(```+|~~~+)/) { mark = substr($0, RSTART, RLENGTH); rest = substr($0, RLENGTH + 1); sub(/^ +/, "", mark)
      if (open == "") { if (substr(mark, 1, 1) != "`" || rest !~ /`/) { open = mark; next } }
      else if (index(mark, open) == 1 && rest !~ /[^ \t]/) { open = ""; next } }
    open == ""' |
    sed -nE 's/^ {0,3}(([-+*]|[0-9]+[.)])[[:space:]]+)?[*_]*checked[*_]*:[*_]*[[:space:]]*([^[:space:]].*)$/Checked: \3/Ip' | sed -E 's/[[:space:]]+$//'
}
post_wait() {
  local url=$1 text=$2 body given="" deadline="" first rest="" lines="" posted id=$hold stopped=0 is held node was now stays="" keep="" one ends kind="" old merges="Nothing merges it now."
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
    sed '/[^[:space:]]/,$!d' | sed -E -e "1s/$marker//" -e '1s/^[*_]*waiting (on|for)[*_]*:?[*_]*[[:space:]]+//I' \
      -e '1s/^[*_]*what ends the wait[*_]*:[*_]*[[:space:]]*//I' -e '1s/^((a|the) )?run (https:\/\/github\.com\/[^[:space:]]+\/actions\/runs\/[0-9])/\3/I')
  # A claim's marker copied in would make it a claim's wait, which holds no merge.
  text=${text//<!-- ouro-/<!-- ouro }
  for kind in "a release" "a person" "a date" "something outside GitHub"; do
    text=$(sed -E -e "1s/^[*_]*${kind}[*_]*:[*_]*[[:space:]]+/$kind: /I" -e "1s/^${kind}:([^[:space:]])/$kind: \\1/I" <<<"$text")
  done
  kind=""
  first=${text%%$'\n'*}
  [[ $first == *[![:space:]]* ]] || { say "say what it waits for and why: gh ouro-pr wait $url \"<what>, because <why>\". Nothing was changed."; return 2; }
  if [[ "$text" == *$'\n'* ]]; then rest=$(sed '/[^[:space:]]/,$!d' <<<"${text#*$'\n'}"); fi
  # A wait for one pull request or issue ends when that closes, merged or not. An issue once waited on three that had closed unmerged.
  one=$(sed -nE 's/^(the )?((pull request|pr|issue) )?(([[:alnum:]_.-]+\/[[:alnum:]_.-]+)?#[0-9]+|https:\/\/github\.com\/[^[:space:]]+\/(pull|issues)\/[0-9]+)( to (merge|land|close|be merged)| (merging|landing|closing))?( first)?([.,;]?[[:space:]]+because[[:space:]].*)?[.]?$/\4/Ip' <<<"$first")
  [ -z "$one" ] || first=$(sed -E 's/^(the )?((pull request|pr|issue) )?//I' <<<"$first")
  ends=${one:+$one closing, merged or not. If it is a pull request that closed without merging, look first for what took its place.}; ends=${ends:-$first}
  # The writer's own lines for these stay where they are, however many there are.
  grep -qiE 'what ends the wait[*_`]*:' <<<"$text" || lines="What ends the wait: $ends"$'\n'
  grep -qiE 'who looks[*_`]*:' <<<"$text" || lines+="Who looks: anyone who finds it due; start what it needs, end the wait, or set a new time and say what changed."$'\n'
  # Before the comment, which GitHub may refuse: a change that would hurt someone must not merge meanwhile.
  stop_merging "$url" "$text" "$3" || stopped=$?
  # shellcheck disable=SC2016 # the backticks are Markdown
  case $stopped in
    0) unstay "$url" ;;
    2) return 1 ;;
    4) return 2 ;;
    3) stays="where any green build behind it merges it, because the change is right as it is and its own build failed on something else" ;;
    5) stays="where it can merge at any time, because the change is right as it is" ;;
    *) merges="GITHUB CAN STILL MERGE IT, as said above." ;;
  esac
  if [ -n "$stays" ]; then
    stopped=0; keep=" --stay-for ${stay_for// /,}" merges="It is STILL IN THE MERGE QUEUE, so it can merge at any time."
    # shellcheck disable=SC2016 # the backticks are Markdown
    stays=$(printf 'It was left in the merge queue, %s. If it turns out to be wrong, take it out: `gh ouro-pr wait %s "<the fix>, because <why>" --take-out` <!-- ouro-stays -->' "$stays" "$url")
  fi
  # shellcheck disable=SC2016 # the backticks are Markdown
  body=$(printf 'Waiting for %s\n\nLook again by: %s\n%s%s\n\nOnce that has happened, or if nobody is on it any more%s, anyone can end the wait: `gh ouro-pr merge %s --done-waiting "<what came of it>"`\nTo set a new time or change what it says: `gh ouro-pr wait %s "<all of it again>" --which <the link of this comment>%s`' \
    "$first" "$deadline" "$lines" "$rest${stays:+$'\n\n'$stays}" "${session:+ (it was $session)}" "$url" "$url" "$keep")
  if [ -n "$hold" ]; then
    # Taking it out of the queue takes a while, and somebody may have ended the wait meanwhile.
    is=$(grep "^is $hold " <<<"$3")
    held=$(holds "$url") || { say "so the wait was not changed."; return 1; }
    if ! grep -qxF -- "$is" <<<"$held"; then
      say "somebody ended or changed that wait while this ran, so it was not changed: $url#issuecomment-$hold"
      say "$merges If it still has to wait, run this again, without --which if that wait has ended. If not: gh ouro-pr merge $url"
      return 1
    fi
    run gh api --method PATCH "repos/$GH_REPO/issues/comments/$hold" --jq .html_url -f body="$body"
    if [ "$dry" = 0 ]; then
      read -r _ _ node was <<<"$is"
      now=$(wait_now "$node" "$was" "$url" "$(jq -n --arg body "$body" '$body')")
      case ${now%%$'\n'*} in
        lost)
          put_back "$url" "$hold" "${now#*$'\n'}"
          say "So this wait was not written. $merges If it still has to wait, run this again, without --which if that wait has ended. If not: gh ouro-pr merge $url"
          return 1 ;;
        unread) say "The comment can't be read back, so look whether somebody ended or changed it in the same moment: $url#issuecomment-$hold" ;;
      esac
    fi
  else
    posted=$(run gh pr comment "$url" --body "$body")
    printf '%s\n' "$posted"
    id=$(sed -nE 's/.*#issuecomment-([0-9]+).*/\1/p' <<<"$posted" | head -n 1)
  fi
  if [ "$dry" = 1 ]; then
    say "This was a dry run, so $url doesn't wait on anything yet."
  elif [ -n "$stays" ]; then
    say "$url now waits for ${first%.}. It is still queued and can merge at any time. If it turns out to be wrong, take it out: gh ouro-pr wait $url \"<the fix>, because <why>\" --take-out"
  elif [ "$stopped" = 0 ]; then
    say "$url now waits for ${first%.}. Auto-merge is off, and gh ouro-pr merge refuses until it ends."
  else
    say "The wait for ${first%.} is written on $url, but GITHUB CAN STILL MERGE IT, as said above."
  fi
  # Programs end a wait by what it starts with. The reason after "because" may name a person without waiting for them.
  if [[ $first =~ ^(a release|a person|a date|something outside GitHub):[[:space:]]+([^[:space:]]*[^[:space:][:punct:]][^[:space:]]*) ]] && [[ ! ${BASH_REMATCH[2]} =~ ^[Bb]ecause[,.:\;]?$ ]]; then kind=${first%%:*}
  elif grep -qiE "^(\\[#[0-9]+\\]\\()?(($GH_REPO)?#|https://github\\.com/$GH_REPO/(pull|issues)/)${url##*/}(\$|[[:space:]).,;:])" <<<"$first"; then
    say "This wait may not count. It names this pull request itself, which can't end while it waits."
  elif grep -qiE '^(\[#[0-9]+\]\()?(https://github\.com/[[:alnum:]_.-]+/[[:alnum:]_.-]+/(issues|pull|actions/runs)/|([[:alnum:]_.-]+/[[:alnum:]_.-]+)?#)[0-9]+($|[[:space:]).,;:])' <<<"$first"; then kind="a link"
  else
    say "This wait may not count, because programs can't tell what ends it. Start it with #12, a link to an issue, a pull request or a run, or one of these: \"a release: <which one, and what must be in it>\", \"a person: <their role>\", \"a date: <why that date>\", \"something outside GitHub: <what>\"."
  fi
  [ "$(sed -E 's/because.*//I' <<<"$first" | grep -oE '(^|[[:space:]])(([[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+|https://github\.com/[^[:space:]]+/[0-9]+)' | sort -u | wc -l)" -le 1 ] || say "Give several things a wait each, since each ends by itself."
  if [[ $kind != "a date" && $kind != something* ]] && ! grep -qiE 'who (starts|runs)|(starts|runs) (it|the|this|that) |(starts|runs) (it|this|that)([.,;]|$)|will (start|run) |(started|run) by [^[:space:]]|runner:' <<<"$text"; then
    say "Say who starts it, so a later reader knows who will."
  fi
  [ "$kind" = "a date" ] || grep -qiE 'because[[:space:]]+[^[:space:]]' <<<"$text" || say "Say why it waits, so a later reader can tell whether it still has to: \"<what>, because <why>\"."
  # shellcheck disable=SC2016 # the backticks are Markdown
  [[ $kind == "a "[rpd]* || $kind == something* ]] || sed -E 's/because.*//I' <<<"$first" | grep -qiE '(^|[^[:alnum:]_])(reader|reviewer|review|answer|reply|decision|somebody|someone|person)([^[:alnum:]_]|$)' ||
    { grep -qiE 'command:[[:space:]]*[^[:space:]]' <<<"$text" || grep -oE '`[^`]+`' <<<"$text" | grep -E '[[:space:]]|^`[.]?/' >/dev/null; } ||
    say "Add the command to run, if there is one."
  # A wait whose time only ever moves can stand long after what it waited for.
  if [ -n "$hold" ]; then
    old=$(sed -n "s/^is $hold [^ ]* //p" <<<"$3" | jq -r . | tr -d '\r')
    given=$(grep -oiE "$again$time" <<<"$old" | tail -n 1 | sed -E 's/.*([0-9]{4}-[0-9]{2}-[0-9]{2})[Tt ]([0-9]{2}:[0-9]{2}).*/\1T\2Z/' || true)
    if [ -n "$given" ] && [[ "$deadline" > "$given" ]] && [ -z "$(looks <<<"$text" | grep -vxF -e "$(looks <<<"$old")" | sed '/^$/d')" ]; then
      say "You moved its time, so say what you found: run it again with a new line \"Checked: <what you looked at, and why it still isn't there>\"."
    fi
  fi
  say "To change the time or add to it, run this, which rewrites the wait instead of adding one: gh ouro-pr wait $url \"<all of it again>\" --which ${id:-<the link of the comment>}$keep"
  if printf '%s\n' "$text" | grep -qiE '(^|[^[:alnum:]_])(tests?|checks?|runs?|ci)([^[:alnum:]_]|$)'; then
    say "If the merge queue runs this test and a required check enforces it, queue the pull request instead of waiting for a separate run."
  fi
  say "Keep this wait if it can end before the merge, such as a test of a build of this branch. If it needs a release made after the merge, it can never end. Then write \"Relates to #n\" in the description, not \"Fixes #n\", say on that issue what to try, and run: gh ouro-pr merge $url --done-waiting \"it needs a release, so the issue stays open for that\""
  # Once it is written, since nothing read here may hold it up.
  look_for_mutual_waits "$url" "$text"
  [ "$stopped" = 0 ]
}

# Says who else has a live claim on an open issue the pull request is for, and keeps them in claimed_by_others, for
# tell_claimants. It stops nothing: a claim shows who is on an issue, and is no lock (#786). With --take-over it takes the
# claim over. A lapsed claim is said and passed, and so is a read that fails. Runs before anything is pushed.
claimed_by_others="" # "issue|session" lines
check_claims() {
  local name=$1 session=$2 body=$3 now n issue_state assigned events status claim_state who since url last waits
  now=$(now_epoch)
  for n in $(closing_issues "$name" <"$body"); do
    if ! issue_state=$(issue_now "$name" "$n" --jq '.state + "|" + ([.assignees[].login] | join(","))' 2>/dev/null); then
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
    if [ "$who" = "$session" ]; then
      finish_telling "$name" "$n" "$session" "$events"
      # Whoever publishes has started, whatever the claim says. In its own shell: the pull request goes out even when GitHub refuses the comment.
      (posted="" already="" looked=$events; settle_begun "$name" "$n" "$session") || true
      [ "$claim_state" != lapsed ] || [[ $(claim_status 0 "$claim_lapse_seconds" "" worker <<<"$events") == 1* ]] || say "your claim on #$n has run out ($(lapsed_how "$last" "$events")), and a push doesn't bring it back, so anybody can take the issue now. If you're still on it, claim it again: gh ouro-pr claim https://github.com/$name/issues/$n --as $session"
      continue
    fi
    if [ "$claim_state" = lapsed ]; then
      say "the claim on #$n by $who lapsed ($(lapsed_how "$last" "$events"))."
      continue
    fi
    if [ "$take_over_set" = 1 ]; then
      # In its own shell: the finished work goes out whether or not the issue is this session's, and so does it when the assignment is refused.
      if (take_over_issue "$name" "$n" "$session" "$who" "$take_over" "$assigned" "$url"
        [ "$dry" = 1 ] || (say_assigned "$n" "gh ouro-pr claim https://github.com/$name/issues/$n --as $session") || true
        (settle_begun "$name" "$n" "$session") || true); then continue; fi
      status=$(events=$(issue_events "$name" "$n") && printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds") || status="$claim_state|$who|$since|$url|$last"
      [ -n "$status" ] || { say "nobody has #$n now. Publishing anyway."; continue; }
      IFS='|' read -r claim_state who since url last <<<"$status"
      if [ "$who" = "$session" ]; then say "your claim on #$n isn't settled. Publishing anyway; run gh ouro-pr claim https://github.com/$name/issues/$n --as $session to see whether it stands."; continue; fi
    fi
    later=""
    if later=$(may_be_later "$events"); then later=" or later ($later)"; fi
    if [ "$claim_state" = unknown ]; then
      say "$who claimed #$n at $since and may still be on it ($url). Publishing anyway; they hear of it on the issue."
    else
      waits=$(still_waits "$last" "$events")
      say "#$n is claimed by $who since $since ($url)$([ -n "$waits" ] || printf ', last active %s' "$last$later").$waits Publishing anyway; they hear of it on the issue."
    fi
    [ -n "$session" ] || say "You gave no session name, so this can't tell whether that claim is yours. If it is, start each later command with it, as in: OURO_SESSION=$who gh ouro-pr. And ignore the comment on #$n."
    claimed_by_others+="$n|$who"$'\n'
  done
}

# Tells each session in claimed_by_others, on its issue, that pull request $3 has opened. $1 is owner/name and $2 this
# session, empty when whoever runs this gave no name: they may be the claimant (#1109). GitHub can take a comment and lose
# the answer, so it tries again only once it has seen that it isn't there.
tell_claimants() {
  local name=$1 session=$2 pr_url=$3 n who note try notes
  while IFS='|' read -r n who; do
    [ -n "$n" ] || continue
    note="For $who: $session opened $pr_url, which names this issue too. Your claim stands. If it's the same work, agree there which of you goes on."
    [ -n "$session" ] || note="For $who: someone opened $pr_url, which names this issue too, without giving a session name. If it was you, there's nothing to do. If not, your claim stands, and if it's the same work, agree there which of you goes on."
    if [ "$dry" = 1 ]; then say "dry run: #$n would get the comment \"$note\""; continue; fi
    for try in 1 2; do
      if [ "$try" = 2 ]; then
        notes=$(gh api --paginate "repos/$name/issues/$n/comments" --jq '.[].body' 2>/dev/null </dev/null) || break
        if grep -F "For $who: " <<<"$notes" | grep -F " opened $pr_url, " >/dev/null; then say "$who has been told on #$n."; continue 2; fi
      fi
      if gh api --method POST "repos/$name/issues/$n/comments" -f body="$note" >/dev/null 2>&1 </dev/null; then say "told $who on #$n."; continue 2; fi
    done
    say "couldn't tell $who on #$n, or see whether the comment arrived. If it isn't there: gh issue comment https://github.com/$name/issues/$n --body \"$note\""
  done <<<"$claimed_by_others"
  claimed_by_others=""
}

# Said to whoever has an issue when they claim it, before they build: a fix for one place often leaves the same
# cause standing in another. It only asks; nothing checks for an answer.
where_else() {
  say "When you push your branch, link it in a comment on the issue: https://github.com/$1/tree/<branch>. Until a pull request for the issue is open, its pushes keep your claim live only if it's linked."
  say "Once you know the cause, write it in one sentence with no tool, language or file in it (\"a saved copy goes stale\", not \"the price page is old\"). Then look for every other place that sentence is true, and keep looking after you find one. Put the sentence and what you found in the pull request, and file each place as its own issue, so this fix stays small. If you later take on more under this claim, hand part of it on or file a follow-up, comment on the issue who has that part, or that it is free."
}

# After a claim: what its builder looks for, or, when it's still to be handed out, what its worker runs first.
what_next() {
  if [ "$handing_out" = 1 ]; then say "have its worker run this before anything else, so the claim says it has started: gh ouro-pr claim https://github.com/$1/issues/$2 --as $3"
  else where_else "$1"; fi
}

# gh ouro-pr claim <issue>: assigns this session's gh user and says so on the issue. A live claim by another session
# refuses, unless --take-over takes it over; a lapsed one is said and replaced. When two sessions claim together, the first wins
# and the second's claim is deleted.
# This session's own live claim is left alone unless --renew is requested in its last hour, or it says its worker has yet to start: then
# this is the worker, so it posts one that says it's building. --handing-out claims an issue for a worker still to be found, and leaves those words.
do_claim() {
  local name=$1 n=$2 session=$3 now issue_state assigned events status claim_state who since url="" last ends plain_ends plain waits holder unstarted="" handing="" begun="" offer="" plus="" opening="Claimed by $session: building this now."
  if [ "$handing_out" = 1 ]; then
    opening="Claimed by $session: b$not_begun"
    again="gh ouro-pr claim https://github.com/$name/issues/$n --as $session --handing-out"
  fi
  [ -n "$session" ] || { say "claim needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  issue_state=$(issue_now "$name" "$n" --jq '.state + "|" + ([.assignees[].login] | join(","))') || { say "could not read #$n, so nothing was claimed."; exit 1; }
  IFS='|' read -r issue_state assigned <<<"$issue_state"
  [ "$issue_state" = open ] || { say "#$n is $issue_state: nothing to claim."; exit 2; }
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was claimed."; exit 1; }
  # A worker of an earlier start can still turn up. Under a name of its own it's refused once somebody else has the issue.
  if [ "$starts" = 1 ] && awk -F'|' -v session="$session" '$1 ~ /^(claim|by|takeover|handed|release)$/ && $2 == session { found = 1 } END { exit !found }' <<<"$events"; then
    say "$session has claimed #$n before, and each start needs a name of its own: with the same one, a late worker and a new one would both be let in. Nothing was claimed. Give --as and the worker a new name, such as $session-2."
    exit 2
  fi
  find_saved_work "$name" "$n" "$events"
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  if [[ $status == "live|$session|"* ]] && [ "$dry" != 1 ]; then settle "$name" "$n" "$session" "$events"; fi
  # Whether the claim that stands is this session's own and says its worker has yet to start, and whether that worker has claimed it all the same.
  IFS='|' read -r _ who _ <<<"$status"
  if [ -n "$status" ] && [ "$who" = "$session" ]; then IFS='|' read -r handing begun _ <<<"$(claim_status "$now" "$claim_lapse_seconds" "" worker <<<"$events")"; fi
  if [ "$renew_claim" = 1 ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ -z "$status" ] || [ "$who" != "$session" ]; then
      say "only the session holding #$n can renew its claim; nothing was claimed."; exit 1
    fi
  fi
  if [ -n "$take_over_from" ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    if [ -z "$status" ]; then
      say "#$n has no claim; expected $take_over_from, so nothing was claimed."
      exit 1
    # A run may have taken it over for this worker already.
    elif [ "$who" != "$take_over_from" ] && { [ -z "$handing" ] || [ "$handing_out" = 1 ]; } \
      && ! { [ "$who" = "$session" ] && took_over "$session" "$take_over_from" "$(claim_status "$now" "$claim_lapse_seconds" "" links <<<"$events" | cut -d' ' -f1)" "$events"; }; then
      say "#$n is claimed by $who since $since ($url), not $take_over_from; nothing was claimed."
      exit 1
    fi
  fi
  if [ -n "$status" ]; then
    IFS='|' read -r claim_state who since url last <<<"$status"
    [ "$who" != "$session" ] || finish_telling "$name" "$n" "$session" "$events"
    if [ "$who|$claim_state" = "$session|live" ]; then
      ends=$(($(awk -F'|' -v at="$last" '$5 == at { e = $4 } END { print e }' <<<"$events") + claim_lapse_seconds))
      # A renewal doesn't count the time the claim waits until: whoever goes on with the work renews first and takes the wait out after,
      # so what is left has to stand without it.
      plain_ends=$ends; waits=$(awk -F'|' -v at="$last" '$1 == "waits" && $5 == at { print 1; exit }' <<<"$events")
      if [ -n "$waits" ]; then
        plain_ends=0; plain=$(grep -Ev '^(waits|stood|maybe)[|]' <<<"$events")
        IFS='|' read -r claim_state who _ _ last <<<"$(claim_status "$now" "$claim_lapse_seconds" <<<"$plain")"
        if [ "$who|$claim_state" = "$session|live" ]; then plain_ends=$(($(awk -F'|' -v at="$last" '$5 == at { e = $4 } END { print e }' <<<"$plain") + claim_lapse_seconds)); fi
        who=$session; claim_state=live
      fi
      if [ "$renew_claim" = 1 ] && [ $((plain_ends - now)) -le $((claim_lapse_seconds / 2)) ]; then
        # A renewal keeps what the claim said of its worker, except that a worker's own says it has started.
        [ -z "$begun" ] || opening="Claim renewed by $session: still working on this."
        say "renewing your claim on #$n before it lapses."
      elif [ -n "$handing" ] && [ "$handing_out" = 1 ] && [ -n "$begun" ]; then
        # An earlier run was cut off before it could put this right.
        opening="Claimed by $session: building this now."
        say "the worker of #$n has claimed it, but the claim said nobody had started, so this one says it's being built."
        say_begun "$name" "$n" "$session" "$(printf '%s%s\n\n<!-- ouro-claim: %s -->' "$opening" "${saved_note:+ $saved_note}" "$session")" "$assigned" "$url"
        say_saved "$name"
        if [ "$dry" = 1 ]; then say "dry run: nothing was posted on #$n."; return 0; fi
        say_assigned "$n"
        return 0
      elif [ -n "$handing" ] && [ "$handing_out" != 1 ]; then
        say "#$n is yours. Its claim said nobody had started, so this one says you have."
        say_begun "$name" "$n" "$session" "$(printf '%s%s\n\n<!-- ouro-claim: %s -->' "$opening" "${saved_note:+ $saved_note}" "$session")" "$assigned" "$url"
        say_saved "$name"
        if [ "$dry" = 1 ]; then say "dry run: nothing was posted on #$n."; return 0; fi
        say_assigned "$n"
        [ "$renew_claim" = 1 ] || where_else "$name"
        return 0
      else
        if [ -z "$handing" ] && [ "$handing_out" = 1 ] && [ "$renew_claim" != 1 ]; then
          plus="at least "; [ -z "$waits" ] || plus="" # a push can only make it later than a claim's own two hours
          say "#$n is already claimed by $session, until ${plus}$(utc_when "$ends" "$now") UTC, and its claim says it's being built, so nothing was changed. If nobody is building it any more, release it and claim it again."
        elif [ "$renew_claim" = 1 ]; then
          say "#$n is yours until at least $(utc_when "$ends" "$now") UTC, so nothing was posted. If your worker is still going, renew it from $(utc_when $((plain_ends - claim_lapse_seconds / 2)) "$now") UTC."
        elif [ -n "$waits" ]; then
          say "#$n is already claimed by $session, until $(utc_when "$ends" "$now") UTC, because its claim waits. If it still waits then, move that time and add a new line to the claim, Checked: <what you looked at, and why it still isn't there>. If the work goes on, run this with --renew first, then take the wait out."
        else
          say "#$n is already claimed by $session, until at least $(utc_when "$ends" "$now") UTC. A push to its pull request or linked branch makes that later."
        fi
        say_saved "$name"
        # A hand-out often claims in the worker's own name, so this may be the first the worker sees.
        [ "$dry" = 1 ] || [ "$renew_claim" = 1 ] || [ "$handing_out" = 1 ] || where_else "$name"
        # An earlier run may have been cut off before it assigned.
        read_user "$name"
        case ",$assigned," in *",${user_login:-,},"*) return 0 ;; esac
        if [ "$dry" = 1 ]; then run gh api --method POST "repos/$name/issues/$n/assignees" -f "assignees[]=@me"; return 0; fi
        assign_user "$name" "$n"
        say_assigned "$n"
        return 0
      fi
    fi
    if [ "$who" = "$session" ] && [ "$claim_state" != live ]; then
      if [ "$claim_state" = unknown ] && [ "$handing_out" = 1 ] && [ "$renew_claim" != 1 ] && [ -n "$begun" ]; then
        say "#$n has been $session's since $since ($url), and its worker may still be on it: its activity couldn't be read. So nothing was changed. Try again in a few minutes."
        exit 1
      fi
      # Once it has lapsed, only a renewal is about the worker that had it: --handing-out is for the next one.
      if [ -n "$begun" ] && { [ "$handing_out" != 1 ] || [ "$renew_claim" = 1 ]; }; then opening="Claim renewed by $session: still working on this."; fi
      if [ "$claim_state" = lapsed ]; then say "your claim on #$n lapsed ($(lapsed_how "$last" "$events")), so claiming it again renews it."
      else say "your claim on #$n may have lapsed: its activity couldn't be read. Claiming it again renews it."; fi
    elif [ "$who" = "$session" ]; then :
    elif [ "$claim_state" = unknown ] && [ "$take_over_set" != 1 ]; then
      say "$who claimed #$n at $since ($url) and may still be on it, so nothing was claimed. Try again in a few minutes, or ask them."
      exit 1
    elif [ "$claim_state" = lapsed ]; then
      say "the claim on #$n by $who lapsed ($(lapsed_how "$last" "$events"))."
      # One told to take it over anyway needn't look again.
      [ "$take_over_set" = 1 ] || judged="lapsed|$who"
    elif [ "$take_over_set" = 1 ]; then
      take_over_issue "$name" "$n" "$session" "$who" "$take_over" "$assigned" "$url" "" "${handing_out:+B$not_begun}"
      settle_begun "$name" "$n" "$session"
      say_saved "$name"
      [ "$dry" = 1 ] || { say_assigned "$n" "gh ouro-pr claim https://github.com/$name/issues/$n --as $session${handing_out:+ --handing-out}"; what_next "$name" "$n" "$session"; }
      return 0
    elif [ "$handing_out" != 1 ] && unstarted=$(unstarted_since "$name" "$n" <<<"$events") && [ -n "$unstarted" ] && [ $((now - unstarted)) -ge "$unstarted_seconds" ]; then
      # Its worker still waits in line, on a Mac that may have no room for hours, and this session can start now (arimendelow/desk#891).
      say "#$n was claimed for $who ($url), and nobody has started on it since $(utc_when "$unstarted" "$now") UTC, so it's yours to take."
      judged="unstarted|$who"
      take_over_issue "$name" "$n" "$session" "$who" "nobody had started on it" "$assigned" "$url"
      judged=""
      settle_begun "$name" "$n" "$session"
      say_saved "$name"
      [ "$dry" = 1 ] || { say_assigned "$n" "gh ouro-pr claim https://github.com/$name/issues/$n --as $session"; what_next "$name" "$n" "$session"; }
      return 0
    else
      # An earlier run may have been cut off before it said that its user stays assigned, while its claim that came second is still there to drop.
      # The holder's has to be there too, or the issue would look free.
      if [ -n "$(printf '%s\n' "$events" | claim_status 0 "$claim_lapse_seconds" "$session")" ]; then
        read_user "$name"
        holder=$(claimant_user "$who" "$events")
        if [ -n "$user_login" ] && [ "$holder" != "$user_login" ] && [[ ",$assigned," = *",$user_login,"* && ",$assigned," = *",${holder:-,},"* ]]; then
          assigner="an earlier run of yours" say_kept_assigned "$name" "$n" "your claim came second"
        fi
      fi
      # Its comment goes last, because it's how a rerun knows to say that the user stays assigned.
      drop_second_claims "$name" "$n" "$session" "$events"
      if took_over "$who" "$session" "$url" "$events"; then
        say "$who took #$n over from you at $since ($url). If you have finished work, push it and tell them on #$n where it is. Once you know they have stopped, you can take it back: gh ouro-pr claim https://github.com/$name/issues/$n --as $session${handing_out:+ --handing-out} --take-over \"<reason>\" --from $who"
        exit 1
      fi
      say "#$n is claimed by $who since $since ($url).$(still_waits "$last" "$events") Coordinate with that session, have it run gh ouro-pr release $n, or, once you know it has stopped, take the issue over: gh ouro-pr claim https://github.com/$name/issues/$n --as $session${handing_out:+ --handing-out} --take-over \"<reason>\" --from $who. That takes nothing if somebody else has it by then."
      exit 1
    fi
  fi
  # The claim first, so that whatever is refused after it, the issue is claimed.
  # It assigns even if the issue looked assigned before: another session's release may have unassigned it since.
  base=$url
  [[ $opening != *"$not_begun" ]] || offer=$(say_takeable "$name" "$n")
  post_claim "$name" "$n" "$session" "$(printf '%s%s%s\n\n<!-- ouro-claim: %s -->' "$opening" "${saved_note:+ $saved_note}" "$offer" "$session")" "nothing was claimed" "$assigned"
  judged=""
  settle_begun "$name" "$n" "$session"
  say_saved "$name"
  if [ "$dry" = 1 ]; then say "dry run: nothing was posted on #$n."; return 0; fi
  say_assigned "$n"
  say "claimed #$n as $session."
  [[ $posted != */commit/* ]] || say "To add notes to it: gh ouro-pr claim https://github.com/$name/issues/$n --as $session --says \"<all your notes>\". They replace the ones before."
  what_next "$name" "$n" "$session"
}

# What a failed start may say where anybody can read it, from its last line on stdin: words from this list, numbers below 1000 and error codes.
# Launchers also name machines, people, projects and paths, in any shape, so every other word becomes "...". What follows "Fix:" is for whoever
# ran the launcher, and would read as an order to whoever finds the issue.
start_words="a access account admission after again already an and another answer any are as at auth be because been before behind box branch busy but by calls can cannot capacity changed check checked claim claimed command completion confirm confirmed connect connection copy could customization denied did didn't directory disk do does doesn't draft ended error exist existing exit expired failed file for found free from full gh git had has have here host however if in incomplete inconsistent installed is isn't it its lane last launch launched launcher left limit load login long lost made many may memory might minutes missing more must network never new newest no none not nothing of off on one only open or ordinary other out over permission pickup placement power probe queued quota ran rate read reading record records refused release replace reply request resolve responding response resume room run running seconds sent shared signed since so space stale start started starting state status still stopped submission submitted such taken than that the then there this timed timeout to token too tool under unexpected unknown unreadable unrecognized until up usable use used verified wait waiting was wasn't were when while with within without work worker writer wrong yet"
# The line on stdin that says why a start failed. Of one claim behind another, the one that ran the launcher has said it. Any other line of this
# script's own is about the other claim, and would read as if the issue were still taken.
last_said() {
  LC_ALL=C tr -d '\r' | LC_ALL=C awk '
    sub(/^ouro-pr: the start said last: /, "") { inner = $0; next }
    NF && !/^ *Fix:/ { last = $0 }
    END { if (inner != "") print inner; else if (last !~ /^ouro-pr: /) print last }'
}
said_safely() {
  LC_ALL=C awk -v list="$start_words" '
    BEGIN { n = split(list, w, " "); for (i = 1; i <= n; i++) known[w[i]] = 1
      n = split("EACCES ECONNREFUSED ECONNRESET ENOENT ENOSPC ENOTFOUND EPIPE ETIMEDOUT", w, " "); for (i = 1; i <= n; i++) code[w[i]] = 1 }
    {
      sub(/(^| )Fix:.*/, ""); out = ""; said = 0
      for (i = 1; i <= NF && length(out) < 300; i++) {
        bare = $i; gsub(/^\(+|[).,:;!?]+$/, "", bare); number = bare ~ /^[0-9][0-9]?[0-9]?s?$/
        # Numbers in a row can be one long code.
        if (tolower(bare) in known || bare in code || (number && $(i - 1) !~ /^\(?[0-9]/ && $(i + 1) !~ /^\(?[0-9]/)) { out = out (out == "" ? "" : " ") $i; if (bare !~ /^[0-9]/) said++ }
        else if (out !~ /\.\.\.$/) out = out (out == "" ? "" : " ") "..."
      }
      if (out !~ /\.\.\.$/) sub(/\.$/, "", out)
      if (said > 1 || out ~ /E[A-Z]+/) print out
    }'
}

# Whether the command that starts a worker tells it to claim number $1 (of $3, when that is known) as session $2, in its words or in a file one of them names. A worker that
# isn't told both can't make the claim its own, and one for an issue and its pull request has to claim each.
names_worker() {
  local repo=${3:-[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+} word file say_so
  [ -z "${3:-}" ] || repo=${3//./\\.}
  say_so="ouro-pr(\\.sh)?[\"']? claim [\"'<]?(https://github\\.com/$repo/issues/|($repo)?#)?$1[\"'>]? --as [\"']?${2//./\\.}(\$|[^A-Za-z0-9._-]|\\.(\$|[^A-Za-z0-9._-]))"
  if [[ "${start_command[*]}" =~ $say_so ]]; then return 0; fi
  for word in "${start_command[@]}"; do
    for file in "$word" "${word#*=}" "${word#@}"; do
      if [ -f "$file" ] && grep -E -- "$say_so" "$file" >/dev/null 2>&1; then return 0; fi
    done
  done
  return 1
}

# Whether a worker claims issue $2 of $1 as $3 soon after its start succeeded. One launcher reported success for a worker that had already ended
# without a claim, and the issue looked taken for half an hour. Letting go costs a slow worker nothing: it can still claim while the issue is free.
claim_soon_seconds=${OURO_PR_CLAIM_SOON:-300}
# Returns 1 when none has in time, 2 when GitHub couldn't be read at the end, and 3 when the claim is gone.
claimed_soon() {
  local until=$((SECONDS + claim_soon_seconds)) events who
  [ "$claim_soon_seconds" != 0 ] || return 0 # the tests' starts without a worker
  while :; do
    [ -z "$stopped" ] || until=$SECONDS
    if events=$(claim_events "$1" "$2"); then
      if worker_claimed "$3" <<<"$events"; then return 0; fi
      IFS='|' read -r _ who _ <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")"
      if [ -n "$who" ] && [ "$who" != "$3" ]; then claim_tried=""; return 3; fi # somebody else has it, so nothing of this run's is left
      if awk -F'|' -v who="$3" '$1 == "release" && $2 == who { found = 1 } END { exit !found }' <<<"$events"; then return 3; fi
      [ "$SECONDS" -lt "$until" ] || return 1
    else [ "$SECONDS" -lt "$until" ] || return 2; fi
    sleep "$((claim_soon_seconds < 20 ? 1 : 20))" >/dev/null 2>&1 & # a stop ends a wait at once, but not a command in front
    wait $! || true
  done
}

# Claims issue $2 of $1 as $3 and runs the command that starts its worker, then exits as that did, or with 1 when it succeeded and no worker claims.
# However this ends, it lets go of a claim that no worker has made its own. Callers that did so themselves, in a later step, kept issues for up to 40 minutes that nobody was on.
start_worker() {
  local got=0 signal said
  worker_started=""
  # shellcheck disable=SC2064 # the issue is known now
  trap "$(printf 'let_go_unless_started $? %q %q %q' "$1" "$2" "$3")" EXIT
  # shellcheck disable=SC2064 # as above
  for signal in INT:130 TERM:143 HUP:129; do trap "exit ${signal#*:}" "${signal%:*}"; done
  do_claim "$1" "$2" "$3"
  # Another run made the same claim at the same moment, and starts the worker. Of two in comments the first does.
  [ -n "$already" ] || [[ "$mine " == *" $(awk -F'|' -v who="$3" '($1 == "claim" || $1 == "takeover") && $2 == who { print $6; exit }' <<<"$looked") "* ]] || already=1
  if [ -n "$already" ]; then say "another run has just claimed #$2 as $3, so this one starts nobody."; exit 1; fi
  # Stopped while the command runs, it goes by how that ends, and then waits for nobody.
  for signal in INT:130 TERM:143 HUP:129; do trap "stopped=${signal#*:}" "${signal%:*}"; done
  # gh's wrapper on our Macs sets GH_DEBUG for its own count, and the command's own gh would then print every request.
  # Its stderr is shown once it ends, and the last line is kept for the release. A pipe would last as long as a worker that still holds it.
  said=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-said.XXXXXX") || said=/dev/null
  start_ran=1
  if [ "$said" = /dev/null ]; then env -u GH_DEBUG "${start_command[@]}" || got=$?
  else
    env -u GH_DEBUG "${start_command[@]}" 2>"$said" || got=$?
    cat "$said" >&2 || true
    start_said=$(last_said <"$said" | said_safely) || start_said=""
    rm -f "$said" 2>/dev/null || true # Windows keeps a file that a worker still has open
  fi
  if [ "$got" = 0 ]; then
    start_silent="but the run was stopped before a worker had claimed"
    for signal in INT:130 TERM:143 HUP:129; do trap "exit ${signal#*:}" "${signal%:*}"; done
    local soon=0
    claimed_soon "$1" "$2" "$3" || soon=$?
    case $soon in
      0) worker_started=1 ;;
      2) worker_started=1; say "the start succeeded, but GitHub couldn't be read, so this doesn't know whether the worker has claimed #$2. The claim stays. Check later: gh ouro-pr status https://github.com/$1/issues/$2" ;;
      *) if [ -n "$stopped" ]; then exit "$stopped"; fi
        got=1 start_silent="but no worker claimed"; [ "$soon" = 3 ] || start_silent+=" within $((claim_soon_seconds / 60)) minutes"
        say "the start said last: ${start_silent#but }" ;;
    esac
  elif [ -n "$start_said" ]; then say "the start said last: $start_said"; fi # a claim in front of this one looks for this line
  exit "$got"
}
let_go_unless_started() {
  local ended=$1 name=$2 n=$3 session=$4 try got
  trap : INT TERM HUP
  # A run stopped while it pushes doesn't know whether GitHub took the claim, so anything but a claim never tried is looked up.
  if [ -n "$worker_started" ] || [ -n "$already" ] || [ -z "$claim_tried" ]; then leave; exit "$ended"; fi
  for try in 1 2 3; do
    [ "$try" = 1 ] || sleep "${OURO_PR_LET_GO_WAIT:-$((try * 20))}" || true
    got=0
    (free_unstarted "$name" "$n" "$session" "$ended") || got=$?
    case $got in
      0) leave; exit "$ended" ;;
      3) ;; # It may have been stopped before it heard that GitHub took the claim, which can take a moment to show.
      7) leave; [ -z "$start_silent" ] || { say "its worker has just claimed #$n as $session."; exit 0; } # and its start succeeded
        say "no worker was started on #$n, or its start ended with exit $ended, but a worker has claimed it as $session, so it wasn't let go. See who has it: gh ouro-pr status https://github.com/$name/issues/$n"; exit "$ended" ;;
    esac
  done
  leave
  [ "$got" != 3 ] || { say "no worker was started on #$n (exit $ended), and it doesn't show a claim by $session. If one still appears, run this: gh ouro-pr release https://github.com/$name/issues/$n --as $session \"no worker started\""; exit "$ended"; }
  say "no worker has claimed #$n that this could see (exit $ended), and the claim couldn't be released. Unless gh ouro-pr status https://github.com/$name/issues/$n shows a worker's claim, run this: gh ouro-pr release https://github.com/$name/issues/$n --as $session \"no worker started\""
  exit "$ended"
}
# Whether a worker has claimed as session $1, by claim_events lines on stdin. Each start has a name of its own, so any claim in it but the run's is a worker's.
worker_claimed() {
  awk -F'|' -v who="$1" '$1 == "handing" { handing[$6] = 1 } ($1 == "claim" || $1 == "takeover" || $1 == "handed") && $2 == who { made[$6] = 1 } END { for (at in made) if (!(at in handing)) exit 0; exit 1 }'
}
# Releases issue $2 for session $3 unless a worker has claimed it. Returns 3 when that session doesn't hold it, and 7 when a worker has it.
free_unstarted() {
  local name=$1 n=$2 session=$3 events who got=0 released words ended
  # Some launchers stop waiting while their worker may still come up, so this says what is known: nobody has claimed.
  if [ -n "$start_silent" ]; then ended="The command that starts one succeeded, $start_silent"
  elif [ -n "$start_ran" ]; then ended="The command that starts one ended with exit $4${start_said:+ and said last: \"$start_said\"}"
  else ended="The run ended with exit $4 before it started one"; fi
  words=$(printf 'Released by %s: no worker has claimed this. %s. A worker that still turns up has to claim it first, as anybody else does.\n\n<!-- ouro-claim-release: %s -->' "$session" "$ended" "$session")
  unstarted_or_stop() {
    events=$(claim_events "$name" "$n") || exit 1
    IFS='|' read -r _ who _ <<<"$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")"
    if [ -z "$who" ] && awk -F'|' -v who="$session" '$1 == "release" && $2 == who { found = 1 } END { exit !found }' <<<"$events"; then
      # An earlier try's release landed without an answer, or the worker let it go.
      read_user "$name"; [ -z "$user_login" ] || unassign_user "$name" "$n" "$session"
      exit 0
    fi
    [ "$who" = "$session" ] || exit 3
    ! worker_claimed "$session" <<<"$events" || exit 7
  }
  unstarted_or_stop
  guard="" judged="" # a run stopped while it claimed still has these, and then git would be asked whether it may claim
  letting_go=$session
  write_claim "$name" "$n" "$words" || got=$?
  letting_go=""
  case $got in
    0) ;;
    7) exit 7 ;;
    *) unstarted_or_stop # git may have taken 45 seconds to say nothing
      issue_comment "$name" "$n" "$words" "it was not released" ;;
  esac
  released=$posted
  # A worker that claimed between the last look and the release was told that the issue is its own. So the release goes, not the claim.
  if events=$(claim_events "$name" "$n") && worker_claimed "$session" <<<"$events"; then
    if [ -z "$(claim_status "$(now_epoch)" "$claim_lapse_seconds" <<<"$events")" ]; then undo_release "$name" "$n" "$released"; fi
    exit 7
  fi
  say "released #$n ($released), because no worker has claimed it."
  read_user "$name"
  [ -z "$user_login" ] || unassign_user "$name" "$n" "$session"
}
undo_release() {
  if [[ $3 == */commit/* ]]; then write_claim "$1" "$2" "ouro-claim withdraws ${3##*/}"
  else gh api --method DELETE "repos/$1/issues/comments/${3##*#issuecomment-}" --silent; fi || say "a worker claimed #$2 just as it was released, and the release ($3) couldn't be taken back. Have it claim again."
}

# Reads what this folder, a clone of $1, shows of the work a session leaves behind. Sets left_note, for the release, and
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

# A release's words on standard input, as the release gives them: paragraphs and lines stay separate, except lines that could read
# as a claim marker or a "Ready for review:" line are quoted. A time to look again comes after it, with its "Look again by:" at the
# start of a line, because programs read the time only there, and what the wait is for only from the words after it (#903). Those
# words are the rest of the time's paragraph, behind a label; each of several times gets them all. A time with no words takes the
# paragraph before it, or else the one after it. Of two times on one line the last counts, as for a wait. One in quotes or a code fence is none.
release_words() {
  tr '\r' ' ' | sed 's/[[:space:]]*$//' | awk '
    function add(more) { sub(/[ \t]+$/, "", more); if (more != "") said[NR] = said[NR] (said[NR] == "" ? "" : "\n") more }
    function fence_after(line, open, marker) {
      if (match(line, /^[[:space:]]{0,3}(```+|~~~+)/)) {
        marker = substr(line, 1, RLENGTH); sub(/^[[:space:]]+/, "", marker)
        if (open == "") return marker
        if (substr(marker, 1, 1) == substr(open, 1, 1) && length(marker) >= length(open) && line ~ /^[[:space:]]*[`~]+[[:space:]]*$/) return ""
      }
      return open
    }
    BEGIN { RS = ""; again = "look again by[*_`]*[ \t]*:[*_` \t]*[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]" }
    { n = split($0, line, "\n")
      for (i = 1; i <= n; i++) {
        low = tolower(line[i]); at = 0
        next_fence = fence_after(line[i], fenced)
        if (next_fence != fenced) fenced = next_fence
        else if (!fenced && low !~ /^[ \t]*([-+*][ \t]+)?>/) while (match(substr(low, at + 1), again)) { at += RSTART; size = RLENGTH }
        protected = (line[i] ~ /^[[:space:]]*<!--[ \t]*ouro-claim(-release)?: [A-Za-z0-9._-]+[ \t]*-->[[:space:]]*$/ || line[i] ~ /^[[:space:]]*Ready for review:/)
        line_out = line[i]
        if (protected) sub(/^([ \t]*)/, "&> ", line_out)
        head = substr(line[i], 1, at - 1)
        if (protected) sub(/^([ \t]*)/, "&> ", head)
        if (!at || head ~ /("|“)$/) { add(line_out); continue }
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
      for (i = 1; i <= NR; i++) if (!times[i] && said[i] != "") first = first (first == "" ? "" : "\n\n") said[i]
      split(first, line, "\n")
      out = (first == "" ? "." : (fence_after(line[1], "") == "" ? ": " : ":\n") first)
      for (i = 1; i <= NR; i++) for (k = 1; k <= times[i]; k++) out = out "\n\nLook again by: " time[i, k] (said[i] == "" ? "" : "\nWhat is left: " said[i])
      # The real release marker is appended after this text and must not end up inside an unclosed example.
      n = split(out, line, "\n"); fenced = ""
      for (i = 1; i <= n; i++) fenced = fence_after(line[i], fenced)
      printf "%s%s", out, (fenced == "" ? "" : "\n" fenced)
    }'
}

# gh ouro-pr release <issue> ["<what is left>"]: says this session has stopped, and what work it leaves, so the next one needn't
# ask (#860). The session's own words win over what the folder shows, because one folder can hold work for several issues.
# Only the session that holds the claim can release it, lapsed or not.
do_release() {
  local name=$1 n=$2 session=$3 left=$4 to=$5 now events status who here says issue_state assigned url
  [ -n "$session" ] || { say "release needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  now=$(now_epoch)
  events=$(issue_events "$name" "$n") || { say "could not read #$n's comments, so nothing was released."; exit 1; }
  status=$(printf '%s\n' "$events" | claim_status "$now" "$claim_lapse_seconds")
  who=""
  [ -z "$status" ] || IFS='|' read -r _ who _ url _ <<<"$status"
  if [ "$who" != "$session" ]; then
    if [ -n "$to" ]; then drop_second_claims "$name" "$n" "$session" "$events"; say "#$n is not claimed by $session: nothing to hand over.${who:+ $who has it.}"; return 1; fi
    say "#$n is not claimed by $session: nothing to release.${who:+ $who has it.}"
    # An earlier run may have released it, and not heard that it had, or been cut off before it took its user off.
    IFS='|' read -r _ here _ <<<"$(claim_status "$now" "$claim_lapse_seconds" "" yes <<<"$events")"
    if [ -z "$who" ] && [ "$here" = "$session" ] && [ "$dry" != 1 ]; then
      assigned=$(issue_now "$name" "$n" --jq '.state + "|" + ([.assignees[].login] | join(","))' 2>/dev/null) || assigned=""
      read_user "$name"
      [ -z "$user_login" ] || [[ ",${assigned#*|}," != *",$user_login,"* ]] || unassign_user "$name" "$n" "$session"
    fi
    return 0
  fi
  if [ -n "$to" ]; then
    issue_state=$(issue_now "$name" "$n" --jq '.state + "|" + ([.assignees[].login] | join(","))') || { say "could not read #$n, so nothing was handed over."; exit 1; }
    IFS='|' read -r issue_state assigned <<<"$issue_state"
    [ "$issue_state" = open ] || { say "#$n is $issue_state: nothing to hand over."; exit 1; }
    says=$(printf '%s' "$left" | tr '\r\n' '  ')
    [ "$dry" = 1 ] || settle "$name" "$n" "$session" "$events" "" "$to"
    again="gh ouro-pr claim https://github.com/$name/issues/$n --as $to"
    [ "$building" = 1 ] || again+=" --handing-out"
    take_over_issue "$name" "$n" "$to" "$session" "$says" "$assigned" "$url" handed "$([ "$building" = 1 ] || { printf 'B%s' "$not_begun"; say_takeable "$name" "$n"; })"
    settle_begun "$name" "$n" "$to"
    [ "$dry" != 1 ] || return 0
    [ "$building" = 1 ] || say "if $to hasn't claimed #$n itself yet, have it run this before anything else, so the claim says it has started: gh ouro-pr claim https://github.com/$name/issues/$n --as $to"
    say_assigned "$n" "$again"
    return 0
  fi
  say "Release makes #$n free. To hand it to a named session instead, use: gh ouro-pr release https://github.com/$name/issues/$n --to <name> \"<why>\"."
  if [ -z "$left" ] && git remote get-url origin >/dev/null 2>&1; then
    here=$(origin_repo 2>/dev/null) || here=""
    if [ "$(tr '[:upper:]' '[:lower:]' <<<"$here")" = "$(tr '[:upper:]' '[:lower:]' <<<"$name")" ]; then find_left_work "$here"; fi
  fi
  if [ -n "$left" ]; then says=$(printf '%s\n' "$left" | release_words); else says=".${left_note:+$'\n\n'$left_note}"; fi
  # A push that got no answer may land after the comment. That frees nobody else's claim, because only the holder's release counts and it keeps its date.
  keep_claim "$name" "$n" "$(printf 'Released by %s%s\n\n<!-- ouro-claim-release: %s -->' "$session" "$says" "$session")" "it was not released. Run the same command again"
  say "released #$n${posted:+ ($posted)}."
  # Only now: an issue with nobody assigned that still reads as claimed looks free to whoever searches, and turns every claim away.
  unassign_issue "$name" "$n" "$session"
  if [ -n "$left_unsaved" ]; then say "some of the work in this folder isn't on GitHub, so nobody else can get it. If it's for #$n, push it and comment on #$n with its branch."
  elif [ -z "$left$left_note" ]; then say "the release doesn't say whether you left any work, so the next session may wait to ask. Comment on #$n that nothing was started, or where the work is. Next time: gh ouro-pr release $n \"nothing was started\"."; fi
}

# Takes this session's gh user off issue $2, since an issue left assigned looks taken to everyone who searches for work
# nobody is on. Whatever happens here, the release goes on.
unassign_issue() {
  read_user "$1"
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

# Runs a discovery read ($@: which repository this is, its default branch, whether it is a fork or public) and keeps its
# answer for OURO_PR_DISCOVERY_SECONDS (290; 0 keeps nothing), for this folder and account. A run that failed is usually run
# again at once, and asking the same again then looks like polling: MS Desk's gh refuses a third identical read within ten
# minutes (.github#1399). Kept for a little under half that (the guard dates a read a moment after this does), a read is sent
# at most twice in any ten minutes. A failure is never kept.
remembered() {
  local ttl=${OURO_PR_DISCOVERY_SECONDS:-290} dir="${HOME:-/nowhere}/.cache/ouro-pr-discovery" key file at now out
  if ! [[ $ttl =~ ^[0-9]+$ ]] || [ "$ttl" = 0 ] || ! mkdir -p "$dir" 2>/dev/null ||
    ! key=$(printf '%s\n' "$PWD" "${GH_HOST:-}" "${GH_REPO:-}" "${GH_CONFIG_DIR:-}" "${GH_TOKEN:-}${GITHUB_TOKEN:-}" "$@" | git hash-object --stdin 2>/dev/null); then
    "$@"; return
  fi
  file=$dir/$key now=$(now_epoch)
  if { read -r at && [[ $at =~ ^[0-9]+$ ]] && [ "$at" -le "$now" ] && [ $((now - at)) -lt "$ttl" ] && out=$(cat) && [ -n "$out" ]; } 2>/dev/null <"$file"; then
    printf '%s\n' "$out"; return 0
  fi
  out=$("$@") || return
  [ -n "$out" ] || return 0
  find "$dir" -type f -mmin +60 -exec rm -f {} + 2>/dev/null || true
  { printf '%s\n%s\n' "$now" "$out" >"$file.$$" && mv -f "$file.$$" "$file"; } 2>/dev/null || rm -f "$file.$$"
  printf '%s\n' "$out"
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
title="" body_file="" base="" dry=0 merge_pr="" wait_pr="" stay_for="" take_out=0 wait_for="" done_waiting="" hold="" as="" probe=0 claim_cmd="" claim_issue="" claim_repo="" left="" to="" takes="" take_over="" take_over_from="" take_over_set=0 renew_claim=0 says_set=0 claim_says="" handing_out="" starts=0 building="" selected_repo="" command=""
start_command=() already="" worker_started="" claim_tried="" start_ran="" start_said="" start_silent="" stopped=""
extra=()
repo_args=()
# `gh ouro-pr <command> --help`: that command's own help.
command_help() {
  case "$1" in
    merge) cat <<'HELP'
gh ouro-pr merge <pr-or-url> [-R owner/repo] [--dry-run]
  Merges it when its checks pass, with a clean message. A number uses -R, GH_REPO, or this folder's repository.
  On a checkless merge, a check nobody requires can still arrive after the merge.
  GitHub has no auto-merge for a pull request in a stack, so this waits for its checks and then merges it, or adds it to the
  merge queue where there is one. Open pull requests below it must be merged first.
gh ouro-pr merge <pr-or-url> --done-waiting "<what came of it>" [--which <comment>]
  Ends the wait on it first: a wait that gh ouro-pr wrote in its own comment, and one a person wrote in a new comment. --which
  says which, when more than one holds it.
HELP
      ;;
    edit) cat <<'HELP'
gh ouro-pr edit <pr-or-url> [--title "..."] [--body-file <file, or - for piped text>] [-R owner/repo]
  Changes an open pull request's title or description, and leaves what you don't give as it is. First it runs the checks a
  new pull request's text gets: the repository's claims lint, when this folder is a clone of it with its packages installed,
  and the one for internal names. Text that fails is not published. gh pr edit checks nothing, so CI fails minutes later.
HELP
      ;;
    wait) cat <<'HELP'
gh ouro-pr wait <pr-or-url> "<what>, because <why>" [-R owner/repo] [--which <comment>] [--stay-for <pr> | --take-out]
  Turns auto-merge off, takes it out of a merge queue and comments that it waits. Back in the queue later, it starts from
  the end, so for an extra to a change that's right, open a second pull request instead (gh ouro-pr --help says how).
  Taking it out restarts every build behind it, and it says how many. When its own build failed, and your reason names a pull request
  queued behind it, it asks for one of these and does nothing until it has one:
  --stay-for <pr>  leaves it in the queue. Only for a change that is right as it is and may merge with any green build behind it, as in
                   "#12 to merge, because #12 fixes the test that failed here" --stay-for 12. Give more than one with commas. Where its own
                   build could still merge it first, or something else holds it, it comes out all the same, and it says why.
                   Writing a wait that already stays again, with --which, never takes it out for that.
  --take-out       takes it out: it is wrong, needs something merged first, or waits for anything else too.
  Otherwise it fails if the pull request may still merge or has merged already. gh ouro-pr merge refuses until somebody ends the wait with --done-waiting.
  If a pull request it names has a wait that names this one, it says so and still writes the wait.
  A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  Only for what can happen before it merges, such as a test of a build of the branch. What needs a release made after the merge
  goes on the issue, which stays open.
  <what> is one thing: #12, a link to an issue, a pull request or a run, "a release: <which one, and what must be in it>",
  "a person: <their role>", "a date: <why that date>" or "something outside GitHub: <what>".
  Put "Look again by: 2026-12-26T22:00Z" in the text to say when somebody should look; without one it's an hour from now.
  --which rewrites that wait instead of adding another. With a new time, add a line "Checked: <what you looked at, and why it still isn't there>".
HELP
      ;;
    claim) cat <<'HELP'
gh ouro-pr claim <issue> [-R owner/repo] [--as <name>] [--handing-out [-- <command>]] [--renew | --says "<notes>" | --take-over "<reason>" --from <holder>]
  Claims the issue for this session and assigns it. A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  The name comes from --as or OURO_SESSION. Another session's live claim refuses, unless --take-over says why
  or nobody has started on it for half an hour.
  --handing-out claims it before you've found a worker, and the claim says nobody has started. Other hand-outs leave it alone, but once
  that has been so for half an hour, whoever can start takes an issue with a plain claim, and the worker leaves it to them. The worker's own
  claim, under the name you claimed with or gave it with release --to, changes that to "building this now". So claim first when you're
  handed an issue, even though it's already in your name.
  With -- <command> it then runs that command, which starts the worker, and exits as it does. If the command fails and no worker has
  claimed the issue, it lets go at once, and the release gives the last line the command wrote to stderr. Only words from a
  fixed list, small numbers and error codes are kept. After a start that succeeded it waits until the worker has claimed, and lets go
  and exits 1 after 5 minutes without that. The command's stderr is shown once it ends, and what a worker writes there later is lost,
  so give a worker a log of its own. Use a new name for each start, and tell the worker to claim with it before anything else.
  For an issue and its pull request (as https://github.com/<owner>/<repo>/issues/<its number>), the command can be a second gh ouro-pr claim, and the
  worker claims both. If either is refused or the start fails, it lets go of each one that no worker has claimed.
  To hand your own claim to a named session: gh ouro-pr release <issue> --to <name> "<why>". It posts no comment unless git can't take it.
  Taking another session's claim always posts one: gh ouro-pr claim <issue> --as <name> --take-over "<why>" --from <holder>.
  With --from, take over only if that session still holds the claim; otherwise say who holds it and stop. Always give it: without
  it, a claim somebody made after you looked is taken from them, though they may have started.
  When two sessions claim together, the first has it: the second is told so, and has nothing to take back.
  When the issue says "Ready for review: <commit>", it says what to do with that commit, so nobody builds it again.
  Claiming again renews your own claim once it has lapsed: two hours after the claim or the last push to a referencing open
  pull request's same-repository branch or to a branch of the same repository, other than its default one, linked in a comment on the issue since you
  first claimed it. Only links from people who can write to the repository count. Linked branches are read only once the claim
  would otherwise have lapsed, or while nobody has started on it. Where they aren't read, the time this gives, and the last activity
  from status, can be too early. A push to either since the issue was handed out counts as a start, so nobody takes it for that reason.
  After checking your worker is still working, use claim <issue> --renew to renew your own claim in its last hour, or after it
  lapses. Earlier runs and immediate repeats post nothing, unless the claim says you have yet to start. Editing the claim comment does not renew it; no timer renews it.
HELP
      ;;
    release|unclaim) cat <<'HELP'
gh ouro-pr release <issue> ["<what is left>"] [-R owner/repo] [--as <name>] [--to <name> [--building]]
  Says this session has stopped working on it, and unassigns you so others can find it. unclaim is the same. Only the session that claimed it can release it.
  Release makes the issue free. To hand it to a named session instead, without a gap: gh ouro-pr release <issue> --to <name> "<why>".
  This transfers your claim; if it fails, do not release it. --as names the current holder, not the recipient.
  The claim then says <name> has yet to start, until it claims the issue itself. Add --building when it has started already and won't claim it, such as a cloud agent whose draft is open.
  A number uses -R, GH_REPO, or this folder's repository; use a link without -R.
  Say what you leave, so the next session can start without asking: "nothing was started", or the branch, commit or pull request.
  If it waits for something, put "Look again by: 2026-12-26T22:00Z" beside what it waits for, and somebody looks then.
  Without it, a run in a clone of the issue's repository says what that folder has: commits, pushed or not, and changed files.
HELP
      ;;
    watch) watch_them --help ;;
    status) cat <<'HELP'
gh ouro-pr status <issue-or-pr>: for an issue, prints claimed, lapsed, free, or closed, followed by its details.
  A free issue names the last effective release comment, if any. An unreadable issue or claim exits nonzero.
  A number uses GH_REPO or this folder's repository; an issue link or owner/repo#number works from any folder.
  For a pull request, says whether it is queued, set to merge, waiting, or unset, and gives queue details. If somebody has claimed it, says who on standard error.
  Exits nonzero when it can't read either one, and still says the other.
gh ouro-pr status <issue-or-pr> --claim: for programs, two lines: "ouro-claim-reader <version>", then the claim line an issue gets, for
  an issue or a pull request alike: "claimed|lapsed <session> since <time> comment <link> last-activity <time>", "free ...", or "closed ...".
  last-activity is the claim's last sign of life (the claim, a later push to the pull request or one that names it, or the time it waits
  until), in UTC like 2027-01-15T08:00:00Z. A merged pull request is closed. When it can't tell, it prints nothing and exits nonzero.
HELP
      ;;
    help) whole_help ;;
    *) return 1 ;;
  esac
}
usage() {
  echo "Usage: gh ouro-pr [--title T] [--body-file F] [--base B] [--as name] [--take-over \"<reason>\"] [--probe] [--dry-run] [gh pr create flags]"
  echo "       gh ouro-pr claim <issue> [--as name] [--handing-out [-- <command>]] [--renew | --says \"<notes>\" | --take-over \"<reason>\" --from holder] | release|unclaim <issue> [\"<what is left>\"] [--as name] [--to name]"
  echo "       gh ouro-pr watch <pr, run or url>... [--all] [--for <minutes>] [--checks] [--comments | --since <time>] [--skip <app or link>] [--hear <pr>]"
  echo "       gh ouro-pr status <issue-or-pr> [--claim]"
  echo "       gh ouro-pr edit <pr-or-url> [--title T] [--body-file F]"
  echo "       gh ouro-pr merge <pr-or-url> [[--which <comment>] --done-waiting \"<what came of it>\"] | wait <pr-or-url> \"<what>, because <why>\" [--which <comment>] [--stay-for <pr> | --take-out]"
  echo "       gh ouro-pr help [<command>]"
}
whole_help() {
  sed -n '2,/^set -euo/{/^set -euo/!p;}' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null || true
  usage
}
COMMANDS="merge edit wait claim release unclaim watch status help"
OWN_FLAGS="--title --body-file --base --dry-run --as --take-over --probe --help"
# The one of $2... that $1 is at most two slips from: a letter missing, added, changed or swapped with the next.
nearest() {
  local typed=$1; shift
  printf '%s\n' "$@" | TYPED=$typed awk '
    function min(a, b) { return a < b ? a : b }
    BEGIN { t = tolower(ENVIRON["TYPED"]); n = length(t); best = 3 }
    { m = length($0)
      for (i = 0; i <= n; i++) d[i, 0] = i
      for (j = 0; j <= m; j++) d[0, j] = j
      for (i = 1; i <= n; i++) for (j = 1; j <= m; j++) {
        a = substr(t, i, 1); b = substr($0, j, 1)
        d[i, j] = min(min(d[i-1, j], d[i, j-1]) + 1, d[i-1, j-1] + (a != b))
        if (i > 1 && j > 1 && a == substr($0, j-1, 1) && b == substr(t, i-1, 1)) d[i, j] = min(d[i, j], d[i-2, j-2] + 1)
      }
      if (d[n, m] < best && d[n, m] < n) { best = d[n, m]; name = $0 } }
    END { if (name != "") print name }'
}
no_drafts() {
  echo "ouro-pr: no drafts. Publish when the work is done and has passed every review and local check." >&2
  echo "To run the checks before that, push the branch and start them on it: gh workflow run <file>.yml --ref <branch> (each workflow with workflow_dispatch)." >&2
  exit 2
}
# Refuses $1, naming the one of $2... it is nearest to.
unknown() {
  local typed=$1 near; shift
  near=$(nearest "$typed" "$@")
  say "I don't know \"$typed\".${near:+ Did you mean $near?} Nothing was pushed. A value with spaces goes in quotes."
  usage >&2
  exit 2
}
# Reads the flags of gh pr create, once, for $1.
read_create_help() {
  [ -n "$create_help" ] || create_help=$(gh pr create --help 2>/dev/null) ||
    { say "could not read which flags gh pr create takes, so $1 is not checked and nothing was pushed."; exit 2; }
}
# How gh pr create takes the flag $1, by the help of the gh that will run it: "value" when the next word is its value, "alone"
# when it isn't, "draft" when it asks for one, and nothing when it has no such flag. The help reads "-l, --label name" for a
# value, and "--fill[=true|false]" or, in an older gh, "--fill   Use ..." for none.
create_help=""
create_flag() {
  local letters name=${1%%=*} line answer=alone
  if [[ $1 == --* ]]; then
    [[ $name =~ ^--[a-z][a-z-]*$ ]] || return 0
    line=$(grep -E -- "^ +(-[A-Za-z], )?$name( |\[|\$)" <<<"$create_help") || return 0
    if [[ $1 != *=* ]] && [[ $line =~ $name\ [^\ ] ]]; then echo value; else echo alone; fi
    return
  fi
  letters=${1#-}
  while [ -n "$letters" ]; do
    [[ ${letters:0:1} == [A-Za-z] ]] || return 0
    line=$(grep -E -- "^ +-${letters:0:1}, --" <<<"$create_help") || return 0
    if [ "${letters:0:1}" = d ]; then answer=draft; fi
    letters=${letters:1}
    if [[ $line =~ --[a-z-]+\ [^\ ] ]]; then
      if [ -z "$letters" ] && [ $answer = alone ]; then answer="value"; fi
      echo $answer
      return
    fi
    case $letters in =*) break ;; esac
  done
  echo $answer
}
# Refuses the flag $1 when what follows it, $2, is missing, starts like a long flag (even a misspelled one) or is a short flag, so
# its own value was left out. Anything else is the value, such as -wip or "- one".
needs_value() {
  if [ $# -ge 2 ] && ! [[ $2 =~ ^--([^-=[:space:]][^=[:space:]]*(=.*)?)?$ ]] && [ "$2" != -h ]; then
    [[ $2 == -?* ]] || return 0
    read_create_help "$2"
    [ -n "$(create_flag "$2")" ] || return 0
  fi
  say "$1 needs a value${2:+, and \"$2\" looks like another flag}. Nothing was pushed."
  exit 2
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

if [ "${1:-}" = watch ]; then shift; in_place="exec"; leave; watch_them "$@"; exit $?; fi
# Says who has a claim on pull request $1 (its link), apart from how it merges: a claim kept in git shows nowhere on its page. Fails when it can't tell.
say_pull_claim() {
  local name n events claim_state=unread who="" since url read
  [[ $1 =~ ^https://github\.com/([^/]+/[^/]+)/pull/([0-9]+) ]] || return 0
  name=${BASH_REMATCH[1]} n=${BASH_REMATCH[2]}
  # The pushes, which take more calls to read, matter only to a claim that looks lapsed.
  for read in claim_events issue_events; do
    events=$("$read" "$name" "$n") || { claim_state=unread; break; }
    IFS='|' read -r claim_state who since url _ <<<"$(printf '%s\n' "$events" | claim_status "$(now_epoch)" "$claim_lapse_seconds" "" yes)"
    case $claim_state in lapsed|unknown) ;; *) break ;; esac
  done
  # Nobody works on a closed one, whatever its last claim says.
  [ "$claim_state$who" = free ] || [ "$(issue_now "$name" "$n" --jq .state 2>/dev/null)" != closed ] || return 0
  case $claim_state in
    unread) say "could not read #$n's claims, so whether somebody has it is unknown."; return 1 ;;
    unknown) say "$who claimed #$n at $since and may still be on it ($url)."; return 1 ;;
    live) say "#$n is claimed by $who since $since ($url)." ;;
    lapsed) say "the claim on #$n by $who since $since lapsed ($url)." ;;
    free) [ -z "$who" ] || { say "nobody has #$n: $who released it at $since."; say_release "$name" "$url"; } ;;
  esac
}
# gh ouro-pr status on pull request $1, whose link is $2: who has it and how it merges, and fails when either is unknown.
pull_status() {
  local claims=0 merges=0
  say_pull_claim "$2" || claims=1
  merge_status "$1" || merges=$?
  [ "$merges" != 0 ] || merges=$claims
  return "$merges"
}
# A repository whose package.json has a claims:lint script (ouro-ui) runs that lint on a pull request's title and body in CI.
# This runs the one in folder $1 on title $2 and body file $3, so that no text its Claims check fails is published. It
# succeeds where there is no such lint.
claims_lint() {
  local lint
  [ -f "$1/package.json" ] && (cd "$1" && node -e 'process.exit(require("./package.json").scripts?.["claims:lint"] ? 0 : 1)') 2>/dev/null || return 0
  if [ -f "$1/pnpm-lock.yaml" ]; then lint=(pnpm -s claims:lint); else lint=(npm run -s claims:lint --); fi
  (cd "$1" && "${lint[@]}" --pr --title "$2" --body-file "$3")
}
# Fetches main's check for internal names and its list into $names. Fails when it can't be run here.
names_checker() {
  local f got=1
  names=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/ouro-pr-names.XXXXXX")" && pwd -P) # node runs the check only by its real path
  for f in check.mjs hashes.txt; do
    gh api -H "Accept: application/vnd.github.raw" "repos/ourostack/.github/contents/tools/internal-names/$f" >"$names/$f" 2>/dev/null || got=0
  done
  [ "$got" = 1 ] && grep -qE '^[0-9a-f]{64}' "$names/hashes.txt" && command -v node >/dev/null
}
# $1 from the top folder down. On Windows, mktemp answers with C:\... when TMPDIR is written that way, and that is whole already.
whole_path() { case $1 in /* | \\\\* | [A-Za-z]:[\\/]*) printf '%s\n' "$1" ;; *) printf '%s\n' "$PWD/$1" ;; esac; }
# Sets named to where title $1 or body file $2 holds an internal name, and to nothing when neither does. Needs names_checker first.
names_in_text() {
  local in_body
  named=""
  printf '%s\n' "$1" | node "$names/check.mjs" --text >/dev/null 2>&1 || named="the title"
  in_body=$(node "$names/check.mjs" --text <"$2" 2>&1) || named="${named:+$named and }the body (line ${in_body#* on line }"
  case $named in *"(line "*) named="${named%%. In a public*})" ;; esac
}
# gh ouro-pr edit: changes an open pull request's title or description once the new text passes the checks a new one's gets.
edit_text() {
  local target=$1 repo=() changes=() new_title="" new_body="" now top names="" named=""; shift
  while [ $# -gt 0 ]; do
    case $1 in
      --title | --body-file | -R | --repo) needs_value "$@" ;;
      *) say "edit takes a pull request, then --title, --body-file or -R, not \"$1\". Nothing was changed."; exit 2 ;;
    esac
    case $1 in
      --title) new_title=$2; changes+=(--title "$2") ;;
      --body-file)
        new_body=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX"); changes+=(--body-file "$new_body")
        cat -- "$2" >"$new_body" || { say "could not read $2. Nothing was changed."; exit 2; } ;;
      *) repo=(-R "$2") ;;
    esac
    shift 2
  done
  [ "${#changes[@]}" -gt 0 ] || { say "edit needs --title or --body-file."; exit 2; }
  [ -z "$new_body" ] || grep -q '[^[:space:]]' "$new_body" || { say "that description is empty. Nothing was changed."; exit 2; }
  now=$(gh pr view "$target" "${repo[@]+"${repo[@]}"}" --json url,title,body) || { say "could not read $target. Nothing was changed."; exit 1; }
  url=$(jq -r .url <<<"$now"); name=${url#https://github.com/}; name=${name%/pull/*}
  [ -n "$new_title" ] || new_title=$(jq -r .title <<<"$now")
  [ -n "$new_body" ] || { new_body=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX"); jq -r '.body // ""' <<<"$now" >"$new_body"; }

  # The lint is the repository's own, so it runs only in a clone of it.
  top=$(git rev-parse --show-toplevel 2>/dev/null) || top=""
  if [ -n "$top" ] && git -C "$top" remote -v | tr '[:upper:]' '[:lower:]' | grep -E "[:/]$(tr '[:upper:]' '[:lower:]' <<<"${name//./\\.}")(\.git)?[[:space:]]" >/dev/null; then
    claims_lint "$top" "$new_title" "$new_body" || { say "the claims lint fails this title or body, so nothing was changed. Fix the text and rerun."; exit 1; }
  else
    say "this folder isn't a clone of $name, so its claims lint, if it has one, didn't run on this text."
  fi
  if [[ "$name" == ourostack/* ]] && [ "$(gh api "repos/$name" --jq .private 2>/dev/null)" = false ]; then
    if names_checker; then
      names_in_text "$new_title" "$new_body"
      [ -z "$named" ] || { say "an internal app, repository or organization is named in $named. $name is public, so nothing was changed. Write \"an app\" instead, then rerun."; exit 1; }
    else
      say "couldn't check the text for internal names here, so read it once more yourself: $name is public."
    fi
  fi
  # Only what was given, so another session's change to the rest meanwhile stays.
  gh pr edit "$url" "${changes[@]}" >/dev/null || { say "GitHub didn't take the new text."; exit 1; }
  say_published
  say "if a check had already failed on the old text, rerun it: an edit alone may not start it again."
  echo "$url"
}
if [ "${1:-}" = edit ]; then
  [ $# -ge 2 ] && [ -n "$2" ] && [[ $2 != -* ]] || { say "edit needs a pull request number or URL before its options"; exit 2; }
  shift; edit_text "$@"; exit 0
fi
if [ "${1:-}" = same-files ]; then
  [ $# -eq 2 ] && [[ $2 =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$ ]] ||
    { say "same-files needs a pull request URL"; exit 2; }
  url=$2; name=${url#https://github.com/}; name=${name%/pull/*}
  same_files_retry=1
  say_same_files
  exit $?
fi
if [ "${1:-}" = status ]; then
  claim_only=""
  if [ $# -eq 3 ] && [ "$2" = --claim ]; then claim_only=1; set -- "$1" "$3"
  elif [ $# -eq 3 ] && [ "$3" = --claim ]; then claim_only=1; set -- "$1" "$2"; fi
  [ $# -eq 2 ] && [[ $2 != -* ]] || { echo "ouro-pr: status takes one issue or pull request number or URL, and --claim; -R/--repo is not supported, use a URL" >&2; exit 2; }
  target=$2
  if [[ ! $target =~ ^https://github\.com/[^/]+/[^/]+/issues/ ]] && pull_link=$(gh pr view "$target" --json url --jq .url 2>/dev/null); then
    [ -n "$claim_only" ] || { pull_status "$target" "$pull_link"; exit $?; }
    target=$pull_link
  fi
  status_repo="" status_number=${target#\#}
  if [[ $target =~ ^(https://github\.com/)?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(/issues/|/pull/|#)([0-9]+)([#?].*)?$ ]]; then
    status_repo=${BASH_REMATCH[2]}; status_number=${BASH_REMATCH[4]}
  fi
  if [[ ! $status_number =~ ^[0-9]+$ ]]; then
    [ -z "$claim_only" ] || { say "status --claim needs an issue or pull request: its number or its link."; exit 2; }
    merge_status "$target"; exit $?
  fi
  if [ -z "$status_repo" ]; then
    status_repo=$(gh repo view ${GH_REPO:+"$GH_REPO"} --json nameWithOwner --jq .nameWithOwner 2>/dev/null) ||
      { say "could not find the repository for #$status_number; use its link."; exit 1; }
  fi
  # A pull request's claim is read as an issue's, and a merged one is closed.
  if [ -n "$claim_only" ]; then
    status_type=$(issue_now "$status_repo" "$status_number" --jq .state 2>/dev/null) && [[ $status_type =~ ^(open|closed)$ ]] ||
      { say "could not read $status_repo#$status_number."; exit 1; }
    claim_line=$(issue_status "$status_repo" "$status_number" "$status_type") || exit 1
    printf 'ouro-claim-reader %s\n%s\n' "$claim_reader_version" "$claim_line"
    exit 0
  fi
  status_type=$(issue_now "$status_repo" "$status_number" --jq 'if .pull_request then "pull" else .state end' 2>/dev/null) ||
    { say "could not read $status_repo#$status_number."; exit 1; }
  case $status_type in
    open|closed) issue_status "$status_repo" "$status_number" "$status_type"; exit $? ;;
    pull) target=https://github.com/$status_repo/pull/$status_number; pull_status "$target" "$target"; exit $? ;;
    *) say "could not read $status_repo#$status_number."; exit 1 ;;
  esac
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
only_help=$# # how many words are left while nothing but --dry-run came before
while [ $# -gt 0 ]; do
  # gh takes these with a value too, and --dry-run=true has to be a dry run.
  case "$1" in --dry-run=*|--help=*|--probe=*|--draft=*|-h=*|-d=*)
    case ${1#*=} in
      1|t|T|true|True|TRUE) set -- "${1%%=*}" "${@:2}" ;;
      0|f|F|false|False|FALSE)
        case $1 in --dry-run=*) dry=0 ;; --probe=*) probe=0 ;; esac
        shift; continue ;;
      *) say "${1%%=*} is true or false, not \"${1#*=}\". Nothing was pushed."; exit 2 ;;
    esac ;;
  esac
  if [ -n "$command" ] && [[ $1 == -* ]]; then
    case "$command:$1" in
      *:-R|*:--repo|*:--repo=*|*:--dry-run|*:--help|*:-h|merge:--done-waiting|merge:--which|merge:--hold|wait:--which|wait:--hold|wait:--as|wait:--stay-for|wait:--take-out|claim:--as|claim:--renew|claim:--says|claim:--handing-out|claim:--take-over|claim:--from|claim:--|release:--as|release:--to|release:--building) ;;
      *) say "$command does not take $1"; exit 2 ;;
    esac
  fi
  case "$command:$1" in :--which|:--hold|:--done-waiting|:--to)
    say "$1 goes with a command, such as gh ouro-pr merge, wait or release. Nothing was pushed."; exit 2 ;;
  esac
  case "$1" in
    -R|--repo|--repo=*)
      [ -n "$command" ] || { say "-R/--repo is not supported when publishing; set GH_REPO instead"; exit 2; }
      [ -z "$selected_repo" ] || { say "-R/--repo can be given only once"; exit 2; }
      if [[ $1 == --repo=* ]]; then selected_repo=${1#*=}; shift
      else [ $# -ge 2 ] || { say "$1 needs owner/repo"; exit 2; }; selected_repo=$2; shift 2; fi
      [[ $selected_repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { say "-R/--repo needs owner/repo"; exit 2; } ;;
    --title|-t|--body-file|-F|--base|-B)
      needs_value "${@:1:2}"
      case "$1" in --title|-t) title="$2" ;; --body-file|-F) body_file="$2" ;; *) base="$2" ;; esac
      shift 2 ;;
    --dry-run) dry=1; only_help=$((only_help - 1)); shift ;;
    --as) [ $# -ge 2 ] && [[ $2 != -* ]] || { echo "ouro-pr: --as needs a session name" >&2; exit 2; }; as=$2; shift 2 ;;
    --says)
      [ "$command" = claim ] || { say "--says is only for claim"; exit 2; }
      [ $# -ge 2 ] || { say "--says needs the notes, in quotes."; exit 2; }
      claim_says=$2; says_set=1; shift 2 ;;
    --renew) [ "$command" = claim ] || { say "--renew is only for claim"; exit 2; }; renew_claim=1; shift ;;
    --handing-out) [ "$command" = claim ] || { say "--handing-out is only for claim"; exit 2; }; handing_out=1; shift ;;
    --building) [ "$command" = release ] || { say "--building goes with release --to"; exit 2; }; building=1; shift ;;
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
    --which|--hold) hold=${2:-}; hold=${hold##*-} # --hold is its old name, which older waits still print
      case $hold in ''|*[!0-9]*) echo "ouro-pr: --which needs the number or link of the waiting comment" >&2; exit 2 ;; esac
      shift 2 ;;
    --take-out) take_out=1; shift ;;
    --stay-for)
      [[ ${2:-} =~ ^(#?[0-9]{1,9}|https://github\.com/[^/]+/[^/]+/pull/[0-9]{1,9})(,(#?[0-9]{1,9}|https://github\.com/[^/]+/[^/]+/pull/[0-9]{1,9}))*$ ]] || { say "--stay-for needs the number of the pull request it waits for, such as 12, or 12,13"; exit 2; }
      stay_for=${2//,/ }
      shift 2 ;;
    --probe) probe=1; shift ;;
    --draft|-d) no_drafts ;;
    -h|--help) whole_help; exit 0 ;;
    --) # ends the flags
      if [ "$command" = claim ] && { [ $# -gt 1 ] || [ "$handing_out" = 1 ]; }; then
        [ $# -gt 1 ] || { say "-- needs the command that starts the worker. Nothing was claimed."; exit 2; }
        [ "$handing_out" = 1 ] || { say "a command after -- starts a worker, so it goes with --handing-out. Nothing was claimed."; exit 2; }
        shift; start_command=("$@"); starts=1; break
      fi
      [ $# -eq 1 ] || { say "nothing goes after --, and \"$2\" does. Nothing was pushed."; exit 2; }
      shift ;;
    -*)
      read_create_help "$1"
      takes=$(create_flag "$1")
      case $takes in
        value) needs_value "${@:1:2}"; extra+=("$1" "$2"); shift 2 ;;
        draft) no_drafts ;;
        alone) extra+=("$1"); shift ;;
        *)
          # shellcheck disable=SC2046,SC2086 # one flag a word
          unknown "$1" $OWN_FLAGS $(grep -oE -- '^ +(-[A-Za-z], )?--[a-z-]+' <<<"$create_help" | grep -oE -- '--[a-z-]+') ;;
      esac ;;
    *)
      if [ "$claim_cmd" = release ]; then
        [ -n "${1//[[:space:]]/}" ] && [ -z "$left" ] || { echo "ouro-pr: release takes one issue, then what is left in quotes: gh ouro-pr release $claim_issue \"nothing was started\"" >&2; exit 2; }
        left=$1
      elif [ "$command" = wait ] && [ -z "$wait_for" ]; then
        wait_for=$1
      elif [ -n "$command" ]; then
        say "$command does not take the extra argument: $1"; exit 2
      elif [ "$1" = help ] && [ $# -eq "$only_help" ]; then
        if [ $# -lt 2 ] || [[ $2 == -* ]]; then whole_help; exit 0; fi
        if [[ " $COMMANDS " == *" $2 "* ]]; then command_help "$2" || exit $?; exit 0; fi
        # shellcheck disable=SC2086 # one command a word
        unknown "$2" $COMMANDS
      elif [[ " $COMMANDS " == *" $1 "* ]]; then
        say "$1 goes first: gh ouro-pr $1 ... Nothing was pushed. A value with spaces goes in quotes."; exit 2
      else
        # shellcheck disable=SC2086 # one command a word
        unknown "$1" $COMMANDS
      fi
      shift ;;
  esac
done

[ "$command" != merge ] || { [ -n "$merge_pr" ] && [[ $merge_pr != -* ]]; } || { say "merge needs a pull request before its options"; exit 2; }
[ "$command" != wait ] || { [ -n "$wait_pr" ] && [[ $wait_pr != -* ]]; } || { say "wait needs a pull request before its options"; exit 2; }
[ -z "$stay_for" ] || [ "$take_out" = 0 ] || { say "--stay-for leaves it in the merge queue and --take-out takes it out, so give one of them."; exit 2; }
[ -z "$wait_pr" ] || [ -n "$wait_for" ] || { say "wait needs what it waits on and why"; exit 2; }
if [ -n "$selected_repo" ]; then
  if [ -n "$claim_repo" ] || [[ ${merge_pr:-$wait_pr} == https://* ]]; then
    say "-R/--repo cannot be combined with a repository-qualified target; use its link or number"; exit 2
  fi
  repo_args=(-R "$selected_repo")
fi
text_given=$title$body_file text_unused=""
[ -z "$hold" ] || [ -n "$done_waiting$wait_pr" ] || { say "--which needs what came of it too: --done-waiting \"<what came of it>\"."; exit 2; }

# Your session's name: --as, else OURO_SESSION. It goes into comments and markers, so it is kept plain.
session=${as:-${OURO_SESSION:-}}
if [ -n "$session" ] && ! [[ $session =~ ^[A-Za-z0-9._-]+$ ]]; then
  say "a session name uses letters, digits, dots, underscores and dashes: '$session' does not."; exit 2
fi
if [ "$take_over_set" = 1 ]; then
  [ -n "${take_over//[[:space:]]/}" ] || { say "--take-over needs a reason, such as --take-over \"the claimant stopped; this is its plan\"."; exit 2; }
  [ -n "$session" ] || { say "--take-over needs a session name: set OURO_SESSION or pass --as <name>."; exit 2; }
fi
if [ "$building" = 1 ] && [ -z "$to" ]; then say "--building goes with release --to <name>. Nothing was released."; exit 2; fi
if [ -n "$to" ]; then
  [ -n "$session" ] || { say "--to needs your session name: set OURO_SESSION or pass --as <name>."; exit 2; }
  [ "$to" != "$session" ] || { say "--to needs a different session name."; exit 2; }
  [ -n "${left//[[:space:]]/}" ] || { say "--to needs a reason in quotes."; exit 2; }
fi
[ -z "$take_over_from" ] || [ "$take_over_set" = 1 ] || { say "--from needs --take-over and a reason."; exit 2; }
[ "$says_set" != 1 ] || [ "$renew_claim$take_over_set" = 00 ] || { say "--says cannot be combined with --renew or --take-over."; exit 2; }
[ "$renew_claim" != 1 ] || [ "$take_over_set" != 1 ] || { say "--renew cannot be combined with --take-over."; exit 2; }
if [ "$starts" = 1 ]; then
  [ "$renew_claim$says_set" = 00 ] || { say "a command that starts a worker cannot be combined with --renew or --says. Nothing was claimed."; exit 2; }
  [ -z "$session" ] || names_worker "$claim_issue" "$session" "${claim_repo:-$selected_repo}" || {
    say "the command after -- doesn't tell the worker to claim $claim_issue as $session, in its words or in a file they name, so the worker couldn't make this claim its own. Nothing was claimed. Put this first in what the worker is told: Before anything else, run gh ouro-pr claim https://github.com/<owner>/<repo>/issues/$claim_issue --as $session. If that fails, stop and change nothing."
    exit 2
  }
fi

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
  ends=$(gh pr view "$1" --json url,baseRefOid,headRefOid --jq '"\(.url | sub("^https://github.com/"; "") | sub("/pull/.*"; ""))/compare/\(.baseRefOid)...\(.headRefOid)"' 2>/dev/null) ||
    ends=$(rest_pull "$1" '"\(.base.repo.full_name)/compare/\(.base.sha)...\(.head.sha)"') || return 1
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
  if [ "${2:-}" = just-opened ]; then
    msg_subject="$title (#${pr##*/})"
    msg_body=$(cat "$body_file")
  elif msg_subject=$(gh pr view "$pr" --json number,title --jq '"\(.title) (#\(.number))"' 2>/dev/null) ||
      msg_subject=$(rest_pull "$pr" '"\(.title) (#\(.number))"'); then
    msg_body=$(gh pr view "$pr" --json body --jq .body 2>/dev/null) || msg_body=$(rest_pull "$pr" '.body // ""') || { say "could not read the description of $pr."; return 1; }
  elif [ -n "$title" ]; then
    msg_subject="$title"
    msg_body=$(cat "$body_file")
  else
    say "could not read the title of $pr."
    return 1
  fi
  msg_body=$(without_ai_credit "$msg_body")
}
# gh pr merge <flags> <pr> with that message. Auto-merge on a pull request this run just opened asks GitHub nothing first: on a
# full Mac each call can take a minute, and five of them held a site change back for minutes after its checks had passed.
merge_with_message() {
  local pr=${*: -1} flags=("${@:1:$#-1}") auto=0 opened=""
  case " ${flags[*]} " in *" --auto "*) auto=1 opened=${just_opened:-} ;; esac
  if ! merge_message "$pr" "$opened" || { [[ " ${flags[*]} " == *" --squash "* ]] && ! add_cloud_line "$pr"; }; then
    # Auto-merge left on would merge with an older message.
    run gh pr merge --disable-auto "$pr" >/dev/null 2>&1 || true
    say "Not merged, and auto-merge is off. Try again: gh ouro-pr merge $pr"
    return 1
  fi
  local ask=(gh pr merge "${flags[@]}" --subject "$msg_subject" --body "$msg_body" "$pr")
  if [ "$auto" = 0 ]; then run "${ask[@]}"; return; fi
  # GitHub keeps the message auto-merge was first given, so turn it off before asking again.
  [ -n "$opened" ] || run gh pr merge --disable-auto "$pr" >/dev/null 2>&1 || true
  run "${ask[@]}" || { ! is_stacked "$pr" && run "${ask[@]}"; } || { say "auto-merge is off now. Run: gh ouro-pr merge $pr"; return 1; }
}
# gh pr merge with a message already prepared by merge_with_message's caller.
merge_with_prepared_message() {
  local pr=${*: -1} flags=("${@:1:$#-1}")
  run gh pr merge "${flags[@]}" --subject "$msg_subject" --body "$msg_body" "$pr"
}

# auto_merge_on <pull request> <has a queue> <method flag> <command...>: runs the command, which turns auto-merge on, with what it
# says in $err. landed is set if the pull request has merged, and stopped if it's closed or on hold now.
#
# Auto-merge takes GraphQL calls, and all our agents share one hourly allowance of them. Without any left it was simply left off, and
# each agent guessed when to run this again: ourostack/poopalz#569 passed its checks 13 minutes after it opened, then sat for an
# hour. So that one refusal is waited out, and any other ends it. REST has an allowance of its own, so where there's no queue
# rest_merge looks each time whether it may merge now.
landed="" stopped=""
say_on() { # what became of pull request $1, which $2 when its checks pass
  if [ -n "$landed" ]; then say "merged: $1"; return; fi
  say "auto-merge on: it $2 when its checks pass."
  say_watch "$1"
}
auto_merge_on() {
  local pr=$1 queue=$2 method=$3 held waits code try=0 tries=${OURO_PR_MERGE_TRIES:-65} wait=${OURO_PR_MERGE_SECONDS:-60}; shift 3
  landed="" stopped=""
  until err=$("$@" 2>&1); do
    # Once it waits, a read that fails is only asked again.
    grep -qiE "$CALLS_SPENT" <<<"$err" || { [ "$try" != 0 ] && grep -q "could not read the" <<<"$err"; } || return 1
    if [ "$try" = 0 ]; then
      ! is_stacked "$pr" || return 1 # it never has auto-merge, and merge_stacked asks REST
      [ -n "${merge_pr:-}" ] || say_unread # before the wait, so there is time to act on it
      say "our account has used up this hour's GraphQL calls, which auto-merge takes. Leave this running: it tries again every $wait seconds, and does the rest itself. If it gets cut off, run: gh ouro-pr merge $pr"
    fi
    if [ "$queue" != true ]; then
      code=0; rest_merge "$pr" "$method" || code=$?
      case $code in
        0) landed=1; return 0 ;;
        2) stopped=1 err="it was closed"; return 1 ;;
      esac
    fi
    while :; do
      try=$((try + 1))
      [ "$try" -lt "$tries" ] || return 1
      sleep "$wait"
      # Somebody may have put it on hold meanwhile, so nothing is asked until that can be read.
      held=$(holds "$pr" 2>/dev/null) || { err="its comments couldn't be read, so a wait on it can't be seen"; continue; }
      waits=$(holding "$held")
      [ -n "$waits" ] || break
      # Auto-merge that was on from before would go past it.
      gh pr merge --disable-auto "$pr" >/dev/null 2>&1 || say "couldn't turn auto-merge off, so look whether it is: gh pr view $pr --json autoMergeRequest"
      say_holds "$pr" "$waits"
      stopped=1 err="somebody made it wait meanwhile"
      return 1
    done
  done
  # Once its checks have passed, turning auto-merge on merges it there and then. A new one's haven't yet.
  { [ "$try" = 0 ] && [ -z "${merge_pr:-}" ]; } || [ "$(rest_pull "$pr" .merged)" != true ] || landed=1
}
# Merges pull request $1 with method flag $2 over REST. Fails when it can't or may not yet, with 2 when it's closed. GitHub calls it
# clean, or unstable when only checks nobody requires are left, once auto-merge would merge it: until then it's blocked, for an
# admin too, whose own merge could otherwise go past the required checks.
rest_merge() {
  local pr=$1 path=${1#https://github.com/} ask answer state head onto repo branch held
  path="repos/${path%/pull/*}/pulls/${pr##*/}"
  ask='if .merged then "merged" elif .state != "open" then "closed" elif .stack != null then "stacked" else "\(.mergeable_state) \(.head.sha) \(.base.ref) \(.head.repo.full_name) \(.head.ref)" end'
  answer=$(rest_pull "$pr" "$ask") || return 1
  read -r state head onto repo branch <<<"$answer"
  case $state in
    merged) return 0 ;;
    closed) return 2 ;;
    clean | unstable) ;;
    *) return 1 ;;
  esac
  [ "$onto" = "${pr_base:-$base}" ] || return 1 # another branch may require nothing
  merge_message "$pr" "${just_opened:-}" 2>/dev/null && [[ $msg_subject == *" (#${pr##*/})" ]] || return 1
  [ "$2" != --squash ] || add_cloud_line "$pr" 2>/dev/null || return 1
  # Read last: a hold, a newer commit (GitHub can be behind a push) and whether all that still stands.
  held=$(holds "$pr" 2>/dev/null) && [ -z "$(holding "$held")" ] || return 1
  [ "$(gh api "repos/$repo/git/ref/heads/$branch" --jq .object.sha 2>/dev/null)" = "$head" ] || return 1
  [ "$(rest_pull "$pr" "$ask")" = "$answer" ] || return 1
  gh api --method PUT "$path/merge" -f "sha=$head" -f "merge_method=${2#--}" -f "commit_title=$msg_subject" -f "commit_message=$msg_body" >/dev/null 2>&1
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

# Whether pull request $1 (its URL) is in a stack, which GitHub merges only through its asynchronous merge. Asked after a refused
# merge, so an ordinary one costs no extra call.
is_stacked() {
  local repo=${1#https://github.com/}
  [ "$(gh api "repos/${repo%/pull/*}/pulls/${1##*/}" --jq '.stack.number // empty | "stack"' 2>/dev/null)" = stack ]
}
# The head of pull request <number> in <owner/repo>, when nothing open is below it in its stack: GitHub merges those with it.
# It fails with 3 when something is, and with 1 when it can't tell.
stack_snapshot() {
  local repo=$1 number=$2 pr stack n lower head
  pr=$(gh api "repos/$repo/pulls/$number") || return 1
  n=$(jq -er '.stack.number | select(type == "number" and . > 0)' <<<"$pr") || return 1
  head=$(jq -er '.head.sha | select(type == "string" and length > 0)' <<<"$pr") || return 1
  stack=$(gh api "repos/$repo/stacks/$n") || return 1
  lower=$(jq -er --argjson number "$number" '
    .pull_requests as $p |
    if ($p | type) != "array" or ([$p[] | select(.number == $number)] | length) != 1
      or any($p[]; (.number | type) != "number" or (.state != "open" and .state != "closed"))
    then error("incomplete stack") else
      [$p[] | select(.number == $number)] as $target |
      ($p | index($target[0])) as $i |
      [$p[:$i][] | select(.state == "open") | "#\(.number)"] | join(" ")
    end' <<<"$stack") || return 1
  if [ -n "$lower" ]; then
    say "not merged: GitHub would also merge these open pull requests below it: $lower. Merge them first."
    return 3
  fi
  printf '%s\n' "$head"
}

# merge_stacked <pr url> <has a queue> <method flag> [<head already known to run no checks>]: wait for its checks, then merge it
# or add it to the queue.
merge_stacked() {
  local pr=$1 queue=$2 method=$3 repo=${1#https://github.com/} number head current result status uuid message ask code=0
  repo=${repo%/pull/*}; number=${pr##*/}
  head=$(stack_snapshot "$repo" "$number") || { [ $? = 3 ] || say "not merged: couldn't read its stack."; return 1; }
  if [ -n "${4:-}" ]; then
    [ "$head" = "$4" ] || { say "not merged: it was pushed to while waiting. Run: gh ouro-pr merge $pr"; return 1; }
  elif [ "$queue" = true ]; then say "GitHub has no auto-merge for a stack: waiting for its checks, then adding it to the merge queue."
  else say "GitHub has no auto-merge for a stack: waiting for its checks, then merging."; fi
  if [ -z "${4:-}" ]; then
    watch_them --merge-checks "$pr" >&2 || code=$?
    # With no checks of its own (3), it can still join the queue, which runs the ones it requires.
    if [ "$code" != 0 ] && { [ "$code" != 3 ] || [ "$queue" != true ]; }; then
      say "not merged: the lines above say what it needs. After that, run: gh ouro-pr merge $pr"; return 1
    fi
  fi
  unheld "$pr" || return 1
  ask=(-f "sha=$head")
  if [ "$queue" = true ]; then ask+=(-f merge_action=merge_queue)
  else
    if ! merge_message "$pr" || { [ "$method" = --squash ] && ! add_cloud_line "$pr"; }; then say "not merged."; return 1; fi
    ask+=(-f merge_action=direct_merge -f "merge_method=${method#--}" -f "commit_title=$msg_subject" -f "commit_message=$msg_body")
  fi
  # Read last. A lower pull request reopened between this and the merge would go with it, under the same branch rules.
  current=$(stack_snapshot "$repo" "$number") || { [ $? = 3 ] || say "not merged: couldn't read its stack."; return 1; }
  [ "$head" = "$current" ] || { say "not merged: it was pushed to while waiting. Run: gh ouro-pr merge $pr"; return 1; }
  if ! result=$(gh api --method PUT "repos/$repo/pulls/$number/merge-async" "${ask[@]}"); then
    message=$(jq -r '.details.message // .message // empty' <<<"$result" 2>/dev/null) || message=""
    say "GitHub refused the merge or didn't answer${message:+: $message}. Look at $pr before trying again."
    return 1
  fi
  for _ in {1..30}; do
    status=$(jq -r '.status // empty' <<<"$result")
    message=$(jq -r '.details.message // empty' <<<"$result")
    case "$status" in
      merged) say "merged: $message"; return 0 ;;
      enqueued) say "queued, not yet merged: $message"; say_watch "$pr"; return 0 ;;
      failed) say "not merged: $message"; return 1 ;;
      pending)
        uuid=$(jq -r '.details.uuid // empty' <<<"$result")
        [[ $uuid =~ ^[A-Za-z0-9-]+$ ]] || break
        sleep 2
        result=$(gh api "repos/$repo/pulls/$number/merge-async/$uuid") || break ;;
      *) break ;;
    esac
  done
  say "GitHub hasn't said whether it merged. Look at $pr${uuid:+ and merge request $uuid} before trying again."
  return 1
}
# The holds still standing in $1, but for $hold, the one this run ended.
holding() { standing "$1" | grep -v "^${hold:-none} " || true; }
# Whether nothing holds pull request $1 now: one may have been put on while its checks ran.
unheld() {
  local held waits
  held=$(holds "$1") || { say "not merged."; return 1; }
  waits=$(holding "$held")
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
# workflow_ruby: prints the Ruby to read workflows with, wherever it is on the path. The one macOS ships refuses some that
# GitHub runs, such as "{ image: node:20 }" (#1191), so it's the last choice: then this prints it and returns 2.
# One that can't read any is passed over.
workflow_ruby() {
  local ruby old="" found="" places=${OURO_PR_RUBY_PLACES:-/opt/homebrew/opt:/usr/local/opt}
  while IFS= read -r ruby; do
    [ -x "$ruby" ] || continue
    found=${found:-$ruby}
    if "$ruby" -rjson -rpsych -e 'Psych.safe_load("%YAML 1.2\n---\na: { b: c:1, d: https://e.f/g }\nh: [i:j, k?l]\n", aliases: false)' >/dev/null 2>&1; then
      printf '%s\n' "$ruby"; return 0
    fi
    [ -n "$old" ] || ! "$ruby" -rjson -rpsych -e 'Psych.safe_load("a: [b]\n", aliases: false)' >/dev/null 2>&1 || old=$ruby
  done < <(type -ap ruby; IFS=:; for ruby in $places; do printf '%s\n' "$ruby/ruby/bin/ruby" "$ruby"/ruby@*/bin/ruby; done)
  if [ -z "$old" ]; then
    say "${found:+$found does not work, and }no Ruby that can read workflow files was found here, so what they run is unknown. Install one (on a Mac: brew install ruby)."
    return 1
  fi
  printf '%s\n' "$old"; return 2
}
# Succeeds only when every workflow at the base is provably excluded, and every push workflow at the head: a push runs the
# branch's own copy, which can be older than the base's.
no_workflows_for_pr() (
  local pr=$1 watched_base=$2 base_ref=$3 ref repo number info base head head_ref count commits files listing head_listing path encoded dir n=0 ruby old=""
  repo=${pr#https://github.com/}; number=${repo##*/}; repo=${repo%/pull/*}
  ruby=$(workflow_ruby) || { [ $? = 2 ] || return 1; old=1; }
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
  if [ "$n" -gt 0 ]; then OURO_PR_OLD_RUBY=$old "$ruby" -rjson -rpsych -e '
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
      doc = Psych.safe_load(File.read(name, mode: "r:bom|utf-8"), aliases: true) # macOS ships Ruby 2.6, without safe_load_file
      raise "invalid workflow" unless doc.is_a?(Hash)
      events = doc.fetch("on") { doc.fetch(true) }
      events = {events => nil} if events.is_a?(String)
      events = events.to_h { |e| [e, nil] } if events.is_a?(Array) && events.all? { |e| e.is_a?(String) }
      raise "invalid events" unless events.is_a?(Hash)
      events.each do |trigger, options|
        event = trigger.to_s
        # workflow_run only follows a run of another workflow, and every workflow is read here.
        next if %w[pull_request pull_request_target schedule workflow_dispatch workflow_run].include?(trigger)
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
        why = e.message
        if e.is_a?(Psych::SyntaxError) && !ENV["OURO_PR_OLD_RUBY"].to_s.empty?
          why = "the only Ruby found here (#{RUBY_VERSION}) is too old to read every valid workflow, so this file may be fine. Install a newer one (on a Mac: brew install ruby) and run this again. It said: #{why}"
        end
        warn "ouro-pr: workflow #{workflows[i]["path"]}#{" on the pull request branch" if workflows[i]["push_only"]}, trigger #{event}: #{why}"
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
    0)
      unheld "$pr" || return 1
      merge_with_message "$@" "$pr" || { code=$?; is_stacked "$pr" || return "$code"; merge_stacked "$pr" false "$1"; } ;;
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
                  merge_with_prepared_message "$@" --match-head-commit "$head" "$pr" ||
                    { code=$?; is_stacked "$pr" || return "$code"; merge_stacked "$pr" false "$1" "$head"; }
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
  # A whole address needs no asking when GitHub refuses to say.
  pr_url=$(gh pr view "$merge_pr" ${repo_args[@]+"${repo_args[@]}"} --json url --jq .url) || pr_url=$(rest_pull "$merge_pr" .html_url) || exit 1
  pr_repo=${pr_url#https://github.com/}; pr_repo=${pr_repo%/pull/*}
  GH_REPO=$pr_repo; export GH_REPO
  held=$(holds "$pr_url") || { say "not merged."; exit 1; }
  waits=$(standing "$held")
  if [ -n "$waits" ] && [ -n "$done_waiting" ]; then
    # A pull request that has only ever had one hold needs no --which. After a second one, whoever ends one says which, so
    # none is ended unseen and running the same command twice can't end two.
    if [ -z "$hold" ] && [ "$(grep -cE '^(on|off) ' <<<"$held")" -eq 1 ]; then hold=${waits%% *}; fi
    if ! grep "^$hold " <<<"$waits" >/dev/null; then
      say "not merged, and no wait ended. Say which one did, with --which${hold:+ (none standing is $hold)}."
      say_holds "$pr_url" "$waits"
      exit 1
    fi
    end_wait "$pr_url" "$hold" "$done_waiting" "$held" || exit 1
    held=$(sed "s/^on $hold /off $hold /" <<<"$held")
    waits=$(standing "$held")
  fi
  if [ -n "$waits" ]; then
    say "not merged."
    say_holds "$pr_url" "$waits"
    exit 1
  fi
  warn_queue_replay "$pr_url"
  pr_base=$(gh pr view "$pr_url" --json baseRefName --jq .baseRefName) || pr_base=$(rest_pull "$pr_url" .base.ref) || exit 1
  info=$(how_it_merges "$pr_repo" "$pr_base") || { nothing_merges_it "$pr_url"; exit 1; }
  read -r _ queue method required <<<"$info"
  if [ "$dry" = 1 ]; then
    merge_with_message --auto "$method" "$pr_url"
  elif [ "$queue" != true ] && [ "$required" = 0 ]; then
    say "no check is required on $pr_base, so GitHub would merge at once: waiting for this PR's own checks, then merging."
    merge_after_checks "$pr_url" "$method" || exit 1
  elif auto_merge_on "$pr_url" "$queue" "$method" merge_with_message --auto "$method" "$pr_url"; then
    say_on "$pr_url" "merges itself"
  elif [ -z "$stopped" ] && is_stacked "$pr_url"; then
    merge_stacked "$pr_url" "$queue" "$method" || exit 1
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
    if [ "$says_set" = 1 ]; then say_on_claim "$name" "$claim_issue" "$session" "$claim_says"
    elif [ "$starts$dry" = 10 ]; then start_worker "$name" "$claim_issue" "$session"
    else do_claim "$name" "$claim_issue" "$session"; fi
    [ "$starts" != 1 ] || { say "dry run: would start its worker with ${start_command[0]}"; exit 0; }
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
# Each of these asks REST when GraphQL won't answer, which has its own hourly allowance. A retry reuses their answers.
repo=$(remembered gh repo view "$(git remote get-url origin)" --json nameWithOwner,defaultBranchRef,isFork --jq '[.nameWithOwner, .defaultBranchRef.name, .isFork] | join(" ")') ||
  repo=$(remembered gh api "repos/$(remembered origin_repo)" --jq '"\(.full_name) \(.default_branch) \(.fork)"')
read -r origin_name default_base fork <<<"$repo"
name=$origin_name
pr_head=$branch
if [ "$fork" = true ] || [ -n "${GH_REPO:-}" ]; then
  # Unlike gh pr, an unqualified gh repo view can ignore GH_REPO.
  repo=$(remembered gh repo view ${GH_REPO:+"$GH_REPO"} --json nameWithOwner,defaultBranchRef --jq '.nameWithOwner + " " + .defaultBranchRef.name') ||
    { say "couldn't read which repository this goes to, so nothing was pushed or opened. Try again."; exit 1; }
  read -r name default_base <<<"$repo"
  # A bare branch selects the upstream's own PR if it has a branch by that name.
  if [ "$name" != "$origin_name" ]; then pr_head="${origin_name%%/*}:$branch"; fi
fi
# GitHub opens no second pull request for a branch, but one that opened in a run cut off since would have a second one made
# for it here, so only gh's own "no pull requests found" means there is none (.github#1399). Any other failure stops this.
unknown_pr() {
  say "couldn't read whether $branch has a pull request already, so this run pushed and opened nothing. An earlier run may have opened one: look at https://github.com/$name/pulls?q=head:$branch before you run this again."
  exit 1
}
if ! pr=$(gh pr view "$pr_head" --json url,state,baseRefName --jq 'select(.state == "OPEN") | [.url, .baseRefName] | join(" ")' 2>&1); then
  if grep -q '^no pull requests found for branch ' <<<"$pr"; then pr=""
  else
    # Asked again over REST, whatever the refusal: GraphQL's allowance spent, MS Desk's gh refusing a third identical read, or a
    # branch named with only digits, which gh pr view takes for a pull request's number.
    lookup_said=$pr
    # The filter names only an owner, who can have a branch by this name in another repository too.
    pr=$(gh api -X GET "repos/$name/pulls" -f state=open -f "head=${origin_name%%/*}:$branch" --jq '.[] | "\(.head.repo.full_name // "") \(.html_url) \(.base.ref)"') ||
      { printf '%s\n' "$lookup_said" >&2; unknown_pr; }
    pr=$(awk -v from="$origin_name" 'tolower($1) == tolower(from) {print $2, $3; exit}' <<<"$pr")
  fi
fi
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
# Without --refmap= Git also moves the origin/<base> that every worktree shares, and stops if another session moved it first.
git fetch --quiet --no-tags --refmap= "$base_remote" "refs/heads/$base"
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
elif [ "$body_file" = - ] || [ -e "$body_file" ]; then
  # A body from a pipe can be read once, and the checks below read it first. A file is copied too: opening the pull request can
  # wait (open_pr), and what another session writes at that path meanwhile was never checked.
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

# Who else has the issues this PR is for, or, with --take-over, taking them over. It reads the body as the author wrote it,
# so it runs before the one-writer check below rewrites closing keywords. A probe builds nothing and skips it. So does
# a push to a pull request already open: this session may not be the one that opened it, so it can't say who did.
if [ -z "$url" ] && [ "$probe" != 1 ]; then
  check_claims "$name" "$session" "$body_file"
fi

# One writer per issue: a second session opening a PR that closes an issue another open PR already closes makes a
# duplicate that is later closed by hand. Nothing is blocked: this PR still opens, but says "Relates to #n" instead of
# a closing keyword, and the other PR's link is printed so the two sessions can coordinate.
if [ -z "$url" ]; then
  closing=$({ cat "$body_file"; echo; git log --format=%B "$range"; } | closes_here "$name" || true)
  if [ -n "$closing" ]; then
    open_prs=$(gh pr list --repo "$name" --state open --limit 500 --json url,headRefName,body 2>/dev/null) || open_prs=""
    for n in $(cut -f1 <<<"$closing" | sort -un); do
      if [ -n "$open_prs" ]; then
        other=$(jq -r --arg re "$closing_word" --arg name "$name" --arg b "$branch" --arg n "$n" "$closes_def"'
          first(.[] | select(.headRefName != $b) | select((.body // "") | contains($n) and (try any(closes; .n == $n) catch false)) | .url)' <<<"$open_prs" || true)
        [ -n "$other" ] || continue
        say "$other is already open and closes #$n. This PR opens with \"Relates to #$n\" so the issue closes once, by that one. Coordinate with its writer or close one of the two."
      elif grep "^$n|" <<<"$claimed_by_others" >/dev/null; then
        say "couldn't read the open pull requests. #$n is claimed, so this PR opens with \"Relates to #$n\" and leaves closing it to whoever has it. If yours is the fix, change that back."
      else
        say "couldn't read the open pull requests, so check yourself that no other one closes #$n."
        continue
      fi
      relaxed=$(mktemp "${TMPDIR:-/tmp}/ouro-pr-body.XXXXXX")
      relate_to "$(awk -F'\t' -v n="$n" '$1 == n { print $2 }' <<<"$closing")" <"$body_file" >"$relaxed"
      body_file=$relaxed
    done
  fi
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

# A new pull request's title and body pass the claims lint before anything is pushed, where the repository has one.
top=$(git rev-parse --show-toplevel)
body_file=$(whole_path "$body_file")
if [ -z "$url" ] && ! claims_lint "$top" "$title" "$body_file"; then
  say "the claims lint fails this title or body; nothing was pushed or opened. Fix the text (--title, --body-file) and rerun."
  exit 1
fi

# A public ourostack repository names no internal app, repository or organization, and its CI says so only once the
# text is public. So read the title, body and commit messages here first, with main's copy of the same check and list
# (.github#528). An open pull request's title and body are already public, so only its commits are read.
if [[ "$name" == ourostack/* ]] && [ "$(remembered gh api "repos/$name" --jq .private 2>/dev/null)" = false ]; then
  if names_checker; then
    named=""
    if [ -z "$url" ]; then
      # Nobody has read a body that isn't there, and that is no internal name: the agent would stop for a privacy rule it never broke.
      [ -r "$body_file" ] || { say "could not read the text at $body_file, so it wasn't checked for internal names, and nothing was pushed or opened. No name was found. Pipe the text in instead (--body-file - <<'EOF'), and if it says this again, set TMPDIR to a folder this shell can read."; exit 1; }
      names_in_text "$title" "$body_file"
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

if [ "$probe" != 1 ]; then warn_queue_replay; fi
start_queue_clashes

# Push without force. A rejected push means the remote moved: rebase or merge, then rerun.
if [ "$(git rev-parse HEAD)" != "$(git rev-parse --verify --quiet "refs/remotes/origin/$branch" || true)" ]; then
  run git push --quiet -u origin "HEAD:refs/heads/$branch"
fi

probe_labels=()
if [ "$probe" = 1 ]; then probe_labels=(--label probe); fi
held="" new_pr=0 info="" just_opened=""
if [ -z "$url" ]; then
  new_pr=1
  if [ "$probe" = 1 ]; then ensure_probe_label; fi
  if [ "$dry" = 1 ]; then
    run gh pr create --base "$base" --head "$pr_head" --title "$title" --body-file "$body_file" "${extra[@]+"${extra[@]}"}" "${probe_labels[@]+"${probe_labels[@]}"}"
    say "body would be:"; cat "$body_file" >&2
    url="(new PR)"
  else
    same_work=$(printf '%s\n' "${closing:-}" | awk -F'\t' '$1 ~ /^[0-9]+$/ { print "#" $1 "([^0-9]|$)" }' | sort -u | paste -sd '|' -)
    same_work="$same_work${ids:+${same_work:+|}$ids}"
    # Read before it opens, so that turning on auto-merge is the next thing that happens. A refused read is asked again below,
    # and so is one that got old while GitHub refused to open it.
    [ "$probe" = 1 ] || info=$(how_it_merges "$name" "$base" 2>/dev/null) || info=""
    read_at=$SECONDS
    url=$(open_pr --base "$base" --head "$pr_head" --title "$title" --body-file "$body_file" "${extra[@]+"${extra[@]}"}" "${probe_labels[@]+"${probe_labels[@]}"}")
    [ $((SECONDS - read_at)) -lt "${OURO_PR_RULES_SECONDS:-300}" ] || info=""
    # A flag passed on as it was, such as --title=X, can give it another title or description than the ones here.
    case " ${extra[*]+"${extra[*]}"}" in *" --title"* | *" --body"* | *" --fill"* | *" -"[tbFf]*) ;; *) just_opened=just-opened ;; esac
  fi
else
  say "PR already open: $url"
  text_unused=$text_given
  held=$(holds "$url") || { say "pushed, with auto-merge as it was."; exit 1; }
  if [ "$probe" = 1 ]; then run gh pr edit "$url" --add-label probe || say "could not add the probe label."; fi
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
  tell_claimants "$name" "$session" "$url"
  say_published
  echo "$url"
  exit 0
fi

# A wait on an open pull request stands through a push, so auto-merge stays off.
waits=$(standing "$held")
if [ -n "$waits" ]; then
  say "pushed, with auto-merge left off."
  say_holds "$url" "$waits"
  say_unread; echo "$url"
  exit 0
fi

# How this repository merges: a merge queue decides its own method; otherwise prefer squash.
[ -n "$info" ] || info=$(how_it_merges "$name" "$base") || { nothing_merges_it "$url"; say_unread; echo "$url"; exit 1; }
read -r auto queue method required <<<"$info"

if [ "$auto" != true ]; then
  say "GitHub offers no auto-merge in $name (private repository on a free plan)."
  say "Merge it the moment it is green: gh ouro-pr merge $url"
  say_unread; echo "$url"
  exit 0
fi
if [ "$queue" = true ]; then
  if auto_merge_on "$url" true "" run gh pr merge --auto "$url"; then
    [ -z "$err" ] || printf '%s\n' "$err" >&2
    say_on "$url" "joins the merge queue"
  elif printf '%s\n' "$err" >&2; [ -n "$stopped" ] || ! is_stacked "$url" || ! { tell_claimants "$name" "$session" "$url"; merge_stacked "$url" true "$method"; }; then say_unread; echo "$url"; exit 1; fi
else
  # Without required checks, auto-merge would merge at once (or GitHub refuses it with "clean" or
  # "unstable status"). Then wait for whatever checks the PR does run, and merge only if they pass.
  if [ "$dry" = 1 ]; then
    if [ "$required" -gt 0 ]; then merge_with_message --auto "$method" "$url"; else say "no required checks: would wait for the PR's own checks, then merge"; fi
  elif [ "$required" -gt 0 ] && auto_merge_on "$url" false "$method" merge_with_message --auto "$method" "$url"; then
    say_on "$url" "merges itself"
  elif [ "$required" -gt 0 ] && [ -z "$stopped" ] && is_stacked "$url"; then
    tell_claimants "$name" "$session" "$url" # before it waits for the checks
    merge_stacked "$url" false "$method" || { say_unread; echo "$url"; exit 1; }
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
  # Help needs no jq, and watch can do without it. main gives a command's help when its second word asks.
  case "${1:-}|${2:-}" in "|"*|help"|"*|-h"|"*|--help"|"*|*"|-h"|*"|--help") ;; watch"|"*) jq_ready 2>/dev/null || true ;; *) jq_ready || exit 1 ;; esac
  trap leave EXIT
  stop_on_interrupt
  claims_tmp=$(claims_dir) && git_silent=$claims_tmp/silent || claims_tmp=""
  main "$@"
fi

#!/usr/bin/env bash
# gh ouro-pr watch: waits for pull requests and runs. help(), below, says how to use it.
#
# GitHub tells it when a pull request changes (listen), so it hardly has to look at one. It looks at runs, and at pull requests
# it can't listen to, every 30 seconds. Those waits share a short-lived list of open pull requests per repository and sign-in,
# and still look at each pull request periodically: the list cannot say whether it conflicts or left the merge queue.
# Each look sends the last answer's ETag, and GitHub doesn't count an answer of
# "unchanged" (#729). For a run nearly all are. For a pull request whose checks are running, about half its checks' answers
# and a fifth of its own are charged. All this only notices that something moved. What it means for a pull request is GitHub's
# own answer, from one GraphQL question (judge), because only GraphQL knows which checks are required and what's in a queue.
#
# A look has to be cheap for the machine too, since a hundred of these may wait on one Mac (#845). So a look that finds nothing
# new starts one program, curl, and the shell does the rest itself: a gh for each look also read the keychain each time.
set -uo pipefail
export NO_COLOR=1 CLICOLOR_FORCE=0 GH_FORCE_TTY=
help() {
  cat <<'HELP'
gh ouro-pr watch <pull request or run>... [--any] [--for <minutes>] [--checks]
  Waits until each has merged or passed, or one needs you, and says which. Name each by its number or link.
    gh ouro-pr watch 12 34
    gh ouro-pr watch https://github.com/<owner>/<repo>/pull/12 https://github.com/<owner>/<repo>/actions/runs/345
  Use it in place of a loop around gh pr view, gh pr checks or gh run view. Such a loop pays for every look, out of one
  allowance that all our agents share. This one's looks are free while nothing changes.
  It prints nothing while it waits, so run it in the background, or give it a --for shorter than your command's time limit.
  --any exits 0 when one has merged or passed, names it, and prints a command to watch the rest. One needing you still exits 1.
  --checks waits only for a pull request's checks: it ends when they have all passed, though nothing is set to merge it, and
  as soon as one fails, required or not.
  Exit codes: 0 all merged or passed, or one did with --any; 1 one needs you, and the last lines say what, and which are still going;
  2 it can't tell what to watch, or gh isn't signed in; 4 --for ran out.
HELP
}
every=${OURO_WATCH_SECONDS:-30}
checks_every=4 # looks between two readings of a pull request's checks, which change often while they run
quiet_every=10 # looks between two of a pull request that's listened to and has said nothing. A listener misses what happens
               # while it reconnects, and GitHub sends nothing when one job of a suite fails or a queue drops a pull request.
say() { printf '%s %s\n' "$(date -u +%H:%MZ)" "$*"; }

items=() minutes="" only_checks="" merge_checks="" any=""
while [ $# -gt 0 ]; do
  case $1 in
    --for) minutes=${2:-}; case $minutes in ''|*[!0-9]*) echo "watch: --for needs a number of minutes" >&2; exit 2 ;; esac; minutes=$((10#$minutes)); shift 2 ;;
    --checks) only_checks=1; shift ;;
    --any) any=1; shift ;;
    --merge-checks) only_checks=1; merge_checks=1; shift ;;
    -h|--help) help; exit 0 ;;
    -*) echo "watch: it takes pull requests, runs, --any, --for <minutes> and --checks, not $1" >&2; exit 2 ;;
    *) items+=("$1"); shift ;;
  esac
done
[ ${#items[@]} -gt 0 ] || { echo "watch: name a pull request or a run: gh ouro-pr watch <number or link>..." >&2; exit 2; }

here=""
# kinds: pull or run. looks: how often each was looked at. turns: that, and the looks that were refused (refused). seen: what
# the last judgement was made on. idle: what nothing running left it at, said only when the next judgement agrees, because
# checks take a moment to start after a push.
kinds=() repos=() numbers=() heads=() attempts=() looks=() turns=() seen=() idle=() finished=() refused=() pull_known=() list_seen=()
for item in "${items[@]}"; do
  if [[ $item =~ ^(https://github\.com/)?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(/pull/|/actions/runs/|#)([0-9]+)([/?#].*)?$ ]]; then
    repo=${BASH_REMATCH[2]} number=${BASH_REMATCH[4]} kind=pull
    [ "${BASH_REMATCH[3]}" != /actions/runs/ ] || kind=run
  elif [[ ${item#\#} =~ ^[0-9]+$ ]]; then
    if [ -z "$here" ]; then
      at=$(git remote get-url origin 2>/dev/null) || at=""
      at=${at%/}; at=${at%.git}
      [[ $at =~ github\.com[:/]([^/]+/[^/]+)$ ]] || { echo "watch: $item needs its link, because this folder isn't a clone from github.com" >&2; exit 2; }
      here=${BASH_REMATCH[1]}
    fi
    repo=$here number=${item#\#} kind=pull
    # A run's number has eleven digits or so. No repository of ours has a million pull requests.
    [ "$number" -lt 1000000 ] || kind=run
  else echo "watch: $item isn't a pull request or a run" >&2; exit 2; fi
  kinds+=("$kind"); repos+=("$repo"); numbers+=("$number"); heads+=(""); attempts+=(""); looks+=(0); turns+=(0); refused+=(0); seen+=(""); idle+=(""); finished+=(""); pull_known+=(""); list_seen+=("")
done

# listen <i>: has GitHub say when pull request i changes, one line for each change in $heard/<i>. It costs two calls, however long
# the wait. It's a preview (gh event), so where it isn't there, or ends, the looks go on as they would without it.
heard=$(mktemp -d) || exit 2
listeners=() lines=() since=() idle_at=() again=()
kinds_heard=com.github.pull_request.check_suite.status.changed.v1,com.github.pull_request.state.changed.v1,com.github.pull_request.head.changed.v1,com.github.pull_request.merge_conflict.v1
# Only what this shell still has running. The number of one that ended may be somebody else's process by now.
trap 'kill $(jobs -pr) 2>/dev/null; rm -rf "$heard"' EXIT
trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
listen() {
  : >"$heard/$1" || return 0
  # An hour at a time, so that one whose watch was killed outright doesn't stay for long.
  gh event listen --resource "$(link "$1")" --follow --timeout 1h --jq .type --event "$kinds_heard" >"$heard/$1" 2>"$heard/$1.why" </dev/null &
  listeners[$1]=$! lines[$1]=0 since[$1]=$SECONDS
} 2>/dev/null
# An account can have 100 subscriptions, and each stays for 24 hours however soon its wait ends. So when there's no place left,
# this deletes the ones these waits left behind on pull requests that have closed. It costs two calls and one for each it
# deletes. Anybody else's, which ask for other kinds of event, stay.
free_places() {
  local ours ask="" id url closed n=0
  ours=$(gh event subscription list -L 1000 --json id,resourceUrl,eventTypes --jq ".[] | select((.eventTypes | sort) == (\"$kinds_heard\" | split(\",\") | sort)) | [.id, .resourceUrl] | @tsv" 2>/dev/null) || return 1
  [ -n "$ours" ] || return 1
  while IFS=$'\t' read -r id url; do n=$((n + 1)); ask+="p$n:resource(url:\"$url\"){... on PullRequest{url closed}} "; done <<<"$ours"
  closed=$(gh api graphql -f query="query{$ask}" --jq '.data[] | select(.closed) | .url' 2>/dev/null) || return 1
  while IFS=$'\t' read -r id url; do
    if grep -qxF -- "$url" <<<"$closed"; then gh event subscription delete "$id" >/dev/null 2>&1 </dev/null; fi
  done <<<"$ours"
}
listening() { [ -f "$heard/$1" ] && [[ $'\n'$(jobs -pr)$'\n' == *$'\n'"${listeners[$1]:-none}"$'\n'* ]]; }
link() { if [ "${kinds[$1]}" = pull ]; then echo "https://github.com/${repos[$1]}/pull/${numbers[$1]}"; else echo "https://github.com/${repos[$1]}/actions/runs/${numbers[$1]}"; fi; }

# The sign-in, kept in this shell and nowhere else. gh is asked for it again as soon as the keychain or gh's own file has changed,
# when GitHub refuses it (ask), and after ten minutes in any case, for a machine that keeps it somewhere else. It's gh that
# renews it, when asked for one that's about to run out.
sign_in="" signed_at=0 direct="" gh_until=0
if [ "${GH_HOST:-github.com}" = github.com ] && command -v curl >/dev/null && command -v jq >/dev/null; then direct=untried; fi
signed_in() {
  local file
  [ -d "$heard" ] || mkdir -m 700 "$heard" 2>/dev/null
  for file in "$HOME/Library/Keychains/login.keychain-db" "${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml"; do
    # Two files of the same age count as a change: macOS's bash compares whole seconds.
    [ ! -e "$file" ] || [ "$heard/signed" -nt "$file" ] || sign_in=""
  done
  if [ -z "$sign_in" ] || [ $((SECONDS - signed_at)) -ge "${OURO_WATCH_SIGN_IN_SECONDS:-600}" ]; then
    : >"$heard/signed" # before it's read, so that a change in the meantime counts
    sign_in=$(gh auth token --hostname github.com 2>/dev/null) || sign_in=""
    signed_at=$SECONDS
  fi
  [ -n "$sign_in" ]
}

# ask <path> <ETag or nothing>: asks GitHub without gh. Sets $status and $tag, and leaves the answer in $heard/body. Fails when
# no whole answer came, with the reason in $why. The sign-in goes to curl through a pipe, because other people can read a
# command line. -q leaves out the user's own curl settings, which might print it.
status="" tag=""
ask() {
  local path=$1 old=$2 head code line used counter reset
  while :; do
    status="" tag="" counter="" reset="" used=$sign_in
    : >"$heard/body"
    head=$({
      printf 'url = "https://api.github.com/%s"\nheader = "Authorization: Bearer %s"\n' "$path" "$used"
      [ -z "$old" ] || printf 'header = "If-None-Match: %s"\n' "${old//\"/\\\"}"
    } | curl -q -K - -sS -L --proto =https --compressed --suppress-connect-headers --connect-timeout 20 --max-time 60 \
      -A ouro-pr-watch -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' -D - -o "$heard/body" 2>&1)
    code=$?
    while IFS= read -r line; do
      line=${line%$'\r'}
      case $line in
        HTTP/*) status=${line#* }; status=${status%% *}; tag="" ;; # the last one counts, after a redirect
        [Ee][Tt]ag:*) tag=${line#*: } ;;
        [Xx]-[Rr]ate[Ll]imit-[Rr]esource:*) counter=${line#*: } ;;
        [Xx]-[Rr]ate[Ll]imit-[Rr]eset:*) reset=${line#*: } ;;
      esac
    done <<<"$head"
    [ "$code" = 0 ] || { why=${head##*$'\n'}; [ "$status" != 200 ] || why="GitHub's answer was cut off"; return 1; }
    direct=works
    note "$path" "$counter" "$reset"
    # Refused: renewed a moment ago, perhaps. Ask gh, and try once more if it has another one.
    [ "$status" = 401 ] || return 0
    sign_in=""
    signed_in && [ "$sign_in" != "$used" ] || return 0
  done
}
# note <path> <counter> <reset>: adds a call that counted to the log gh-cache keeps on this machine, where it's installed, so that
# what used up the allowance can still be found there. (tools/gh-cache/README.md)
note() {
  local log=${XDG_CACHE_HOME:-$HOME/.cache}/gh-cache now kind=charged more=""
  [ "$status" != 304 ] && [ -d "$log" ] || return 0
  case $status in 403|429) if grep -q 'rate limit' "$heard/body"; then kind=refused more=$'\t'$2$'\t'$3; fi ;; esac
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '%s\t%s\tGET\t/%s\t%s%s\n' "$now" "$kind" "$1" "$PWD" "$more" >>"$log/calls-${now%T*}.tsv"
} 2>/dev/null

# look <path> <jq>: puts the answer in $answer. Fails when GitHub gave none, with the reason in $why. An unchanged answer
# is the one kept from last time.
paths=() tags=() kept=()
answer="" why=""
look() {
  local path=$1 filter=$2 i=0 got
  while [ "$i" -lt ${#paths[@]} ] && [ "${paths[$i]}" != "$path" ]; do i=$((i + 1)); done
  if [ -n "$direct" ] && [ "$SECONDS" -ge "$gh_until" ] && signed_in; then
    if ask "$path" "${tags[$i]:-}"; then
      case $status in
        304) answer=${kept[$i]}; return 0 ;;
        200) got=$(jq -r "$filter" <"$heard/body" 2>/dev/null) || { why="GitHub's answer was cut off"; return 1; } ;; # keeping it would hide what it lost
        *) why=$(jq -r '.message // empty' <"$heard/body" 2>/dev/null); why="${why%% If you reach out*} (HTTP $status)"; return 1 ;;
      esac
      answer=$got paths[i]=$path tags[i]=$tag kept[i]=$got
      return 0
    fi
    [ "$direct" = untried ] || return 1
    # It has never worked here, and gh may know a way that curl doesn't. It may also have been a bad moment, so curl gets
    # another try in a minute.
    gh_until=$((SECONDS + ${OURO_WATCH_CURL_AGAIN_SECONDS:-60}))
  fi
  look_with_gh "$i" "$path" "$filter"
}
# look_with_gh <i> <path> <jq>: the same look by gh, where curl can't, or where gh gives no sign-in. gh knows whether there is one.
look_with_gh() {
  local i=$1 path=$2 filter=$3 raw code how
  how=(gh api -i "$path" --jq "$filter")
  if [ -n "${tags[$i]:-}" ]; then how+=(-H "If-None-Match: ${tags[$i]}"); fi
  raw=$("${how[@]}" 2>&1); code=$?
  [ "$code" != 4 ] || { why="signed out"; return 1; } # gh's own code for it
  raw=$(tr -d '\r' <<<"$raw")
  status=$(awk 'NR == 1 { print $2 }' <<<"$raw")
  case $status in
    304) answer=${kept[$i]}; return 0 ;;
    200) [ "$code" = 0 ] || { why="GitHub's answer was cut off"; return 1; } ;;
    *) why=$(tail -n 1 <<<"$raw"); why=${why/ If you reach out*(HTTP/ (HTTP}; return 1 ;;
  esac
  tag=$(awk 'tolower($1) == "etag:" { sub(/^[^ ]* /, ""); print; exit } /^$/ { exit }' <<<"$raw")
  answer=$(awk 'body { print } /^$/ { body = 1 }' <<<"$raw")
  paths[i]=$path; tags[i]=$tag; kept[i]=$answer
}

# An account's open-PR list is shared only with waits using the same sign-in. Missing, stale, incomplete or refused lists
# never stand in for an individual look. Writers publish the complete answer atomically; none waits for another writer.
list_sign_in="" list_key=""
shared_pull() {
  local i=$1 repo=${repos[$1]} number=${numbers[$1]} dir file now stamp data page count part line found="" tmp
  [ -n "$direct" ] && signed_in && command -v shasum >/dev/null || return 1
  if [ "$list_sign_in" != "$sign_in" ]; then
    list_key=$(printf %s "$sign_in" | shasum -a 256) || return 1
    list_key=${list_key%% *} list_sign_in=$sign_in
  fi
  dir=${XDG_CACHE_HOME:-$HOME/.cache}/ouro-pr-watch/$list_key
  (umask 077; mkdir -p "$dir") && chmod 700 "${dir%/*}" "$dir" 2>/dev/null || return 1
  file=$dir/${repo//\//!}
  now=$(date +%s) || return 1
  data=""
  if [ -f "$file" ]; then
    { IFS= read -r stamp; data=$(cat); } <"$file"
    case $stamp in ''|*[!0-9]*) data="" ;; *) [ "$now" -ge "$stamp" ] && [ $((now - stamp)) -lt "${OURO_WATCH_LIST_SECONDS:-30}" ] || data="" ;; esac
  fi
  if [ -z "$data" ]; then
    data="" page=1
    while [ "$page" -le 10 ]; do
      look "repos/$repo/pulls?state=open&per_page=100&page=$page" 'if type != "array" then error("not a list") else length, (.[] | if ((.number | type) == "number" and (.updated_at | type) == "string" and (.head.sha | type) == "string") then [.number, .updated_at, .head.sha] | join("|") else error("incomplete pull request") end) end' || return 1
      count=${answer%%$'\n'*}
      case $count in ''|*[!0-9]*) return 1 ;; esac
      part=${answer#*$'\n'}; [ "$count" -gt 0 ] || part=""
      data+=$part$'\n'
      [ "$count" -eq 100 ] || break
      page=$((page + 1))
    done
    [ "$page" -le 10 ] || return 1
    tmp=$(mktemp "$dir/.list.XXXXXXXX") || return 1
    if ! { printf '%s\n%s' "$now" "$data" >"$tmp" && mv -f "$tmp" "$file"; }; then rm -f "$tmp"; return 1; fi
  fi
  while IFS= read -r line; do
    if [ "${line%%|*}" = "$number" ]; then found=$line; break; fi
  done <<<"$data"
  [ -n "$found" ] || return 1
  if [ "${list_seen[$i]}" != "$found" ]; then list_seen[i]=$found; return 1; fi
}

# What's known for free about the checks of commit $2 in repository $1: "<stopped> <running>", as counts. A check that waits for
# somebody's approval has stopped too.
checks() {
  local page=1 total=0 all="" line stopped=0 pending=0
  while :; do
    look "repos/$1/commits/$2/check-runs?per_page=100&page=$page" '"total \(.total_count)", (.check_runs[] | if .status == "waiting" then "stopped" elif .status != "completed" then "pending" elif (.conclusion | IN("success", "skipped", "neutral")) then "passed" else "stopped" end)' || return 1
    total=${answer%%$'\n'*} total=${total#total }
    all+=$answer$'\n'
    [ $((page * 100)) -lt "${total:-0}" ] || break
    page=$((page + 1))
  done
  look "repos/$1/commits/$2/status?per_page=100" '.statuses[] | if .state == "success" then "passed" elif .state == "pending" then "pending" else "stopped" end' || return 1
  all+=$answer
  while IFS= read -r line; do
    case $line in stopped) stopped=$((stopped + 1)) ;; pending) pending=$((pending + 1)) ;; esac
  done <<<"$all"
  answer="$stopped $pending"
}

# A run also waits while GitHub checks its environment's branch rule, or for a timer, and that needs nobody (#817). So this
# puts in $answer the environments that list somebody to approve, or nothing. $1 is the run's address.
approvers() { look "$1/pending_deployments" '[.[] | select((.reviewers // []) | length > 0) | .environment.name] | unique | join(", ")'; }

# question <repository> <pull request> <sign-in or nothing>: asks GraphQL. Runs in a $(...), so the sign-in stays there.
question() {
  [ -z "$3" ] || export GH_TOKEN=$3
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  gh api graphql --paginate -f owner="${1%%/*}" -f repo="${1##*/}" -F number="$2" -f query='
query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  state isDraft mergeStateStatus autoMergeRequest{enabledAt} mergeQueueEntry{state}
  timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason}}}
  commits(last:1){nodes{commit{committedDate statusCheckRollup{contexts(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{
    ... on CheckRun{name startedAt status conclusion isRequired(pullRequestNumber:$number) checkSuite{workflowRun{databaseId event workflow{name}}}}
    ... on StatusContext{name:context startedAt:createdAt conclusion:state isRequired(pullRequestNumber:$number)}}}}}}}}}}' --jq '
    .data.repository.pullRequest | .commits.nodes[0].commit as $head | (.timelineItems.nodes[0] // {}) as $out
    | (["pull", .state, .mergeStateStatus, (.isDraft | tostring), (if .mergeQueueEntry then "queued" elif .autoMergeRequest then "auto" else "" end),
        # Out of the queue since the last commit, and not put back since. Merging takes it out too.
        (if .mergeQueueEntry == null and ($out.createdAt // "") > $head.committedDate and ($out.createdAt // "") > (.autoMergeRequest.enabledAt // "") and (($out.reason // "") | ascii_downcase) != "merged" then ($out.reason // "removed") else "" end), ($out.createdAt // "")] | @tsv),
      ($head.statusCheckRollup.contexts.nodes[]? | ["check", (.startedAt // "9"), ((.checkSuite.workflowRun.workflow.name // "") + "/" + .name), (.conclusion // if .status == "WAITING" then "WAITING" else "PENDING" end), (.isRequired | tostring), .name, (.checkSuite.workflowRun.databaseId // "" | tostring), (.checkSuite.workflowRun.event // "")] | @tsv)' 2>&1
}
# GitHub's own word on pull request $2 of repository $1, for one point. $answer is "good <what>", "you <what>",
# "idle <what>" when nothing is running and it still won't merge, or "wait".
judge() {
  local got id used=""
  if [ -n "$direct" ] && signed_in; then used=$sign_in; fi
  if ! got=$(question "$1" "$2" "$used"); then
    why=$(tail -n 1 <<<"$got")
    [[ -n $used && $got == *"HTTP 401"* ]] || return 1
    sign_in="" # renewed a moment ago, perhaps, so this time gh reads it itself
    got=$(question "$1" "$2" "") || { why=$(tail -n 1 <<<"$got"); return 1; }
  fi
  # A waiting check that needs nobody is still running, and moves on by itself.
  for id in $(awk -F'\t' '$1 == "check" && $4 == "WAITING" { print $7 }' <<<"$got" | sort -u); do
    approvers "repos/$1/actions/runs/$id" || return 1
    [ -n "$answer" ] || got=$(awk -F'\t' -v OFS='\t' -v id="$id" '$1 == "check" && $4 == "WAITING" && $7 == id { $4 = "PENDING" } { print }' <<<"$got")
  done
  # Every page repeats the pull request's own line. The newest run of a check is the one that counts, so sort by time first.
  answer=$(sort -t$'\t' -k1,1r -k2,2 <<<"$got" | awk -F'\t' -v only_checks="$only_checks" '
    function add(list, name) { return list == "" ? name : index(", " list ", ", ", " name ", ") ? list : list ", " name }
    $1 == "pull" { state = $2; merge = $3; draft = $4; itself = $5; out = $6; left = $7 }
    $1 == "check" && $2 != "9" && (began == "" || $2 < began) { began = $2 }
    # Nothing but this stands between --checks and a merge, so a run for a push never stands in for one for the pull request.
    only_checks { $3 = $8 "/" $3; if ($4 == "STALE") $4 = "FAILURE" }
    $1 == "check" { how[$3] = $4; required[$3] = $5; name[$3] = $6 }
    END {
      if (only_checks && itself == "auto") itself = "" # whoever asked will merge it
      if (began > left) out = "" # every check began after it left the queue, so an older commit was pushed since
      for (k in how) {
        any = 1
        if (how[k] ~ /^(PENDING|EXPECTED)$/) running++
        else if (how[k] == "WAITING") held = add(held, name[k])
        else if (how[k] == "CANCELLED") { if (required[k] == "true") off = add(off, name[k]); else spare = add(spare, name[k]) }
        else if (how[k] !~ /^(SUCCESS|SKIPPED|NEUTRAL|STALE)$/) { if (required[k] == "true" || only_checks) bad = add(bad, name[k]); else spare = add(spare, name[k]) }
      }
      if (state == "MERGED") print "good merged"
      else if (state == "CLOSED") print "you closed without merging"
      else if (state != "OPEN") print "wait"
      else if (merge == "DIRTY") print "you conflicts with its base branch"
      else if (bad != "") print "you failed: " bad
      else if (out != "") print "you taken out of the merge queue (" out "): read its queue run before you queue it again"
      else if (running || itself == "queued") print "wait"
      else if (off != "") print "idle cancelled, and nothing is running again: " off
      else if (held != "" && itself == "") print "idle waits for somebody to approve its deployment: " held
      else if (draft == "true") print "idle a draft, and nothing is running"
      else if (merge == "BEHIND") print "idle behind its base branch, which has to be merged into it first"
      else if (merge == "BLOCKED") print "idle blocked with nothing running: it needs a review, an answer to a comment, or a required check that has not reported" (held == "" ? "" : ". Waiting for somebody to approve: " held) (spare == "" ? "" : ". Failed or cancelled, though not required: " spare)
      else if (merge == "UNKNOWN" || itself != "") print "wait"
      else if (spare != "") print "idle failed or cancelled, though not required: " spare
      else if (only_checks) print (any ? "good its checks passed" : "idle no checks to wait for")
      else print "idle ready, with nothing set to merge it: gh ouro-pr merge"
    }')
}

# conclude <i>: makes $news of what judge said.
conclude() {
  local i=$1
  case $answer in
    # The next check may start a minute after the last one ends, so the two that agree are never closer than two usual ones.
    idle*)
      if [ "${idle[$i]}" != "$answer" ]; then idle[i]=$answer idle_at[i]=${turns[$i]}
      elif [ $((turns[i] - idle_at[i])) -ge "$checks_every" ]; then
        news="you ${answer#idle }"
        if [ "$answer" = "idle no checks to wait for" ]; then
          # This is a second empty rollup at a later poll; the merge caller still verifies workflows and required checks.
          if [ -n "$merge_checks" ]; then news="empty no checks reported"; else news="good has no checks to wait for"; fi
        fi
      fi ;;
    wait) idle[i]="" ;;
    *) news=$answer ;;
  esac
}
# refused_look <i>: REST wouldn't answer. GraphQL's allowance is counted apart, so ask that, at once and then every few looks.
refused_look() {
  local i=$1 reason=$why
  if [[ $why != *"HTTP 40"[14]* && $why != "signed out" ]] && [ $((refused[i] % quiet_every)) -eq 0 ] && judge "${repos[$i]}" "${numbers[$i]}"; then conclude "$i"; fi
  refused[i]=$((refused[i] + 1)) why=$reason
  return 1
}
# Both set $news when there's something to say: "good <what>" ends the wait on it, "you <what>" needs whoever asked.
pull() {
  local i=$1 repo=${repos[$1]} number=${numbers[$1]} state merged mergeable head known now told=""
  [ -n "${since[$i]:-}" ] || listen "$i"
  # Refused for want of a place, it listens once more whatever was freed here: another wait may have freed one just before.
  if [ -z "${again[$i]:-}" ] && ! listening "$i" && [[ $( { echo "$(<"$heard/$i.why")"; } 2>/dev/null) == *'limit exceeded'* ]]; then
    again[i]=1; free_places; listen "$i"; told=1
  fi
  now=0; while read -r _; do now=$((now + 1)); done 2>/dev/null <"$heard/$i"
  [ "$now" = "${lines[$i]:-0}" ] || told=1
  # One that has ended is started again, but no sooner than ten minutes after the last start, since it may only end again.
  if ! listening "$i" && [ $((SECONDS - ${since[$i]:-SECONDS})) -ge 600 ] && [ -d "$heard" ]; then again[i]=""; listen "$i"; now=0 told=1; fi
  # The first looks happen as usual, while the listener starts, and so does the one that confirms what an idle one is left at.
  if [ -z "$told" ] && [ "${looks[$i]}" -gt "$checks_every" ] && [ -z "${idle[$i]}" ] && [ $((looks[i] % quiet_every)) -ne 0 ] && listening "$i"; then return 0; fi
  if [ -n "$told" ] || listening "$i" || [ "${looks[$i]}" -le "$checks_every" ] || [ -n "${idle[$i]}" ] ||
     [ $((looks[i] % quiet_every)) -eq 0 ] || ! shared_pull "$i"; then
    look "repos/$repo/pulls/$number" '[.state, (.merged | tostring), (.mergeable_state // "unknown"), .head.sha, (.auto_merge != null | tostring)] | join("|")' || { refused_look "$i"; return; }
    pull_known[i]=$answer
  fi
  known=${pull_known[$i]}
  answer=$known
  IFS='|' read -r state merged mergeable head _ <<<"$answer"
  if [ "$merged" = true ]; then news="good merged"; return 0; fi
  if [ "$state" = closed ]; then news="you closed without merging"; return 0; fi
  # The first look, a new push, and every few looks after that.
  if [ "$head" != "${heads[$i]}" ]; then looks[i]=0; heads[i]=$head; seen[i]=""; idle[i]=""; fi
  [ -n "$told" ] || [ $((looks[i] % checks_every)) -eq 0 ] || [ $((looks[i] % quiet_every)) -eq 0 ] || { lines[i]=$now; return 0; }
  checks "$repo" "$head" || { refused_look "$i"; return; }
  known+=" $answer"
  # Judge what changed, what was idle last time, and now and then anyway, since a queue moves without a sign here. While all
  # is well and something still runs, only now and then.
  if [ $((looks[i] % quiet_every)) -ne 0 ] || [ "${looks[$i]}" -eq 0 ]; then
    if [ "${answer%% *}" = 0 ] && [ "${answer##* }" != 0 ] && [ "$mergeable" != dirty ]; then seen[i]="" idle[i]="" lines[i]=$now; return 0; fi
    if [ "$known" = "${seen[$i]}" ] && [ -z "${idle[$i]}" ]; then lines[i]=$now; return 0; fi
  fi
  judge "$repo" "$number" || return 1
  seen[i]=$known lines[i]=$now
  conclude "$i"
}
waits() {
  approvers "$1" || return 1
  [ -z "$answer" ] || news="you waits for somebody to approve its deployment: $answer"
}
run() {
  local i=$1 own=repos/${repos[$1]}/actions/runs/${numbers[$1]} status conclusion attempt
  # A run's own address never answers "unchanged", and its attempt's does. A rerun is a new attempt, so before the end of
  # one is believed, the run is asked again.
  if [ -n "${attempts[$i]}" ]; then
    look "$own/attempts/${attempts[$i]}" '.status' || return 1
    case $answer in completed) ;; waiting) waits "$own"; return ;; *) return 0 ;; esac
  fi
  look "$own" '[.status, (.conclusion // ""), (.run_attempt | tostring)] | join("|")' || return 1
  IFS='|' read -r status conclusion attempt <<<"$answer"
  attempts[i]=$attempt
  case $status:$conclusion in
    waiting:*) waits "$own" || return 1 ;;
    completed:success|completed:skipped|completed:neutral) news="good $conclusion" ;;
    completed:*) news="you $conclusion" ;;
  esac
}

started=$SECONDS blind=""
say "watching ${#items[@]}. Nothing more is printed until one ends or needs you."
while :; do
  need=0 left=0 success=0 unseen=""
  for i in "${!items[@]}"; do
    [ -z "${finished[$i]}" ] || continue
    news="" turns[i]=$((turns[i] + 1))
    if ! "${kinds[$i]}" "$i"; then
      case $why in
        *"HTTP 404"*) news="you isn't there, or this sign-in can't see it" ;;
        *"HTTP 401"*|"signed out") echo "watch: gh isn't signed in here, or its sign-in was refused" >&2; exit 2 ;;
        *) unseen=${why:-no answer from gh} ;;
      esac
    else looks[i]=$((looks[i] + 1)); fi
    case $news in
      good*) finished[i]=1; success=1; say "$(link "$i") ${news#good }" ;;
      empty*) say "$(link "$i") ${news#empty }"; exit 3 ;;
      you*) finished[i]=1; need=1; say "$(link "$i") ${news#you }" ;;
      *) left=$((left + 1)) ;;
    esac
  done
  # A refused look hasn't looked at anything, so it's said, once, and the wait goes on.
  if [ -n "$unseen" ] && [ -z "$blind" ] && [ "$left" -gt 0 ]; then say "couldn't look, and will keep trying: $unseen"; blind=1
  elif [ -z "$unseen" ] && [ -n "$blind" ]; then say "looking again."; blind=""; fi
  if [ "$need" = 1 ]; then
    for i in "${!items[@]}"; do [ -n "${finished[$i]}" ] || say "$(link "$i") still going"; done
    exit 1
  fi
  if [ "$any" = 1 ] && [ "$success" = 1 ]; then
    rest=()
    for i in "${!items[@]}"; do [ -n "${finished[$i]}" ] || rest+=("$(link "$i")"); done
    if [ "${#rest[@]}" -gt 0 ]; then
      printf -v rest_command '%s ' "${rest[@]}"
      say "to watch the rest: gh ouro-pr watch ${rest_command% }"
    fi
    exit 0
  fi
  [ "$left" -gt 0 ] || exit 0
  if [ -n "$minutes" ] && [ $((SECONDS - started)) -ge $((minutes * 60)) ]; then
    last="still going after $minutes minutes"; [ -z "$unseen" ] || last+=", as far as could be seen: the last look was refused"
    for i in "${!items[@]}"; do [ -n "${finished[$i]}" ] || say "$(link "$i") $last"; done
    exit 4
  fi
  sleep "$every" >/dev/null 2>&1 & wait $! # so that being told to stop is heard at once
done

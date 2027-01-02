#!/usr/bin/env bash
# gh ouro-pr watch: waits for pull requests and runs. help(), below, says how to use it.
#
# It looks every 30 seconds. All the waits of one sign-in on a machine share one answer about their pull requests (share), which
# whichever finds it old asks for, in one GraphQL question: 3 points for 100 pull requests. Subscribing to each instead ran an account
# out of its 100 places (#901). While GraphQL refuses, they look with REST: a shared list of open pull requests per repository, and
# each pull request now and then, since the list cannot say whether it conflicts or left the merge queue.
# Each look at a run, and each REST look, sends the last answer's ETag, and GitHub doesn't count an answer of
# "unchanged" (#729). For a run nearly all are. All this only notices that something moved. What it means for a pull request is
# GitHub's own answer to one more GraphQL question (judge), because only that knows which checks are required and what's in a queue.
#
# A wait can last for days, so it takes up a newer watch.sh from main by itself (renew).
#
# What one wait learns, the next one on this machine goes on from, so that short waits one after another cost about what one long
# one does (#1043): see memory, below.
#
# A look has to be cheap for the machine too, since a hundred of these may wait on one Mac (#845). So a look that finds nothing
# new starts one program, curl, and the shell does the rest itself: a gh for each look also read the keychain each time.
set -uo pipefail
export NO_COLOR=1 CLICOLOR_FORCE=0 GH_FORCE_TTY=
help() {
  cat <<'HELP'
gh ouro-pr watch <pull request or run>... [--all] [--for <minutes>] [--checks] [--comments | --since <time>] [--skip <app or link>] [--hear <pull request>]
  Waits until the first has merged or passed, or one needs you, says which, and prints a command to watch the rest. Name each by its number or link.
    gh ouro-pr watch 12 34
    gh ouro-pr watch https://github.com/<owner>/<repo>/pull/12 https://github.com/<owner>/<repo>/actions/runs/345
    gh ouro-pr watch 12 34 --comments
  Use it in place of a loop around gh pr view, gh pr checks or gh run view. Such a loop pays for every look, out of one
  allowance that all our agents share. All of these waits on one machine share one cheap question about their pull requests.
  A failed check that isn't required ends the wait only when a required one in the same workflow run has yet to report.
  It prints nothing while it waits, so run it in the background, or give it a --for shorter than your command's time limit.
  Short waits one after another cost about what one long one does: go on with the command each prints.
  --all waits until every one has merged or passed, for when you have nothing to do before the last. One needing you still ends it. Without
  it, name only those whose merge gives you something to do, because each one that merges ends a wait. --any, the old name for that, still works.
  --checks waits only for a pull request's checks: it ends when they have all passed, though nothing is set to merge it, and
  as soon as one fails, required or not.
  --comments also ends it, with 1, within about two minutes of new words on one of the pull requests: a comment, a review or a line
  comment, so use it on your own. It prints who wrote it, its link, how it begins and the command that goes on from there, and it reads
  them for you while nothing is new. Notes marked as an automatic status are left out, and an edit isn't new words. It can't tell your posts from
  another agent's with the same sign-in, so post first and then wait. It starts from now, and says when that was.
  --since <time, as 2026-01-31T09:30:00Z> does the same from the last time you read them.
  --skip leaves out what one app writes, by its name (queue-status for queue-status[bot]), when all it posts is a status on a
  timer, or one comment by its link, such as your own answer; a review's link covers its line comments. Name each with a --skip of its own.
  --hear <pull request> only listens to that one: its words and approvals end the wait, and nothing is said of its checks. It doesn't
  hold up the others: the wait is over when the first of those has merged or passed, or with --all every one, or when somebody writes on one of them, as with --comments. By
  itself it lasts until the pull request merges or closes.
  Use it for one that has already ended a wait, that waits for somebody else, or whose job you're waiting for:
    gh ouro-pr watch https://github.com/<owner>/<repo>/actions/runs/345 --hear 12
  The command it prints to go on uses it for those that ended this wait.
  It ends once the agent that started it has gone, since nobody would hear the answer, and the command it was part of ends with
  it. To let one outlive its agent, send its output to a file of yours.
  Exit codes: 0 one merged or passed, or with --all every one; 1 one needs you or somebody wrote, even beside a merge, and the last lines say what, and which are still going;
  2 it can't tell what to watch, or gh isn't signed in as it starts; 4 --for ran out; 5 the agent that started it has gone; 6 it goes on without you.
  Once it has looked, a refused sign-in doesn't end it: it says so, and looks again by itself when gh's sign-in works. One from
  GH_TOKEN or GITHUB_TOKEN can't be renewed while it waits, so there a refusal ends it with 2.
  On a machine that keeps waits for its agents, one with no news for ten minutes can end with 6: it goes on outside your session, and the answer
  comes to you as a message. End your turn, and don't start it again.
HELP
}
every=${OURO_WATCH_SECONDS:-30}
checks_every=4 # looks between two readings of a pull request's checks, which change often while they run
quiet_every=10 # with REST only: looks between two of a pull request by itself, though the shared list says nothing changed
sure_every=20 # looks between two judgements of a pull request that needs one and hasn't changed in the shared answer
say() { printf '%s %s\n' "$(date -u +%H:%MZ)" "$*"; }

items=() minutes="" only_checks="" merge_checks="" any=1 heard_until="" from_now="" skips="" skipped='""' to_hear=" "
# Until December 2026 a wait on several was for every one, and one from then that this goes on with says neither --any nor --all.
[ -z "${OURO_WATCH_SO_FAR:-}" ] || any=""
a_time='^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$'
while [ $# -gt 0 ]; do
  case $1 in
    --for) minutes=${2:-}; case $minutes in ''|*[!0-9]*) echo "watch: --for needs a number of minutes" >&2; exit 2 ;; esac; minutes=$((10#$minutes)); shift 2 ;;
    --checks) only_checks=1; shift ;;
    --any) any=1; shift ;;
    --all) any=""; shift ;;
    --comments) [ -n "$heard_until" ] || from_now=1; shift ;;
    --since) heard_until=${2:-} from_now=""
      # GitHub's clock can be a little ahead of this one, and a time further on would hear nothing.
      latest=$(($(date +%s) + 300)); latest=$(date -u -r "$latest" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$latest" +%Y-%m-%dT%H:%M:%SZ)
      [[ $heard_until =~ $a_time && ! $heard_until > $latest ]] || { echo "watch: --since needs a time in UTC that has passed, such as $(date -u +%Y-%m-%dT%H:%M:%SZ)" >&2; exit 2; }
      shift 2 ;;
    --skip) at=${2:-}; at=${at%"[bot]"}
      if [[ $at =~ ^[A-Za-z0-9-]+$ ]]; then skipped+=",\"$(tr '[:upper:]' '[:lower:]' <<<"$at")\""
      elif [[ $at =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/(pull|issues)/[0-9]+[A-Za-z0-9_./-]*#(issuecomment-|pullrequestreview-|discussion_r|r)([0-9]+)$ ]]; then
        kind=${BASH_REMATCH[3]}; [ "$kind" != r ] || kind=discussion_r # as the Files tab links it
        skipped+=",\"$(tr '[:upper:]' '[:lower:]' <<<"${BASH_REMATCH[1]}")#$kind${BASH_REMATCH[4]}\""
      else echo "watch: --skip needs the name of an app that writes comments, such as queue-status for queue-status[bot], or the link of one comment, as this command or its \"Copy link\" gives it" >&2; exit 2; fi
      skips+=" --skip $at"; [ -n "$heard_until" ] || from_now=1
      shift 2 ;;
    --hear) [ -n "${2:-}" ] || { echo "watch: --hear needs a pull request's number or link" >&2; exit 2; }
      to_hear+="${#items[@]} "; items+=("$2"); [ -n "$heard_until" ] || from_now=1
      shift 2 ;;
    --merge-checks) only_checks=1; merge_checks=1; shift ;;
    -h|--help) help; exit 0 ;;
    -*) echo "watch: it takes pull requests, runs, --all, --for <minutes>, --checks, --comments, --since <time>, --skip <app or link> and --hear <pull request>, not $1" >&2; exit 2 ;;
    *) items+=("$1"); shift ;;
  esac
done
[ ${#items[@]} -gt 0 ] || { echo "watch: name a pull request or a run: gh ouro-pr watch <number or link>..." >&2; exit 2; }

here=""
# kinds: pull or run. looks: how often each was looked at. turns: that, and the looks that were refused (refused). seen: what
# the last judgement was made on. idle: what nothing running left it at, said only when the next judgement agrees, because
# checks take a moment to start after a push.
kinds=() repos=() numbers=() heads=() attempts=() looks=() turns=() seen=() idle=() finished=() refused=() pull_known=() list_seen=() left_out=() gone=()
# From the shared answer. told: this pass's line for each. merges: the last merge state GitHub knew. told_seen and told_at: what was
# judged last, and when.
told=() merges=() told_seen=() told_at=()
# hears: only listened to. approves: an approval without words counts too. held: a run that waits for somebody to approve it.
hears=() approves=() held=() at_item=-1
same() { local is=1; shopt -s nocasematch; [[ $1 != "$2" ]] || is=0; shopt -u nocasematch; return $is; }
for item in "${items[@]}"; do
  at_item=$((at_item + 1)) only=""; [[ $to_hear != *" $at_item "* ]] || only=1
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
  number=$((10#$number))
  [ "$kind" = pull ] || [ -z "$only" ] || { echo "watch: --hear takes a pull request, and $item is a run" >&2; exit 2; }
  # One named twice is one, with what both ask for. GitHub ignores capitals in these names.
  for i in ${kinds[@]+"${!kinds[@]}"}; do
    same "${kinds[$i]} ${repos[$i]} ${numbers[$i]}" "$kind $repo $number" || continue
    [ -n "$only" ] || hears[i]=""
    [ -z "$only" ] || approves[i]=1
    continue 2
  done
  kinds+=("$kind"); repos+=("$repo"); numbers+=("$number"); heads+=(""); attempts+=(""); looks+=(0); turns+=(0); refused+=(0); seen+=(""); idle+=(""); finished+=(""); pull_known+=(""); list_seen+=(""); left_out+=(""); gone+=(""); merges+=(""); told_seen+=(""); told_at+=(0); hears+=("$only"); approves+=("$only"); held+=("")
  # What an older watch.sh, which became this one, had finished with: only words there still count, and approvals where it was asked for them.
  [[ " ${OURO_WATCH_DONE:-} " != *" $kind/$repo/$number "* ]] || finished[${#kinds[@]}-1]=1 hears[${#kinds[@]}-1]=""
  [[ " ${OURO_WATCH_WORDS_ONLY:-} " != *" $kind/$repo/$number "* ]] || approves[${#kinds[@]}-1]=""
done
unset OURO_WATCH_DONE OURO_WATCH_WORDS_ONLY
# An older one that became this one may have only runs left.
[[ -z $heard_until$from_now || -n ${OURO_WATCH_SO_FAR:-} || " ${kinds[*]} " == *" pull "* ]] ||
  { echo "watch: only a pull request has comments to hear, and these are runs: name the pull request too, with --hear <link>" >&2; exit 2; }

heard=$(mktemp -d) || exit 2
idle_at=() registered=""
# Only what this shell still has running. The number of one that ended may be somebody else's process by now.
traps() {
  trap 'kill $(jobs -pr) 2>/dev/null; rm -rf "$heard" ${registered:+"$registered"}' EXIT
  trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
}
traps
link() { if [ "${kinds[$1]}" = pull ]; then echo "https://github.com/${repos[$1]}/pull/${numbers[$1]}"; else echo "https://github.com/${repos[$1]}/actions/runs/${numbers[$1]}"; fi; }

# The sign-in, kept in this shell and nowhere else. gh is asked for it again as soon as the keychain or gh's own file has changed,
# when GitHub refuses it (ask), and after ten minutes in any case, for a machine that keeps it somewhere else. It's gh that
# renews it, when asked for one that's about to run out.
sign_in="" last_sign_in="" signed_at=0 direct="" gh_until=0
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
    [ -z "$sign_in" ] || [ "$sign_in" = "$last_sign_in" ] || { last_sign_in=$sign_in; rm -f "$heard/refused"; }
  fi
  [ -n "$sign_in" ]
}

# GitHub shuts an account out for a while when refused sign-ins keep coming, and dozens of waits can share one. So $shared/refused says when
# GitHub last refused it, and until it takes it again, one of them all tries it every two minutes. The first question of a wait is always its own.
# Without curl, jq or shasum there is no such folder, and each wait keeps the time for itself.
# still_refused: whether this isn't the moment to send it, with the reason in $why. Every question that isn't the shared one asks this first.
refused_file="" tried="" had_answer=${OURO_WATCH_SO_FAR:-} # an older one that became this one had its answers
refusal_noted() {
  signed_in || return 1
  if shared_folder; then refused_file=$shared/refused; else refused_file=$heard/refused; fi
}
still_refused() {
  local at="" pause=${OURO_WATCH_REFUSED_SECONDS:-120}
  if [ -z "$tried" ]; then tried=1; return 1; fi
  refusal_noted && [ -f "$refused_file" ] || return 1
  { read -r at <"$refused_file"; } 2>/dev/null
  case $at in ''|*[!0-9]*) at=0 ;; esac
  at=$((began + SECONDS - at)) # a time still to come is wrong, but clocks differ by a moment
  if [ "$at" -lt "$pause" ] && [ "$at" -ge -5 ]; then why="Bad credentials (HTTP 401)"; return 0; fi
  echo $((began + SECONDS)) >"$refused_file" # before it's tried, so that the others don't
  return 1
}
refused() { ! refusal_noted || echo $((began + SECONDS)) >"$refused_file"; }
# works: GitHub took the sign-in, if only to say that something isn't there or that the allowance is spent.
works() {
  had_answer=1
  [ -n "$refused_file" ] || refusal_noted || return 0
  [ ! -f "$refused_file" ] || rm -f "$refused_file"
}
not_signed_in() { [[ $1 == *"HTTP 401"* || $1 == "signed out" || $1 == *"Maximum number of login attempts"* ]]; }

# memory: what a wait leaves for the next one, in files named after the sign-in. A REST answer is kept with its ETag and only used
# once GitHub has said "unchanged" to it, so another sign-in's is tried where this one has none. GraphQL has no such answer, so what was
# last judged of a pull request is kept too (remember), and dropped as soon as there's news.
memory=${XDG_CACHE_HOME:-$HOME/.cache}/ouro-pr-watch/memory
slot=""
# remembering <name>: puts this sign-in's file for it in $slot. recall <name>: puts the one to read in $file.
remembering() {
  local who
  [ ${#1} -le 200 ] && shared_folder || return 1
  [ -d "$memory" ] || (umask 077; mkdir -p "$memory") || return 1
  who=${shared##*/} slot=$memory/$1@${who:0:16}
}
recall() {
  remembering "$1" || return 1
  for file in "$slot" "$memory/$1@"*; do [ ! -f "$file" ] || return 0; done
  return 1
}
# keep <path> <jq>: keeps the answer just given. kept_before <i> <path> <jq>: puts one kept earlier in the lists that look reads.
keep() {
  [ -n "$tag" ] && remembering "${1//\//!}" || return 0
  printf '%s\0%s\0%s' "$tag" "$2" "$answer" >"$memory/.$$" && mv -f "$memory/.$$" "$slot"
} 2>/dev/null
kept_before() {
  local file old="" filter="" got=""
  recall "${2//\//!}" || return 0
  { IFS= read -r -d '' old; IFS= read -r -d '' filter; IFS= read -r -d '' got; } <"$file"
  [ "$filter" != "$3" ] || { paths[$1]=$2; tags[$1]=$old; kept[$1]=$got; }
} 2>/dev/null

# remember: keeps what was last judged of each pull request still going, and each run's attempt, after every look, so that one
# that's stopped has left it too. recall_item <i>, and recall_all for each: goes on from that. One older than a long wait goes without looking at a pull
# request by itself is left alone, and so is all of it for a merge, which acts on the answer.
# A wait's first look that comes right after the last one's isn't counted ($extra), so that what's asked every so many looks comes
# no sooner over short waits than over a long one.
told_last=() counted=() soon=() extra="" whole_every=${every%.*} recall_seconds=${OURO_WATCH_MEMORY_SECONDS:-$((quiet_every * 30))}
item_name() { name="item!${kinds[$1]}!${repos[$1]/\//!}!${numbers[$1]}!$only_checks"; }
remember() {
  local i name
  [ -z "$merge_checks" ] || return 0
  for i in "${!kinds[@]}"; do
    [ -z "${finished[$i]}${hears[$i]}" ] && { [ "${looks[$i]}" -gt 0 ] || [ -n "${heads[$i]}" ]; } || continue
    item_name "$i"; remembering "$name" || return 0
    { printf '%s\037' $((began + SECONDS)) "${heads[$i]}" "${seen[$i]}" "${told_seen[$i]}" "${told_last[$i]}" "${merges[$i]}" \
      "${idle[$i]}" "${idle_at[$i]:-0}" "${counted[$i]:-0}" "${pull_known[$i]}" "${list_seen[$i]}" "${attempts[$i]}" \
      "${looks[$i]}" "${turns[$i]}" "${told_at[$i]}" "${refused[$i]}" end; echo; } >"$memory/.$$" && mv -f "$memory/.$$" "$slot"
  done
} 2>/dev/null
recall_item() {
  local i=$1 name file at="" head judged shared_judged shared_last merge was_idle was_idle_at was_counted known listed attempt looked turned judged_at refusals end=""
  [ -z "$merge_checks" ] || return 1
  item_name "$i"; recall "$name" || return 1
  IFS=$'\037' read -r at head judged shared_judged shared_last merge was_idle was_idle_at was_counted known listed attempt looked turned judged_at refusals end <"$file"
  [ "$end" = end ] && [ $((began + SECONDS - at)) -lt "$recall_seconds" ] || return 1
  heads[i]=$head seen[i]=$judged told_seen[i]=$shared_judged told_last[i]=$shared_last merges[i]=$merge idle[i]=$was_idle
  idle_at[i]=$was_idle_at counted[i]=$was_counted pull_known[i]=$known list_seen[i]=$listed attempts[i]=$attempt
  looks[i]=$looked turns[i]=$turned told_at[i]=$judged_at refused[i]=$refusals
  [ "${whole_every:-0}" -eq 0 ] || [ $((began + SECONDS - was_counted)) -gt "$whole_every" ] || soon[i]=1
} 2>/dev/null
recall_all() {
  local i had restored=""
  [ ! -d "$memory" ] || find "$memory" -type f -mtime +1 -delete 2>/dev/null
  for i in "${!kinds[@]}"; do
    told_last[i]="" idle_at[i]=0 counted[i]=0 soon[i]=""
    [ -n "${finished[$i]}${hears[$i]}" ] || ! recall_item "$i" || restored=1
  done
  # What was shared before this began says nothing of whether this one's sign-in still works.
  # One that can't be refreshed is trusted for a minute here, not 90 seconds: with nothing else to show that a pull request left the
  # queue, each short wait has to ask by itself, or it would hear of that later than if it remembered nothing.
  [ -z "$restored" ] || { had=$had_answer; share 60; had_answer=$had; }
}

# ask <path> <ETag or nothing>: asks GitHub without gh. Sets $status and $tag, and leaves the answer in $heard/body. Fails when
# no whole answer came, with the reason in $why. The sign-in goes to curl through a pipe, because other people can read a
# command line. -q leaves out the user's own curl settings, which might print it.
status="" tag="" dated=""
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
        [Dd]ate:*) dated=${line#*: } ;;
        [Xx]-[Rr]ate[Ll]imit-[Rr]esource:*) counter=${line#*: } ;;
        [Xx]-[Rr]ate[Ll]imit-[Rr]eset:*) reset=${line#*: } ;;
      esac
    done <<<"$head"
    [ "$code" = 0 ] || { why=${head##*$'\n'}; [ "$status" != 200 ] || why="GitHub's answer was cut off"; return 1; }
    direct=works
    note "$path" "$counter" "$reset"
    case $status in
      # Renewed a moment ago, perhaps. Ask gh, and try once more if it has another one.
      401) sign_in=""; signed_in && [ "$sign_in" != "$used" ] || { refused; return 0; } ;;
      4??) if not_signed_in "$(cat "$heard/body")"; then refused; else works; fi; return 0 ;; # shut out, which another one doesn't change
      [23]??) works; return 0 ;;
      *) return 0 ;;
    esac
  done
}
# note <path> <counter> <reset>: adds a call that counted to the log gh-cache keeps on this machine, where it's installed, so that
# what used up the allowance can still be found there. (tools/gh-cache/README.md)
note() {
  local log=${XDG_CACHE_HOME:-$HOME/.cache}/gh-cache now kind=charged more="" how=GET
  [ "$status" != 304 ] && [ "$1" != rate_limit ] && [ -d "$log" ] || return 0
  case $status in 403|429) if grep -q 'rate limit' "$heard/body"; then kind=refused more=$'\t'$2$'\t'$3; fi ;; esac
  [ "$1" != graphql ] || how=POST
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '%s\t%s\t%s\t/%s\t%s%s\n' "$now" "$kind" "$how" "$1" "$PWD" "$more" >>"$log/calls-${now%T*}.tsv"
} 2>/dev/null

# look <path> <jq>: puts the answer in $answer. Fails when GitHub gave none, with the reason in $why. An unchanged answer
# is the one kept from last time.
paths=() tags=() kept=()
answer="" why=""
look() {
  local path=$1 filter=$2 i=0 got
  while [ "$i" -lt ${#paths[@]} ] && [ "${paths[$i]}" != "$path" ]; do i=$((i + 1)); done
  if still_refused; then return 1; fi
  [ "$i" -lt ${#paths[@]} ] || kept_before "$i" "$path" "$filter"
  if [ -n "$direct" ] && [ "$SECONDS" -ge "$gh_until" ] && signed_in; then
    if ask "$path" "${tags[$i]:-}"; then
      case $status in
        304) answer=${kept[$i]}; return 0 ;;
        200) got=$(jq -r "$filter" <"$heard/body" 2>/dev/null) || { why="GitHub's answer was cut off"; return 1; } ;; # keeping it would hide what it lost
        *) why=$(jq -r '.message // empty' <"$heard/body" 2>/dev/null); why="${why%% If you reach out*} (HTTP $status)"; return 1 ;;
      esac
      answer=$got paths[i]=$path tags[i]=$tag kept[i]=$got
      keep "$path" "$filter"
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
  dated=$(awk 'tolower($1) == "date:" { sub(/^[^ ]* /, ""); print; exit } /^$/ { exit }' <<<"$raw")
  case $status in
    304) works; answer=${kept[$i]}; return 0 ;;
    200) works; [ "$code" = 0 ] || { why="GitHub's answer was cut off"; return 1; } ;;
    *) why=$(tail -n 1 <<<"$raw"); why=${why/ If you reach out*(HTTP/ (HTTP}
      if not_signed_in "$why"; then refused; elif [[ $status == 4?? ]]; then works; fi
      return 1 ;;
  esac
  tag=$(awk 'tolower($1) == "etag:" { sub(/^[^ ]* /, ""); print; exit } /^$/ { exit }' <<<"$raw")
  answer=$(awk 'body { print } /^$/ { body = 1 }' <<<"$raw")
  paths[i]=$path; tags[i]=$tag; kept[i]=$answer
  keep "$path" "$filter"
}

# This machine's folder for what waits with the same sign-in share, in $shared. Another sign-in may see other pull requests.
shared="" shared_with=""
shared_folder() {
  local key
  [ -n "$direct" ] && signed_in && command -v shasum >/dev/null || return 1
  [ "$shared_with" != "$sign_in" ] || [ ! -d "$shared" ] || return 0
  key=$(printf %s "$sign_in" | shasum -a 256) || return 1
  shared=${XDG_CACHE_HOME:-$HOME/.cache}/ouro-pr-watch/${key%% *}
  (umask 077; mkdir -p "$shared") && chmod 700 "${shared%/*}" "$shared" 2>/dev/null || return 1
  shared_with=$sign_in
}

# share: puts what the shared answer says of each pull request here in told[], or nothing where it says nothing. Each wait
# leaves its pull requests in a file named after its process, and whoever finds the answer old asks about everybody's. Nobody
# waits for that: until the new answer is there the others use the old one, and when that's too old they look by themselves.
# share [<seconds>]: how old is too old, 90 without it.
began=$(date +%s) || exit 2
began=$((began - SECONDS)) waiting_for=""
share() {
  local i mine="" now fresh=${OURO_WATCH_SHARED_SECONDS:-25} at="" asked="" line
  told=()
  for i in "${!kinds[@]}"; do
    if [ "${kinds[$i]}" = pull ] && [ -z "${finished[$i]}" ]; then mine+="${repos[$i]}#${numbers[$i]}"$'\n'; fi
  done
  [ -n "$mine" ] && shared_folder && [ ! -f "$shared/refused" ] || return 0
  if [ "$registered" != "$shared/waiting.$$" ] || [ "$waiting_for" != "$mine" ] || [ ! -f "$registered" ]; then
    [ -z "$registered" ] || rm -f "$registered"
    registered=$shared/waiting.$$ waiting_for=$mine
    printf %s "$mine" >"$registered" || return 0
  fi
  now=$((began + SECONDS))
  { read -r at <"$shared/answer"; read -r asked <"$shared/asked"; } 2>/dev/null
  case $at in ''|*[!0-9]*) at=0 ;; esac
  case $asked in ''|*[!0-9]*) asked=0 ;; esac
  # An answer carries the time its question was asked, so one asked later than that is still on its way, or came to nothing.
  if [ $((now - at)) -ge "$fresh" ] && { [ "$asked" -le "$at" ] || [ $((now - asked)) -ge 40 ]; }; then
    echo "$now" >"$shared/asked"
    if ask_for_all "$now"; then at=$now; fi
  fi
  [ $((now - at)) -lt "${1:-90}" ] || return 0
  while IFS= read -r line; do
    for i in "${!kinds[@]}"; do
      if [ "${line%%|*}" = "${repos[$i]}#${numbers[$i]}" ]; then told[i]=${line#*|} had_answer=1; fi
    done
  done <"$shared/answer"
} 2>/dev/null
# ask_for_all <now>: asks about the pull requests of every wait that's still there, a hundred to a question, and publishes the
# answer whole. One that this sign-in can't see is left out of it, so its own wait looks and finds that out.
ask_for_all() {
  local file line all=$'\n' names=() pieces=() asking=() question="" n piece out="" used=$sign_in
  for file in "$shared"/waiting.*; do
    if ! kill -0 "${file##*.}"; then rm -f "$file"; continue; fi
    while IFS= read -r line; do
      [[ $all != *$'\n'"$line"$'\n'* && $line =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]{0,8}$ ]] || continue # one GraphQL can't read would spoil it for all
      all+=$line$'\n' n=${#names[@]} names+=("$line")
      file=${line%#*}
      question+="p$n:repository(owner:\\\"${file%/*}\\\",name:\\\"${file#*/}\\\"){pullRequest(number:${line##*#}){...told}} "
      if [ $(((n + 1) % 100)) -eq 0 ]; then pieces+=("$question"); question=""; fi
    done <"$file"
  done
  [ -z "$question" ] || pieces+=("$question")
  for n in "${!pieces[@]}"; do
    printf '{"query":"query{%s} fragment told on PullRequest{%s}"}' "${pieces[$n]}" "state mergeStateStatus headRefOid isDraft \
autoMergeRequest{enabledAt} mergeQueueEntry{state} \
timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt}}} \
commits(last:1){nodes{commit{statusCheckRollup{contexts(first:1){checkRunCountsByState{state count} statusContextCountsByState{state count}}}}}}" >"$heard/question.$n"
    printf 'header = "Authorization: Bearer %s"\n' "$sign_in" | curl -q -K - -fsS --proto =https --compressed --connect-timeout 20 --max-time 35 \
      -A ouro-pr-watch --data-binary "@$heard/question.$n" -o "$heard/told.$n" -w '%{http_code}' https://api.github.com/graphql >"$heard/code.$n" &
    asking+=("$!")
  done
  for n in "${!pieces[@]}"; do
    if ! wait "${asking[$n]}"; then
      # Renewed a moment ago, perhaps. The next question then goes out with the new one.
      [ "$(cat "$heard/code.$n")" != 401 ] || { sign_in=""; signed_in && [ "$sign_in" != "$used" ] || refused; }
      return 1
    fi
    status=200 && note graphql "" ""
    # One that a new state of GitHub's falls in is "stopped", and judge knows better.
    piece=$(jq -r '(.data // error("refused")) | to_entries[] | select(.value.pullRequest) | .key[1:] as $n | .value.pullRequest
      | [(.commits.nodes[0].commit.statusCheckRollup.contexts // {}) | (.checkRunCountsByState, .statusContextCountsByState)[]? | select(.count > 0)] as $checks
      | [$n, .state, .mergeStateStatus, .headRefOid, .isDraft, (if .mergeQueueEntry.state == "UNMERGEABLE" then "stuck" elif .mergeQueueEntry then "queued" elif .autoMergeRequest then "auto" else "" end), (.timelineItems.nodes[0].createdAt // ""),
         ([$checks[] | select(.state | IN("SUCCESS", "SKIPPED", "NEUTRAL", "COMPLETED", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED") | not) | .count] | add // 0),
         (any($checks[]; .state | IN("PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED")))] | map(tostring) | join("|")' "$heard/told.$n") || return 1
    while IFS= read -r line; do [ -z "$line" ] || out+="${names[${line%%|*}]}|${line#*|}"$'\n'; done <<<"$piece"
  done
  printf '%s\n%s' "$1" "$out" >"$shared/.answer.$$" && mv -f "$shared/.answer.$$" "$shared/answer"
}

# An account's open-PR list is shared only with waits using the same sign-in. Missing, stale, incomplete or refused lists
# never stand in for an individual look. Writers publish the complete answer atomically; none waits for another writer.
shared_pull() {
  local i=$1 repo=${repos[$1]} number=${numbers[$1]} file now stamp data page count part line found="" tmp
  shared_folder || return 1
  file=$shared/${repo//\//!}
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
    tmp=$(mktemp "$shared/.list.XXXXXXXX") || return 1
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
  which=""
  while :; do
    look "repos/$1/commits/$2/check-runs?per_page=100&page=$page" '"total \(.total_count)", (.check_runs[] | if .status == "waiting" then "stopped \(.id // .name)" elif .status != "completed" then "pending" elif (.conclusion | IN("success", "skipped", "neutral")) then "passed" else "stopped \(.id // .name)" end)' || return 1
    total=${answer%%$'\n'*} total=${total#total }
    all+=$answer$'\n'
    [ $((page * 100)) -lt "${total:-0}" ] || break
    page=$((page + 1))
  done
  look "repos/$1/commits/$2/status?per_page=100" '.statuses[] | if .state == "success" then "passed" elif .state == "pending" then "pending" else "stopped \(.id // .context)" end' || return 1
  all+=$answer
  while IFS= read -r line; do
    case $line in "stopped "*) stopped=$((stopped + 1)) which+=" ${line#stopped }" ;; pending) pending=$((pending + 1)) ;; esac
  done <<<"$all"
  answer="$stopped $pending"
}

# A run also waits while GitHub checks its environment's branch rule, or for a timer, and that needs nobody (#817). So this
# puts in $answer the environments that list somebody to approve, or nothing. $1 is the run's address.
approvers() { look "$1/pending_deployments" '[.[] | select((.reviewers // []) | length > 0) | .environment.name] | unique | join(", ")'; }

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

# question <repository> <pull request> <sign-in or nothing>: asks GraphQL. Runs in a $(...), so the sign-in stays there.
question() {
  local got kind oid cursor extra seen=""
  [ -z "$3" ] || export GH_TOKEN=$3
  # Aliased queue pagination leaves gh --paginate following only the pull request's own checks.
  # shellcheck disable=SC2016 # GraphQL variables, not shell ones
  got=$(gh api graphql --paginate -f owner="${1%%/*}" -f repo="${1##*/}" -F number="$2" -f query='
query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  state isDraft mergeStateStatus isCrossRepository files(first:100){totalCount nodes{path}} mergeQueue{id} reviewDecision reviewThreads(last:50){nodes{isResolved}} autoMergeRequest{enabledAt} mergeQueueEntry{state mergeQueue{configuration{mergingStrategy}}
    headCommit{oid statusCheckRollup{state contexts(first:100){queuePage:pageInfo{more:hasNextPage cursor:endCursor} nodes{
      ... on CheckRun{name conclusion detailsUrl checkSuite{workflowRun{url}}}
      ... on StatusContext{context state targetUrl}
    }}}}}
  baseRef{refUpdateRule{requiredStatusCheckContexts} rules(first:50){nodes{parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}}
  timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason}}}
  commits(last:1){nodes{commit{committedDate statusCheckRollup{contexts(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{
    ... on CheckRun{name startedAt status conclusion isRequired(pullRequestNumber:$number) checkSuite{status workflowRun{databaseId event workflow{name databaseId}}}}
    ... on StatusContext{name:context startedAt:createdAt conclusion:state isRequired(pullRequestNumber:$number)}}}}}}}}}}' --jq '
    .data.repository.pullRequest | .commits.nodes[0].commit as $head | (.timelineItems.nodes[0] // {}) as $out
    | (["pull", .state, .mergeStateStatus, (.isDraft | tostring), (if .mergeQueueEntry.state == "UNMERGEABLE" then "stuck" elif .mergeQueueEntry then "queued" elif .autoMergeRequest then "auto" else "" end),
        # Out of the queue since the last commit, and not put back since. Merging takes it out too.
        (if .mergeQueueEntry == null and ($out.createdAt // "") > $head.committedDate and ($out.createdAt // "") > (.autoMergeRequest.enabledAt // "") and (($out.reason // "") | ascii_downcase) != "merged" then ($out.reason // "removed") else "" end), ($out.createdAt // ""),
        # The merge keeper (tools/rearm-merges) cannot update a fork, or a pull request that changes a workflow file, and gives
        # turns only where there is no queue. One with a review to answer goes last.
        (if .mergeQueue or .isCrossRepository or (.files.totalCount // 0) > 100 or any(.files.nodes[]?; .path | startswith(".github/workflows/")) then "by hand" elif (.reviewDecision | IN("REVIEW_REQUIRED", "CHANGES_REQUESTED")) or any(.reviewThreads.nodes[]?; .isResolved == false) then "review" else "" end)] | @tsv),
      # The checks rulesets require, and those of a branch protected the older way.
      (.baseRef | (.rules.nodes[]? | .parameters.requiredStatusChecks[]?.context), .refUpdateRule.requiredStatusCheckContexts[]? | ["must", ., @uri] | @tsv),
      (select(.mergeQueueEntry.state == "UNMERGEABLE") | .mergeQueueEntry
        | (if has("headCommit") and .headCommit == null then "conflict" elif .headCommit.statusCheckRollup.state == "FAILURE" then "failed" else "unknown" end) as $reason
        | [.headCommit.statusCheckRollup.contexts.nodes[]?
          | select((.conclusion // .state // "") | IN("FAILURE","ERROR","CANCELLED","TIMED_OUT","ACTION_REQUIRED","STARTUP_FAILURE"))
          | ((.name // .context // "check") | gsub("[[:cntrl:]]"; " ")) as $name
          | (.checkSuite.workflowRun.url // .detailsUrl // .targetUrl // "") as $url
          | $name + (if $url == "" then "" else " (" + $url + ")" end)] as $failed
        | ["queue", $reason, (.mergeQueue.configuration.mergingStrategy // ""), (if $failed | length == 0 then "failed check details are unavailable" else $failed | join(", ") end)] | @tsv),
      (select(.mergeQueueEntry.state == "UNMERGEABLE" and .mergeQueueEntry.headCommit.statusCheckRollup.state == "FAILURE" and .mergeQueueEntry.headCommit.statusCheckRollup.contexts.queuePage.more == true)
        | ["queue-more", .mergeQueueEntry.headCommit.oid, .mergeQueueEntry.headCommit.statusCheckRollup.contexts.queuePage.cursor] | @tsv),
      ($head.statusCheckRollup.contexts.nodes[]? | ["check", (.startedAt // "9"), ((.checkSuite.workflowRun.workflow.name // "") + "/" + .name), (.conclusion // if .status == "WAITING" then "WAITING" else "PENDING" end), (.isRequired | tostring), .name, (.checkSuite.workflowRun.databaseId // "" | tostring), (.checkSuite.workflowRun.event // ""), (.checkSuite.status // ""), (.checkSuite.workflowRun.workflow.databaseId // "" | tostring)] | @tsv)' 2>&1) || { printf '%s\n' "$got"; return 1; }
  while IFS=$'\t' read -r kind oid cursor; do
    [ "$kind" = queue-more ] && [ "$seen" != "$oid" ] || continue
    seen=$oid
    extra=$(queue_failed_checks "$1" "$oid" "$cursor" 2>&1) || { printf '%s\n' "$extra"; return 1; }
    [ -n "$extra" ] || continue
    got=$(jq -Rr --arg extra "$extra" 'split("\t") | if .[0] == "queue" then .[3] = (if .[3] == "failed check details are unavailable" then $extra else .[3] + ", " + $extra end) else . end | join("\t")' <<<"$got")
  done <<<"$got"
  printf '%s\n' "$got"
}
# A cancelled workflow can finish an always-running gate as a failure before its replacement has even made that gate.
# Check the run itself and all newer runs of the same workflow and commit, not just checks with the same name.
superseded() {
  local repo=$1 got=$2 id workflow conclusion sha page total line newer state latest
  while IFS=$'\t' read -r id workflow; do
    [[ $id =~ ^[0-9]+$ && $workflow =~ ^[0-9]+$ ]] || continue
    look "repos/$repo/actions/runs/$id" '[.conclusion // "", .head_sha // ""] | @tsv' || continue
    IFS=$'\t' read -r conclusion sha <<<"$answer"
    [[ $conclusion == cancelled && $sha =~ ^[a-fA-F0-9]{40}$ ]] || continue
    page=1 latest=0 state=""
    while :; do
      look "repos/$repo/actions/workflows/$workflow/runs?head_sha=$sha&per_page=100&page=$page" \
        '"total \(.total_count)", (.workflow_runs[] | [.id, .head_sha, .status, (.conclusion // "")] | @tsv)' || { latest=0; break; }
      total=${answer%%$'\n'*}; total=${total#total }
      [[ $total =~ ^[0-9]+$ ]] || { latest=0; break; }
      while IFS=$'\t' read -r newer line conclusion; do
        [[ $newer =~ ^[0-9]+$ && $line == "$sha" ]] || continue
        if [ "$newer" -gt "$latest" ]; then latest=$newer; state=$conclusion; fi
      done <<<"${answer#*$'\n'}"
      [ $((page * 100)) -lt "$total" ] || break
      page=$((page + 1))
    done
    [ "$latest" -gt "$id" ] || continue
    case $state in
      completed$'\t'success|completed$'\t'skipped|completed$'\t'neutral)
        got=$(awk -F'\t' -v id="$id" '$1 != "check" || $7 != id' <<<"$got") ;;
      queued|pending|requested|waiting|in_progress)
        got=$(awk -F'\t' -v id="$id" '$1 != "check" || $7 != id' <<<"$got")
        got+=$'\n'"check"$'\t'"9"$'\t'"replacement/$latest"$'\t'"PENDING"$'\t'"false"$'\t'"replacement"$'\t'"$latest"
        ;;
    esac
  done < <(awk -F'\t' '$1 == "check" && $4 !~ /^(PENDING|EXPECTED|WAITING|SUCCESS|SKIPPED|NEUTRAL|STALE)$/ && $7 != "" && $10 != "" { print $7 "\t" $10 }' <<<"$got" | sort -u)
  answer=$got
}
# after_all <repository>: a job has failed that no listed check depends on, but GitHub lists a job only once those it needs have
# ended, so the required check that will fail with it may still be missing (#934). $answer is judge's "wait" and, under it, a
# "run" line for each unfinished run with a failed job and a "not" line for each required check that isn't listed for it. When the
# workflow's last run that passed had such a check, this one will too, and $answer says so. Otherwise it's the "wait" alone.
apart=$'\n' # workflows with a required check each doesn't have
after_all() {
  local said=${answer%%$'\n'*} lines=${answer#*$'\n'} kind id workflow event failed run check path suite
  while IFS=$'\t' read -r kind id workflow event failed; do
    [ "$kind" = run ] || continue
    suite=""
    while IFS=$'\t' read -r kind run check path; do
      [ "$kind $run" = "not $id" ] && [[ $apart != *$'\n'"$1 $workflow $check"$'\n'* ]] || continue
      if [ -z "$suite" ]; then
        look "repos/$1/actions/workflows/$workflow/runs?status=success&event=$event&per_page=1" '.workflow_runs[0].check_suite_id // empty' && [ -n "$answer" ] || break
        suite=$answer
      fi
      look "repos/$1/check-suites/$suite/check-runs?check_name=$path&per_page=1" '.total_count' || continue
      [ "$answer" != 0 ] || { apart+="$1 $workflow $check"$'\n'; continue; }
      answer="you failed: $failed. Required, in the same run and not reported yet: $check, which may depend on it. To wait for that run anyway: gh ouro-pr watch https://github.com/$1/actions/runs/$id"; return
    done <<<"$lines"
  done <<<"$lines"
  answer=$said
}
# GitHub's own word on pull request $2 of repository $1, for one point. $answer is "good <what>", "you <what>",
# "idle <what>" when nothing is running and it still won't merge, or "wait". "unsure", or "wait, unsure" while something runs, is
# when GitHub hasn't worked out yet whether it can merge, which it does anew each time the base branch moves.
judge() {
  local got id used=""
  if still_refused; then return 1; fi
  if [ -n "$direct" ] && signed_in; then used=$sign_in; fi
  until got=$(question "$1" "$2" "$used"); do
    why=$(tail -n 1 <<<"$got")
    not_signed_in "$got" || { [[ $got != *"rate limit"* ]] || works; return 1; }
    # Renewed a moment ago, perhaps.
    sign_in=""
    [[ -n $used && $got == *"HTTP 401"* ]] && signed_in && [ "$sign_in" != "$used" ] || { refused; return 1; }
    used=$sign_in
  done
  works
  superseded "$1" "$got"; got=$answer
  # A waiting check that needs nobody is still running, and moves on by itself.
  for id in $(awk -F'\t' '$1 == "check" && $4 == "WAITING" { print $7 }' <<<"$got" | sort -u); do
    approvers "repos/$1/actions/runs/$id" || return 1
    [ -n "$answer" ] || got=$(awk -F'\t' -v OFS='\t' -v id="$id" '$1 == "check" && $4 == "WAITING" && $7 == id { $4 = "PENDING" } { print }' <<<"$got")
  done
  # Every page repeats the pull request's own line. The newest run of a check is the one that counts, so sort by time first.
  answer=$(sort -t$'\t' -k1,1r -k2,2 <<<"$got" | awk -F'\t' -v only_checks="$only_checks" -v repo="$1" '
    function add(list, name) { return list == "" ? name : index(", " list ", ", ", " name ", ") ? list : list ", " name }
    $1 == "pull" { state = $2; merge = $3; draft = $4; itself = $5; out = $6; left = $7; hand = $8 }
    $1 == "queue" { queue_reason = $2; queue_strategy = $3; queue_failed = $4 }
    $1 == "check" && $2 != "9" && (began == "" || $2 < began) { began = $2 }
    # Nothing but this stands between --checks and a merge, so a run for a push never stands in for one for the pull request.
    only_checks { $3 = $8 "/" $3; if ($4 == "STALE") $4 = "FAILURE" }
    $1 == "must" { must[$2] = $3 }
    $1 == "check" { how[$3] = $4; required[$3] = $5; name[$3] = $6; run[$3] = $7; event[$3] = $8; suite[$3] = $9; workflow[$3] = $10; }
    END {
      if (only_checks && itself == "auto") itself = "" # whoever asked will merge it
      if (began > left) out = "" # every check began after it left the queue, so an older commit was pushed since
      for (k in how) {
        any = 1
        if (how[k] ~ /^(PENDING|EXPECTED)$/) running++
        else if (how[k] == "WAITING") { held = add(held, name[k]); if (required[k] == "true") gate = add(gate, name[k]) }
        else if (how[k] == "CANCELLED") { if (required[k] == "true") off = add(off, name[k]); else spare = add(spare, name[k]) }
        else if (how[k] !~ /^(SUCCESS|SKIPPED|NEUTRAL|STALE)$/) { if (required[k] == "true" || only_checks) bad = add(bad, name[k]); else { spare = add(spare, name[k]); if (run[k] != "") { lost[run[k]] = add(lost[run[k]], name[k]); of[run[k]] = k } } }
        if (required[k] == "true" && run[k] != "" && how[k] ~ /^(PENDING|EXPECTED|WAITING)$/) due[run[k]] = add(due[run[k]], name[k])
      }
      # A job failed in a run whose required check has yet to report on it, which can take an hour when machines are short.
      for (r in lost) if (r in due) { early = add(early, lost[r]); later = add(later, due[r]); runs = runs " https://github.com/" repo "/actions/runs/" r }
      if (state == "MERGED") print "good merged"
      else if (state == "CLOSED") print "you closed without merging"
      else if (state != "OPEN") print "wait"
      else if (itself == "stuck" && queue_reason == "failed") print (bad != "" || early != "" || merge == "DIRTY" ? "you" : "idle") " in the merge queue, where GitHub calls it UNMERGEABLE: its queue build failed: " queue_failed "." (queue_strategy == "HEADGREEN" ? " In this HEADGREEN queue, it can stay queued and still merge if a build behind it passes, unless the failure is its own." : "") (bad != "" ? " Its own required checks failed: " bad ". Fix those rather than leaving it queued." : "") (early != "" ? " Its own check failed: " early ". Required, in the same run and not reported yet: " later ", which may depend on it. To wait for that run anyway: gh ouro-pr watch" runs : "") (merge == "DIRTY" ? " The pull request also conflicts with its base branch." : "")
      else if (itself == "stuck" && queue_reason == "unknown") print (bad != "" || early != "" || merge == "DIRTY" ? "you" : "idle") " in the merge queue, where GitHub calls it UNMERGEABLE, but the reason is not known." (bad != "" ? " Its own required checks failed: " bad "." : "") (early != "" ? " Its own check failed: " early ". Required, in the same run and not reported yet: " later ", which may depend on it. To wait for that run anyway: gh ouro-pr watch" runs : "") (merge == "DIRTY" ? " The pull request also conflicts with its base branch." : "")
      else if (merge == "DIRTY") print "you conflicts with its base branch"
      else if (bad != "") print "you failed: " bad
      else if (out != "") print "you taken out of the merge queue (" out "): read its queue run before you queue it again"
      else if (early != "") print "you failed: " early ". Required, in the same run and not reported yet: " later ", which may depend on it. To wait for that run anyway: gh ouro-pr watch" runs
      # It may only be waiting for one ahead of it to leave, so this is told once a later look agrees.
      else if (itself == "stuck") print "idle in the merge queue, where GitHub calls it UNMERGEABLE: it conflicts with its base branch or with one ahead of it. To see which commit: gh ouro-pr status"
      else if (running || itself == "queued") {
        print (merge == "UNKNOWN" ? "wait, unsure" : "wait")
        for (r in lost) {
          k = of[r]; if (suite[k] == "" || suite[k] == "COMPLETED") continue
          print "run\t" r "\t" workflow[k] "\t" event[k] "\t" lost[r]
          # One listed only for an earlier run of the same workflow is still to come in this one.
          for (m in must) { there = 0; for (j in name) if (name[j] == m && (run[j] == r || workflow[j] != workflow[k])) there = 1; if (!there) print "not\t" r "\t" m "\t" must[m] }
        }
      }
      else if (off != "") print "idle cancelled, and nothing is running again: " off
      else if (held != "" && itself == "") print "idle waits for somebody to approve its deployment: " held
      else if (draft == "true") print "idle a draft, and nothing is running"
      # The keeper updates one at a time, the one that lands next. Updating this one early only restarts its checks (ourostack/ouro-md#433).
      else if (merge == "BEHIND" && itself == "auto" && hand != "by hand" && tolower(repo) ~ /^ourostack\//) {
        if (hand != "") print "idle behind its base branch, and others land first until its review and comments are answered"
        else if (gate != "") print "idle behind its base branch, and others land first until somebody approves its deployment: " gate
        else print "wait"
      }
      else if (merge == "BEHIND") print "idle behind its base branch, which has to be merged into it first"
      else if (merge == "BLOCKED") print "idle blocked with nothing running: it needs a review, an answer to a comment, or a required check that has not reported" (held == "" ? "" : ". Waiting for somebody to approve: " held) (spare == "" ? "" : ". Failed or cancelled, though not required: " spare)
      else if (merge == "UNKNOWN") print "unsure"
      else if (itself != "") print "wait"
      else if (spare != "") print "idle failed or cancelled, though not required: " spare
      else if (only_checks) print (any ? "good its checks passed" : "idle no checks to wait for")
      else print "idle ready, with nothing set to merge it: gh ouro-pr merge"
    }')
  case $answer in *$'\nrun\t'*$'\nnot\t'*) after_all "$1" ;; *) answer=${answer%%$'\n'*} ;; esac
}

# told_the_same <i>: the shared answer is still the one that was settled last. settled <i>: it is now. GitHub forgets the merge state whenever the
# base branch moves, which is no news.
told_the_same() { [ -n "${told[$1]:-}" ] && [ "${told[$1]/|UNKNOWN|/|${merges[$1]}|}" = "${told_last[$1]}" ]; }
settled() { told_last[$1]=${told[$1]:-}; told_last[$1]=${told_last[$1]/|UNKNOWN|/|${merges[$1]}|}; }
# conclude <i>: makes $news of what judge said.
conclude() {
  local i=$1
  settled "$i"
  [[ $answer != *unsure ]] || told_last[i]="" # that settled nothing
  told_at[i]=${turns[$i]}
  case $answer in
    # The next check may start a minute after the last one ends, so the two that agree are never closer than two usual ones.
    idle*)
      if [ "${idle[$i]}" != "$answer" ]; then idle[i]=$answer idle_at[i]=$((turns[i] + ${extra:-0}))
      elif [ $((turns[i] - idle_at[i])) -ge "$checks_every" ]; then
        news="you ${answer#idle }"
        if [ "$answer" = "idle no checks to wait for" ]; then
          # This is a second empty rollup at a later poll; the merge caller still verifies workflows and required checks.
          if [ -n "$merge_checks" ]; then news="empty no checks reported"; else news="good has no checks to wait for"; fi
        fi
      fi ;;
    wait*) idle[i]="" ;;
    unsure) ;;
    *) news=$answer ;;
  esac
}
# refused_look <i>: REST wouldn't answer. GraphQL's allowance is counted apart, so ask that, at once and then every few looks. A wait's
# first look also asks when the shared answer has moved.
refused_look() {
  local i=$1 reason=$why
  if [[ $why != *"HTTP 404"* ]] && ! not_signed_in "$why" && { [ $((refused[i] % quiet_every)) -eq 0 ] || { [ "$turn" -eq 0 ] && ! told_the_same "$i"; }; } && judge "${repos[$i]}" "${numbers[$i]}"; then conclude "$i"; fi
  refused[i]=$((refused[i] + 1)) why=$reason
  return 1
}
# all_well <i>: checks run and none has stopped, so there's nothing to judge. What was judged before that no longer stands: when the same
# counts come back, another check may have failed.
all_well() { seen[$1]="" idle[$1]="" told_at[$1]=${turns[$1]}; }
# glance <i>: what the shared answer says of pull request i, judged when it changed and there's something to decide.
glance() {
  local i=$1 state merge head draft itself out stopped running known
  IFS='|' read -r state merge head draft itself out stopped running <<<"${told[$i]}"
  list_seen[i]="" # after this, the REST list has to look at the pull request itself first
  if [ "$state" = MERGED ]; then news="good merged"; return 0; fi # closed is judged, since it may have been opened again
  if [ "$head" != "${heads[$i]}" ]; then heads[i]=$head merges[i]="" told_seen[i]="" idle[i]=""; fi
  # GitHub forgets it whenever the base branch moves, and works it out again. That's no news.
  if [ "$merge" = UNKNOWN ] && [ -n "${merges[$i]}" ]; then merge=${merges[$i]}; else merges[i]=$merge; fi
  known="$state $merge $draft $itself $out $stopped $running"
  if [ "$state$stopped$running" = OPEN0true ] && [ "$merge" != DIRTY ] && [ -z "$out" ] && [ "$itself" != stuck ]; then all_well "$i"; settled "$i"; told_seen[i]=$known; return 0; fi
  if told_the_same "$i"; then told_seen[i]=$known; fi # the first look judged by it
  if [ "$known" = "${told_seen[$i]}" ]; then
    if [ -n "${idle[$i]}" ] && [ "$merge" != UNKNOWN ]; then [ $((turns[i] - idle_at[i])) -ge "$checks_every" ] || return 0
    else [ $((turns[i] - told_at[i])) -ge "$sure_every" ] || return 0; fi
  fi
  judge "${repos[$i]}" "${numbers[$i]}" || return 1
  # Then it's judged again as soon as the shared answer has a merge state, whichever it is.
  if [[ $answer == *unsure ]]; then merge=UNKNOWN merges[i]=""; fi
  told_seen[i]="$state $merge $draft $itself $out $stopped $running"
  conclude "$i"
}
# attend <i>: whether a pull request that's only listened to is still open.
attend() {
  local i=$1 state merged
  if [ "$turn" -gt 0 ]; then
    case ${told[$i]:-} in OPEN*) return 0 ;; '') [ $((turns[i] % checks_every)) -eq 1 ] || return 0 ;; esac
  fi
  look "repos/${repos[$i]}/pulls/${numbers[$i]}" '[.state, (.merged | tostring), (.mergeable_state // "unknown"), .head.sha, (.auto_merge != null | tostring)] | join("|")' || return 1
  IFS='|' read -r state merged _ <<<"$answer"
  if [ "$merged" = true ]; then news="good merged"; elif [ "$state" = closed ]; then news="you closed without merging"; fi
}
# These set $news when there's something to say: "good <what>" ends the wait on it, "you <what>" needs whoever asked.
pull() {
  local i=$1 repo=${repos[$1]} number=${numbers[$1]} state merged mergeable head known due=""
  # The first look is always its own, which finds one that isn't there, and what has happened since the shared answer.
  if [ -n "${told[$i]:-}" ] && [ "$turn" -gt 0 ]; then glance "$i"; return; fi
  if [ "$turn" -eq 0 ] || [ "${looks[$i]}" -le "$checks_every" ] || [ -n "${idle[$i]}" ] ||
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
  [ "$turn" -eq 0 ] || [ $((looks[i] % checks_every)) -eq 0 ] || [ $((looks[i] % quiet_every)) -eq 0 ] || return 0
  checks "$repo" "$head" || { refused_look "$i"; return; }
  known+=" $answer$which"
  # Judge what changed, what was idle last time, and now and then anyway, since a queue moves without a sign here. While all
  # is well and something still runs, only now and then. On a first look, the shared answer is the sign, so that comes
  # no sooner than for a wait that goes by the shared answer throughout.
  if [ "$turn" -eq 0 ] && [ -n "${told[$i]:-}" ]; then [ $((turns[i] - told_at[i])) -lt "$sure_every" ] || due=1
  elif [ "${looks[$i]}" -ne 0 ] && [ $((looks[i] % quiet_every)) -eq 0 ]; then due=1; fi
  if [ -z "$due" ] || [ -n "$extra" ]; then
    if [ "${answer%% *}" = 0 ] && [ "${answer##* }" != 0 ] && [ "$mergeable" != dirty ]; then
      all_well "$i"
      if ! told_the_same "$i" || [[ ${told[$i]} != *"|0|true" ]]; then told_seen[i]="" told_last[i]=""; fi
      return 0
    fi
    # An earlier wait's judgement isn't trusted unless the shared answer shows that nothing moved in a queue since.
    if [ "$known" = "${seen[$i]}" ] && { [ -z "${idle[$i]}" ] || [ -n "$extra" ]; } && { [ "$turn" -gt 0 ] || told_the_same "$i"; }; then return 0; fi
  fi
  judge "$repo" "$number" || return 1
  seen[i]=$known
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

# hear: looks for what somebody has said on the pull requests since $heard_until, and says it. Sets $told_of when there was anything.
# $heard_until stays the same for the whole wait, so an unchanged answer is free here too, and what a refused look missed is found by
# the next one. What's still unread when the wait ends is said, because the next one starts from now ($next_from).
# One that's still open stays heard, whatever else has ended on it.
# An edit isn't new words. A line comment drafted before then is new when its review was sent since, so the reviews are read first: every
# line comment belongs to one. A review without words is an approval or the envelope of line comments. The drain's status notes and the
# merge keeper's restarts, each marked on a line of its own, ask nothing of anyone; a quoted marker is somebody's answer.
# How a comment begins goes on the same line, in quotes that its words can't close, so they can't pass for something this says. It is cut before anything else,
# since cleaning a long one takes many seconds. Every kind of space becomes one, and characters that hide or reorder text go: jq and the
# one in gh don't agree on those by name. Notes that GitHub hides are shown as they are written: a rule for leaving them out can leave out words
# that somebody sees, such as those after a note's mark in a code block.
begins='def begins: sub("^\\s+"; "") | (length > 1500) as $cut | .[0:1500] | explode | map(if . <= 32 or (. >= 127 and . <= 160) or . == 5760 or (. >= 8192 and . <= 8202) or . == 8232 or . == 8233 or . == 8239 or . == 8287 or . == 12288 then 32
      elif . == 173 or . == 847 or . == 1564 or . == 4447 or . == 4448 or . == 6068 or . == 6069 or . == 6158 or (. >= 8203 and . <= 8207) or (. >= 8234 and . <= 8238) or (. >= 8288 and . <= 8303) or . == 10240 or . == 12644 or . == 65279 or . == 65440 or (. >= 65529 and . <= 65531) or (. >= 119155 and . <= 119162) or (. >= 917504 and . <= 921599) then empty else . end) | implode
  | gsub("  +"; " ") | ltrimstr(" ") | rtrimstr(" ") | if . == "" and ($cut | not) then "" else (if length > 300 then .[0:300] + "..." elif $cut then . + "..." else . end
      | split("\\") | join("\\\\") | split("\"") | join("\\\"") | "\"\(.)\"") end;'
# "hear opening" is the read before the first look. What the first whole read finds up to $there_until may have been there already, such as
# what whoever waits has just posted, so it's named and doesn't end the wait. One that turns up later does, though it's from that time too.
# The opening read tells of nothing else, so the next wait still starts from where this one did.
told_of="" deaf="" next_from=$heard_until unread=() apps="" ahead="" there=" " there_until="" opened=()
hear() {
  local i now="" kind page count at who what words whole new approval bot review sent when older named=""
  told_of="" deaf="" unread=()
  for i in "${!kinds[@]}"; do
    [ "${kinds[$i]}" = pull ] && [ -z "${left_out[$i]}" ] || continue
    whole=1 sent=" " approval=false; [ -z "${approves[$i]}" ] || approval=true
    for kind in "issues/${numbers[$i]}/comments?since=$heard_until&" "pulls/${numbers[$i]}/reviews?" "pulls/${numbers[$i]}/comments?since=$heard_until&"; do
      page=1
      while :; do
        look "repos/${repos[$i]}/${kind}per_page=100&page=$page" "$begins"' length, (.[] | (.submitted_at // .created_at // "") as $at | (.body // "") as $words
          | (.user.type == "Bot" or ((.user.login // "") | endswith("[bot]"))) as $bot
          | (if .submitted_at and $at >= "'"$heard_until"'" then "sent|\($at)|||\(.id // "")" else empty end),
          (select([(if .pull_request_review_id then "'"$(tr '[:upper:]' '[:lower:]' <<<"${repos[$i]}")"'#pullrequestreview-\(.pull_request_review_id)" else empty end), (if $bot then (.user.login | rtrimstr("[bot]") | ascii_downcase) else empty end), (.html_url // "" | ascii_downcase | sub("^https://github.com/(?<r>[^/]+/[^/]+)/[^#]*#"; "\(.r)#"))] | any(IN('"$skipped"')) | not)
          | select(($at >= "'"$heard_until"'" or .pull_request_review_id) and ($words != "" or ('"$approval"' and .state == "APPROVED")) and ($words | test("(^|\n)[ \t]*<!-- (ouro-drain-status|ourostack:rearm-merges:restarted:[^ ]*) -->[ \t\r]*(\n|$)") | not))
          | [(if $at >= "'"$heard_until"'" then $at else .updated_at end), (.user.login // "somebody"), (if $bot then "bot" else "" end), (.pull_request_review_id // "" | tostring), .html_url, (if $at >= "'"$heard_until"'" then "" else "older" end),
            ($words | begins)] | join("|")))' || { whole="" deaf=${why:-no answer from gh}; break; }
        [ -n "$now" ] || { github_time; now=$at; }
        count=${answer%%$'\n'*} new=${answer#"$count"}
        while IFS='|' read -r at who bot review what older words; do
          [ -n "$what" ] || continue
          if [ "$at" = sent ]; then sent+="$what@$who "; continue; fi
          when=$at
          # A line comment counts from when its review was sent. A review that wasn't there yet was sent during this pass.
          if [ -n "$review" ]; then
            if [[ $sent == *" $review@"* ]]; then when=${sent#*" $review@"} when=${when%% *}; elif [ -n "$older" ]; then continue; else when=$now; fi
          fi
          [[ $there != *" $what "* ]] || continue
          if [ -z "${opened[$i]:-}" ] && [[ ! $when > $there_until ]]; then
            there+="$what " skips+=" --skip $what" named=1
            say "$(link "$i") $who wrote at $at, just as this began, so it doesn't end the wait: $what${words:+ It begins: $words}"
            continue
          fi
          [ "${1:-}" != opening ] || continue
          told_of=1; [ -z "$bot" ] || [[ $apps == *" $who "* ]] || apps+=" $who "
          # One written since this pass began would end the next wait too, which starts from there.
          [[ $when < $now ]] || ahead+=" --skip $what"
          say "$(link "$i") $who wrote at $at: $what${words:+ It begins: $words}"
        done <<<"$new"
        [ "$count" = 100 ] || break
        page=$((page + 1))
      done
    done
    if [ -z "$whole" ]; then unread+=("$i"); continue; fi
    opened[i]=1; [ -z "${gone[$i]}" ] || left_out[i]=1
  done
  # The time said at the start would bring them back.
  [ -z "$named" ] || [ -n "$told_of" ] || say "if this is stopped before it says how to go on, give the next one --since $heard_until$skips"
  [ "${1:-}" != opening ] || return 0
  if [ -n "$deaf" ] && [ -z "$told_of" ]; then next_from=$heard_until; else next_from=${now:-$heard_until}; fi
}
# github_time: GitHub's own clock at the last look, in $at, or this machine's where the answer didn't say.
github_time() {
  local day month year time before
  read -r _ day month year time _ <<<"$dated"
  before=JanFebMarAprMayJunJulAugSepOctNovDec before=${before%%"${month:-none}"*}
  printf -v at '%s-%02d-%sT%sZ' "$year" $((${#before} / 3 + 1)) "$day" "$time"
  [[ $at =~ $a_time ]] || at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
}
# seconds <time>: a time as GitHub writes it, in seconds since 1970, in $since_1970. written <those>: the other way round, in $at.
seconds() {
  local year=$((10#${1:0:4})) month=$((10#${1:5:2}))
  [ "$month" -gt 2 ] || { year=$((year - 1)); month=$((month + 12)); }
  since_1970=$((((365 * year + year / 4 - year / 100 + year / 400 + (153 * month - 457) / 5 + 10#${1:8:2} - 719469) * 24 + 10#${1:11:2}) * 3600 + 10#${1:14:2} * 60 + 10#${1:17:2}))
}
written() { at=$(date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ); }
# The wait listens from before it began, so that it misses nothing, and GitHub's clock, which dates the words, says when that was. It's asked for
# before anything is looked at, since a first look can take a while. That address isn't counted. GitHub's clock when this began is only known to
# lie between $low and $high: by how much the clocks can differ, given this one's before and after the answer. How long it took to get to ask
# makes no difference. After a slow answer those are far apart, so words up to $high are only named when this machine's clock can't be right.
start_hearing() {
  local asked answered low high until early=$((from - 2)) reason
  asked=$(date +%s)
  look rate_limit empty || dated=""
  answered=$(date +%s); github_time; seconds "$at"
  low=$((from + since_1970 - answered - 1)) high=$((from + since_1970 - asked + 1))
  until=$high
  if [ $((answered - asked)) -gt 1 ] && [ "$from" -ge "$low" ] && [ "$from" -le "$high" ] && [ "$until" -gt $((from + 2)) ]; then until=$((from + 2)); fi
  if [ "$from" -gt "$high" ] || [ "$low" -gt $((from + 3)) ]; then reason="this machine's clock differs from GitHub's"
  else reason="GitHub was slow to say what time it is there"; fi
  if [ "$low" -lt "$early" ] || [ "$low" -gt $((from + 3)) ]; then
    early=$low; written "$early"; say "$reason, so to miss nothing, give the next one --since $at instead"
  fi
  from_now=""; written "$until"; there_until=$at
  written "$early"; heard_until=$at next_from=$at
  hear opening
}
# go_on [all]: what's left unread, and the command for the next wait, which misses nothing said in between. One that's still open though
# the wait on it has ended is only listened to from then on, or it would end every next wait at once. With "all", nothing is left to wait for.
go_on() {
  local i flags="" links="" listens="" since="" mended="" others=""
  [ -n "$heard_until" ] || return 0
  for i in ${unread[@]+"${unread[@]}"}; do say "$(link "$i") couldn't be read for new comments ($deaf). Read those since $heard_until yourself."; done
  for i in "${!kinds[@]}"; do
    [ -z "${held[$i]}" ] || say "$(link "$i") would end the next wait at once, so it's left out. Once somebody has approved it: gh ouro-pr watch $(link "$i")"
    [ -z "${gone[$i]}" ] || continue
    [ -n "${finished[$i]}${hears[$i]}" ] || links+=" $(link "$i")"
    [ -z "${finished[$i]}${hears[$i]}${approves[$i]}" ] || listens+=" --hear $(link "$i")"
    [ -z "${finished[$i]}" ] || [ -n "${hears[$i]}" ] || mended+=" $(link "$i")"
    [ -z "${hears[$i]}${approves[$i]}" ] || others+=" --hear $(link "$i")"
    [ "${kinds[$i]}" = run ] || since=" --since $next_from$skips$ahead"
  done
  [ -n "$links$listens" ] || return 0
  [ -n "$any" ] || flags+=" --all"
  [ -z "$only_checks" ] || flags+=" --checks"
  [ -z "$minutes" ] || flags+=" --for $minutes"
  if [ "${1:-}" = all ]; then say "nothing is left to wait for. To only listen for more words: gh ouro-pr watch$listens$flags$since"
  else say "to go on waiting: gh ouro-pr watch$links$listens$flags$since"; fi
  [ -z "$listens" ] || say "--hear only listens, and says nothing of the checks there: once you've changed one that has --hear, name it without that, and its checks count again${mended:+: gh ouro-pr watch$links$mended$others$flags$since}"
  [[ $mended != *" "*" "* ]] || say "in that command, put --hear before each one you haven't changed, or it ends the wait again"
  [ -z "$told_of" ] || say "if you answer first, add --skip <the link of your answer>, one for each, or it ends the wait"
  for i in $apps; do say "if all $i posts is a status on a timer, add --skip ${i%"[bot]"}"; done
}

# resumed: in again, the options with which another process goes on from here, and in finished_with and words_only what those can't say.
resumed() {
  local i
  again=() finished_with="" words_only=""
  for i in "${!kinds[@]}"; do
    [ -n "${finished[$i]}${hears[$i]}" ] || again+=("$(link "$i")")
    if [ -z "${finished[$i]}${hears[$i]}${approves[$i]}" ]; then :
    elif [ -n "$heard_until" ] && [ "${kinds[$i]}" = pull ] && [ -z "${left_out[$i]}" ]; then
      again+=(--hear "$(link "$i")")
      [ -z "${finished[$i]}" ] || finished_with+=" pull/${repos[$i]}/${numbers[$i]}"
      [ -n "${approves[$i]}" ] || words_only+=" pull/${repos[$i]}/${numbers[$i]}"
    fi
  done
  [ -z "$minutes" ] || again+=(--for "$minutes")
  if [ -n "$any" ]; then again+=(--any); else again+=(--all); fi
  # shellcheck disable=SC2086,SC2206 # flags and words that --skip has checked, without spaces or patterns
  [ -z "$heard_until" ] || again+=(--since "$heard_until" $skips)
  if [ -n "$merge_checks" ]; then again+=(--merge-checks); elif [ -n "$only_checks" ]; then again+=(--checks); fi
}
# renew: goes on as main's watch.sh when that's another one than this, about half an hour after the change. The process stays the same,
# so whoever waits for it notices nothing. Only the text ouro-pr.sh fetched does this; a clone's own file stays what it is. The raw
# address costs no API call. Whatever is wrong with what came, this one goes on.
this_text=${BASH_EXECUTION_STRING:-} renew_every=${OURO_WATCH_RENEW_SECONDS:-1800}
# Not all of them at once, and not in the first ten minutes: the raw address can serve the text from before a change for five.
renew_at=$((renew_every / 3 + RANDOM % (renew_every * 2 / 3 + 1)))
shopt -s execfail
renew() {
  local new i again finished_with words_only
  [ -n "$this_text" ] && [ "$SECONDS" -ge "$renew_at" ] && [ -n "$had_answer" ] || return 0 # the new one takes it that this one had answers
  # What was last said on one that has just merged or closed is read first.
  for i in "${!kinds[@]}"; do [ -z "$heard_until" ] || [ "${kinds[$i]}" = run ] || [ -z "${gone[$i]}" ] || [ -n "${left_out[$i]}" ] || return 0; done
  renew_at=$((SECONDS + renew_every))
  new=$(curl -q -fsSL --proto =https --connect-timeout 20 --max-time 30 https://raw.githubusercontent.com/ourostack/.github/main/tools/ouro-pr/watch.sh 2>/dev/null) || return 0
  [ "$new" != "$this_text" ] && [[ $new == '#!/usr/bin/env bash'$'\n# gh ouro-pr watch'*$'\nrenew() {'* ]] && bash -n <<<"$new" 2>/dev/null || return 0
  resumed
  rm -rf "$heard" ${registered:+"$registered"} # exec leaves the trap out
  registered=""
  OURO_WATCH_DONE=$finished_with OURO_WATCH_WORDS_ONLY=$words_only OURO_WATCH_SO_FAR=$((SECONDS - started)) OURO_WATCH_AGENT=$agent exec bash -c "$new" watch "${again[@]}"
  unset OURO_WATCH_SO_FAR OURO_WATCH_AGENT OURO_WATCH_DONE OURO_WATCH_WORDS_ONLY; mkdir -m 700 "$heard" 2>/dev/null
  traps # it couldn't, so this one goes on, and macOS's bash has dropped them
}

# When an agent goes, what it had running in the background goes on under launchd: a tenth of the waits on one Mac did (#901).
# A wait ends with its agent only when nobody can hear the answer and no other work is cut off. What comes after a wait in the
# foreground never runs then: nothing told it that the wait was over. So all of this has to be true:
# - The agent that started it has gone. That's the nearest claude or copilot above it, whatever variables it was given: a claude can
#   be started from a Copilot that lives on.
# - Only shells and gh are above it, and those run nothing else but the filters it prints into: a tail, head, cat or grep. With
#   anything else there, it may have been put in the background with &, before work that has to be finished.
# - What it, those shells and those filters print goes to a pipe that nobody reads or to the file Claude Code gives a background
#   task. A file, /dev/null, tee, a loop that reads it or a shell that keeps it in a variable can use it.
# - It wasn't started with nohup, and it isn't a merge's own, which acts on the answer itself.
# Only macOS's lsof shows a pipe's other end, so elsewhere a wait with a pipe goes on. Whatever can't be told, it goes on too.
#
# agent is its number and name. It's looked for once, as this starts, since each look has to stay cheap (#845).
agent=${OURO_WATCH_AGENT:-} passes=0 check_at=$quiet_every above=()
find_agent() {
  local pid=$$ parent name
  [ -z "$agent$merge_checks" ] && [ -n "${COPILOT_CLI:-}${CLAUDECODE:-}" ] || return 0
  while [ "$pid" -gt 1 ] && read -r parent name <<<"$(ps -o ppid=,comm= -p "$pid" 2>/dev/null)" && [ -n "$name" ]; do
    case ${name##*/} in claude|copilot) agent="$pid ${name##*/}"; return ;; esac
    pid=$parent
  done
  # Its shell has ended already, or an older watch.sh became this one after the agent had gone. Copilot names itself.
  [ -n "${CLAUDECODE:-}" ] || [ -z "${COPILOT_LOADER_PID:-}" ] || agent="$COPILOT_LOADER_PID copilot"
}
# around: the shells and gh above this, on a second line what else those run, and on a third every filter that this may print into,
# which has no shell above it once that has ended. False when it can't be one that was left behind.
around() {
  ps -axo pid=,ppid=,comm= 2>/dev/null | awk -v me=$$ '
    { pid = $1; up[pid] = $2; sub(/^ *[0-9]+ +[0-9]+ +/, ""); sub(/^.*\//, ""); sub(/^-/, ""); sub(/ +$/, ""); name[pid] = $0 }
    function top(p) { return p + 0 <= 1 || name[p] ~ /^(launchd|systemd|init)$/ }
    END {
      if (!(me in up)) exit 1
      for (p = up[me]; !top(p) && name[p] ~ /^(sh|bash|dash|zsh|gh)$/; p = up[p]) { shells = shells " " p; above[p] = 1 }
      if (!top(p)) exit 1
      for (p in up) if (p != me && !(p in above)) {
        filter = name[p] ~ /^(tail|head|cat|grep)$/
        if (up[p] in above) { if (!filter) exit 1; beside = beside " " p }
        if (filter && ((up[p] in above) || top(up[p]))) filters = filters " " p
      }
      print shells; print beside; print filters "."
    }'
}
# unheard <the agent's name> <what around said>: true when this prints only to nobody, straight or through filters, those shells
# do too, and they run nothing but those filters.
unheard() {
  local shells beside filters list
  { IFS= read -r shells; IFS= read -r beside; IFS= read -r filters; } <<<"$2"; filters=${filters%.}
  # shellcheck disable=SC2086 # process numbers
  printf -v list '%s,' $$ $shells $filters
  PATH=$PATH:/usr/sbin lsof -a -p "${list%,}" -d 0,1 -Fpftdn 2>/dev/null | awk -v agent="$1" -v me=$$ -v shells="$shells" -v beside="$beside" -v filters="$filters " '
    { value = substr($0, 2) }
    /^p/ { pid = value }
    /^f/ { fd = value; type = device = "" }
    /^t/ { type = value }
    /^d/ { device = value }
    /^n/ && fd == "0" && type == "PIPE" && index(filters, " " pid " ") { reader["->" device] = pid }
    /^n/ && fd == "1" {
      if (type == "PIPE") to[pid] = value
      else if (type == "REG" && agent == "claude" && value ~ /\/claude-.*\/tasks\/[^\/]*\.output$/) to[pid] = ""
    }
    END {
      for (p = me; (p in to) && to[p] != ""; p = next_one) {
        if (!(to[p] in reader)) exit 1
        next_one = reader[to[p]]
        if (next_one in fed) exit 1
        fed[next_one] = 1
      }
      if (!(p in to)) exit 1
      count = split(shells, each, " ")
      for (i = 1; i <= count; i++) {
        p = each[i]
        if (!(p in to)) exit 1
        if (to[p] != "" && (!(to[p] in reader) || !(reader[to[p]] in fed))) exit 1
      }
      count = split(beside, each, " ")
      for (i = 1; i <= count; i++) if (!(each[i] in fed)) exit 1
    }'
}
left_behind() {
  local pid name now seen again
  passes=$((passes + 1))
  [ -n "$agent" ] && [ "$passes" -ge "$check_at" ] || return 1
  check_at=$((passes + quiet_every))
  read -r pid name <<<"$agent"
  if kill -0 "$pid" 2>/dev/null; then # and it isn't another program that has its number by now
    now=$(ps -o comm= -p "$pid" 2>/dev/null); now=${now##*/}
    [ -n "$now" ] && [ "${now%% *}" != "$name" ] || return 1
  fi
  seen=$(around) || return 1
  unheard "$name" "$seen" || return 1
  [ "$(perl -e 'print $SIG{HUP} // "heard"' 2>/dev/null)" = heard ] || return 1
  again=$(around) && [ "${again%$'\n'*}" = "${seen%$'\n'*}" ] || return 1 # between two of its commands, a shell has nothing beside this for a moment
  read -ra above <<<"${seen%%$'\n'*}"
}
# Ends the shells above gh first, so that none takes this for the wait's answer and goes on to its next command. The alias's own,
# below gh, still has its file to remove.
leave() {
  local i pid name
  trap '' PIPE
  for ((i = ${#above[@]} - 1; i >= 0; i--)); do
    pid=${above[$i]} name=$(ps -o comm= -p "${above[$i]}" 2>/dev/null)
    [ "${name##*/}" != gh ] || break
    kill "$pid" 2>/dev/null
  done
  say "the agent that started this has gone, so it ends." 2>/dev/null
  exit 5
}

# hand_over: once this has waited ten minutes, a keeper on this machine may go on with it outside the agent's session, and send the answer there as a message.
# An agent with something in the background is never idle, so whatever would stop it to save memory can't. What the keeper is, and which waits it
# takes, is the machine's own affair: without that file, or when it says no, this goes on. It gets this process's number, and the options and OURO_WATCH_
# settings to go on with, and what it prints is for the agent. It's asked once.
keeper=$HOME/.config/ouro-pr/keep-watch keep_after=${OURO_WATCH_KEEP_SECONDS:-600}
hand_over() {
  local i again finished_with words_only told
  [ -n "$keep_after" ] && [ -z "$minutes$merge_checks" ] && [ $((SECONDS - started)) -ge "$keep_after" ] && [ -n "$had_answer" ] || return 0
  # What was last said on one that has just merged or closed is read first.
  for i in "${!kinds[@]}"; do [ -z "$heard_until" ] || [ "${kinds[$i]}" = run ] || [ -z "${gone[$i]}" ] || [ -n "${left_out[$i]}" ] || return 0; done
  keep_after=""
  [ -x "$keeper" ] || return 0
  resumed
  told=$(OURO_WATCH_DONE=$finished_with OURO_WATCH_WORDS_ONLY=$words_only OURO_WATCH_SO_FAR=$((SECONDS - started)) "$keeper" --take $$ -- "${again[@]}" 2>/dev/null </dev/null) || return 0
  say "$told"
  exit 6
}

refusal="gh isn't signed in here, or its sign-in was refused"
started=$SECONDS blind="" turn=0 need=0 from=""
# Said before anything is asked, so that one that's stopped at any moment has said from when to listen again.
[ -z "$from_now" ] || { from=$(date +%s); written $((from - 2)); }
case ${OURO_WATCH_SO_FAR:-} in
  ''|*[!0-9]*) say "watching ${#kinds[@]}${from:+, and listening from $at}. Nothing more is printed until one ends or needs you.${from:+ If this is stopped before it says how to go on, give the next one --since $at}" ;;
  *) started=$((SECONDS - OURO_WATCH_SO_FAR)) ;; # an older one became this one
esac
unset OURO_WATCH_SO_FAR OURO_WATCH_AGENT
find_agent
[ -z "$from_now" ] || start_hearing
# A wait that names only --hear lasts as long as there's one to listen to. Otherwise those don't hold it up, and none of them is its success.
named=""
for i in "${!kinds[@]}"; do [ -n "${hears[$i]}" ] || named=1; done
recall_all
while :; do
  need=0 failed="" left=0 listened=0 success=0 unseen=""
  for i in "${!kinds[@]}"; do
    [ -z "${finished[$i]}" ] || continue
    news="" extra=""
    [ "$turn" -gt 0 ] || [ -z "${soon[$i]}" ] || extra=1
    [ -n "$extra" ] || { turns[i]=$((turns[i] + 1)) counted[i]=$((began + SECONDS)); }
    look_at=${kinds[$i]}; [ -z "${hears[$i]}" ] || look_at=attend
    if ! "$look_at" "$i"; then
      case $why in
        *"HTTP 404"*) news="you isn't there, or this sign-in can't see it" ;;
        *)
          unseen=${why:-no answer from gh}
          # Somebody who has just started it can sign in and start it again. One that has been looking fine goes on by itself, unless
          # its sign-in came from the environment, where no other one can reach it.
          if not_signed_in "$why" && { [ -z "$had_answer" ] || [ -n "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]; }; then echo "watch: $refusal" >&2; go_on; exit 2; fi ;;
      esac
    else [ -n "$extra" ] || looks[i]=$((looks[i] + 1)); fi
    case ${kinds[$i]}:$news in "run:you waits"*) held[i]=1 ;; esac
    case ${kinds[$i]}:$news in run:good*|run:you*|"pull:good merged"|"pull:you closed"*|"pull:you isn't there"*) gone[i]=1 ;; esac
    if [ -n "$news" ] && [ -d "$memory" ]; then item_name "$i"; rm -f "$memory/$name@"*; fi
    [ -z "$heard_until$from_now" ] || news=${news/To wait for that run anyway: gh ouro-pr watch/To wait for that run anyway, add it to the command below:}
    case $news in
      good*) finished[i]=1; [ -n "$named" ] && [ -n "${hears[$i]}" ] || success=1; say "$(link "$i") ${news#good }" ;;
      empty*) say "$(link "$i") ${news#empty }"; exit 3 ;;
      you*) finished[i]=1; need=1; [ -n "$named" ] && [ -n "${hears[$i]}" ] || failed=1; say "$(link "$i") ${news#you }" ;;
      *) if [ -n "${hears[$i]}" ]; then listened=$((listened + 1)); else left=$((left + 1)); fi ;;
    esac
  done
  remember
  [ -n "$named" ] || left=$listened
  turn=$((turn + 1)) told_of="" over=""
  [ -z "$minutes" ] || [ $((SECONDS - started)) -lt $((minutes * 60)) ] || over=1
  # Every few looks, and always before it ends, so that whoever comes back knows of everything said so far.
  if [ -n "$heard_until" ] && { [ $((turn % checks_every)) -eq 1 ] || [ "$need$success$over" != 00 ] || [ "$left" = 0 ]; }; then hear; fi
  unseen=${unseen:-$deaf}
  # A refused look hasn't looked at anything, so it's said, once, and the wait goes on. A refused sign-in is said after another reason too,
  # because somebody may have to do something about it.
  tell=""
  if not_signed_in "$unseen"; then unseen="$refusal. This goes on by itself once that works"; [ "$blind" = refused ] || tell=refused; fi
  if [ -n "$unseen" ] && { [ -z "$blind" ] || [ -n "$tell" ]; } && [ "$left" -gt 0 ]; then say "couldn't look, and will keep trying: $unseen"; blind=${tell:-1}
  elif [ -z "$unseen" ] && [ -n "$blind" ]; then say "looking again."; blind=""; fi
  if [ "$need" = 1 ] || [ -n "$told_of" ]; then
    for i in "${!kinds[@]}"; do [ -n "${finished[$i]}" ] || say "$(link "$i") still going"; done
    # Words, or one only listened to that closed, are news as the last one passes, and leave nothing to wait for.
    if [ "$failed$left" = 0 ]; then go_on all; else go_on; fi
    exit 1
  fi
  if [ "$any" = 1 ] && [ "$success" = 1 ]; then
    rest=()
    for i in "${!kinds[@]}"; do [ -n "${finished[$i]}" ] || rest+=("$(link "$i")"); done
    if [ "$left" = 0 ]; then go_on all
    elif [ -n "$heard_until" ]; then go_on
    elif [ "${#rest[@]}" -gt 0 ]; then
      printf -v rest_command '%s ' "${rest[@]}"
      say "to watch the rest: gh ouro-pr watch ${rest_command% }${only_checks:+ --checks}${minutes:+ --for $minutes}"
    fi
    exit 0
  fi
  [ "$left" -gt 0 ] || { go_on all; exit 0; }
  if [ -n "$over" ]; then
    last="still going after $minutes minutes"; [ -z "$unseen" ] || last+=", as far as could be seen: the last look was refused"
    for i in "${!kinds[@]}"; do [ -n "${finished[$i]}" ] || say "$(link "$i") $last"; done
    next_from=$heard_until # nothing was said since, so the next one reads from the same time, and hears "unchanged"
    go_on
    exit 4
  fi
  sleep "$every" >/dev/null 2>&1 & wait $! # so that being told to stop is heard at once
  ! left_behind || leave
  hand_over
  renew
  share
done

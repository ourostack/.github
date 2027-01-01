#!/bin/bash
# What `gh run watch` does here: run-watch.sh <gh with the cache> run watch <what was asked>. It waits for the same run and ends with
# the same exit code, but looks once a minute. gh's own looks every 3 seconds, each time with a call for every job that hasn't finished.
# `gh ouro-pr watch` isn't used for it: that ends at other moments, with other exit codes, and is fetched from GitHub first.
# Anything it can't do is gh's own. It needs bash, sed, sleep and gh, so it works on Linux too.
set -u
gh=$1; shift
asked=("$@"); shift 2
own() { GH_CACHE_OWN_WATCH=1 exec "$gh" "${asked[@]}"; }
id="" repo="" every="" strict="" why=""
while [ $# -gt 0 ]; do
  case $1 in
    -R|--repo|-i|--interval)
      [ $# -gt 1 ] || own
      case $1 in -R|--repo) repo=$2 ;; *) every=$2 ;; esac
      shift ;;
    --repo=*) repo=${1#*=} ;;
    --interval=*) every=${1#*=} ;;
    -R?*) repo=${1#-R}; repo=${repo#=} ;;
    -i?*) every=${1#-i}; every=${every#=} ;;
    --exit-status|--exit-status=true) strict=1 ;;
    --exit-status=false) strict="" ;;
    --compact|--compact=true|--compact=false) ;;
    [0-9]*) [ -z "$id" ] || own; id=$1 ;;
    *) own ;;
  esac
  shift
done
case $id in ''|*[!0-9]*) own ;; esac
case $every in *[!0-9]*|???????*) own ;; esac
case ${GH_HOST:-github.com} in github.com) ;; *) own ;; esac
repo=${repo:-${GH_REPO:-}}; repo=${repo#https://}; repo=${repo#github.com/}; repo=${repo%.git}
case $repo in
  '') where='{owner}/{repo}' ;; # gh fills these in from the folder, as it would for its own watch
  */*/*|*[!A-Za-z0-9._/-]*|/*|*/) own ;;
  */*) where=$repo ;;
  *) own ;;
esac
pace=${GH_CACHE_WATCH_SECONDS:-60} gives_up=${GH_CACHE_WATCH_GIVES_UP:-4200} # longer than the hour a used-up allowance takes to come back
[ -n "$every" ] && [ "$((10#$every))" -gt "$pace" ] && pace=$((10#$every))
run=repos/$where/actions/runs/$id

# The answer's own lines are marked, because gh and what is in front of it can say other things beside it.
look() { # <address> <jq filter for one line or more>
  local said
  said=$("$gh" api "$1" --jq "$2 | \"=run= \\(.)\"" "${@:3}" 2>&1)
  case $? in 0) ;; *) why=${said##*$'\n'}; return 1 ;; esac
  answer=$(printf '%s\n' "$said" | sed -n 's/^=run= //p')
}
state() { # a run's own address never answers "unchanged", which is free, and its attempt's does
  look "$1" '"\(.status)|\(.conclusion // "")|\(.run_attempt)|\(.name)"' || return 1
  [ -n "$answer" ] || { why="GitHub's answer was empty"; return 1; }
  IFS='|' read -r status conclusion attempt name <<<"$answer"
}
nap=""
trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null' EXIT
# It ends of the signal itself, as gh does: a script that is waiting for it stops at Control-C only then.
for signal in INT TERM HUP; do trap "trap - $signal; [ -z \"\$nap\" ] || kill \"\$nap\" 2>/dev/null; kill -$signal \$\$" "$signal"; done
rest() { sleep "$1" </dev/null >/dev/null 2>&1 & nap=$!; wait "$nap"; nap=""; } # holding none of the caller's files, which may wait for them to close
finish() { [ -z "$strict" ] || [ "$conclusion" = success ] || exit 1; exit 0; }

state "$run" || { rest "$((pace < 5 ? pace : 5))"; state "$run"; } || own # what's wrong is gh's to say, with its own exit code
if [ "$status" = completed ]; then echo "Run $name ($id) has already completed with '$conclusion'"; finish; fi
echo "gh-cache: waiting for run $id, with a look every $pace seconds. gh's own watch makes a call for each unfinished job every few seconds, and GH_CACHE_OFF=1 gives you that. To wait for several at once: gh ouro-pr watch <run or pull request>..." >&2
failed=0 since=0 told=""
while :; do
  rest "$pace"
  if state "$run/attempts/$attempt" && { [ "$status" != completed ] || state "$run"; }; then # a rerun is a new attempt, so its end is asked of the run
    failed=0
    [ "$status" != completed ] || break
    [ "$status" != waiting ] || [ -n "$told" ] || { told=1; echo "gh-cache: run $id waits for somebody to approve its deployment." >&2; }
    continue
  fi
  failed=$((failed + 1)); [ "$failed" -gt 1 ] || since=$SECONDS
  # It may still be going, so this is never a pass, with or without --exit-status. Both, because a Mac that slept has lost time but made no looks.
  if [ "$failed" -ge 10 ] && [ $((SECONDS - since)) -ge "$gives_up" ]; then
    echo "gh-cache: NOT FINISHED as far as anyone saw. gh couldn't read run $id $failed times in a row, for $(((SECONDS - since) / 60)) minutes, so this stopped waiting. Last answer: $why" >&2
    exit 1
  fi
done
mark=X; [ "$conclusion" != success ] || mark="✓"
echo "$mark Run $name ($id) completed with '$conclusion'"
if [ "$conclusion" != success ]; then
  if look "$run/attempts/$attempt/jobs?per_page=100" '.jobs[] | select(.conclusion != null and .conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral") | "\(.conclusion): \(.name) \(.html_url)"' --paginate; then
    [ -z "$answer" ] || printf '%s\n' "$answer"
  else echo "gh-cache: which jobs failed couldn't be read: $why" >&2; fi
fi
finish

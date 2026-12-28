#!/bin/bash
set -u

root=$HOME/.local/share/gh-cache
bin=$root/bin
state=$root/state
installed=$(cat "$state/installed" 2>/dev/null || true)
attempted=$(sed -n '1p' "$state/attempt" 2>/dev/null || true)
result=$(sed -n '2p' "$state/attempt" 2>/dev/null || true)
target=$(sed -n '3p' "$state/attempt" 2>/dev/null || true)
reason=$(sed -n '4p' "$state/attempt" 2>/dev/null || true)

# The updater looks every 15 minutes, so an old answer means it isn't running and says nothing about now.
if [ -n "$(find "$state/attempt" -mmin +120 2>/dev/null)" ]; then
  echo "unknown: installed ${installed:-none}; the updater last ran $attempted. Run install.sh again to restart it"
  result=stale
fi

case "$result" in
  stale) ;;
  current)
    if [ "$installed" = "$target" ]; then
      echo "current: $installed (checked $attempted)"
    else
      echo "unknown: the recorded update and installed commits disagree (installed ${installed:-none}, checked $attempted)"
    fi
    ;;
  failed)
    if [ -n "$target" ] && [ "$installed" != "$target" ]; then
      echo "behind: installed ${installed:-none}, main is $target; last attempt $attempted failed: $reason"
    elif [ -n "$installed" ]; then
      echo "unknown: installed $installed; last attempt $attempted failed: $reason"
    else
      echo "unknown: no installed commit; last attempt $attempted failed: $reason"
    fi
    ;;
  *)
    echo "unknown: no update attempt is recorded; installed ${installed:-none}"
    ;;
esac

resolved=$(command -v gh 2>/dev/null || true)
if [ -n "$resolved" ] && awk 'NR == 2 { found = /gh_cache\.py/; exit } END { exit !found }' "$resolved" 2>/dev/null; then
  echo "PATH: gh here is gh-cache's ($resolved)"
else
  echo "PATH: gh here is ${resolved:-missing}, so gh-cache isn't used. Put $bin first in the PATH of whatever started this, and restart it if it's a daemon"
fi

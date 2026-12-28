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

case "$result" in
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

case ":${PATH:-}:" in
  *":$bin:"*)
    resolved=$(command -v gh 2>/dev/null || true)
    if [ "$resolved" = "$bin/gh" ]; then
      echo "PATH: gh-cache is first for this process"
    else
      echo "PATH: gh-cache is present, but gh resolves to ${resolved:-nothing}; place $bin first in this process's PATH"
    fi
    ;;
  *)
    echo "PATH: this process does not include $bin; a daemon must set its own PATH and be restarted"
    ;;
esac

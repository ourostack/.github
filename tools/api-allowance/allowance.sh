#!/usr/bin/env bash
# How much of our shared GitHub account's API allowance is left, when it comes back, and what on this machine is using it.
#   curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/api-allowance/allowance.sh | bash
#   ... | bash -s -- --seconds 60    watch this machine for 60 seconds instead of 20; 0 skips it
# It only reads, and it runs while calls are refused: a refusal's headers still say what is left.
#
# GitHub keeps two REST counters for one sign-in, and `gh api rate_limit` shows one of them (#729). So this makes real calls
# and reads the headers on each answer. Which counter a call lands on can change, so a counter it didn't meet isn't shown.
set -uo pipefail
seconds=20
if [ "${1:-}" = --seconds ]; then seconds=${2:-}; shift 2 2>/dev/null || shift; fi
case "$seconds" in ''|*[!0-9]*) echo "allowance: --seconds needs a whole number, such as 60" >&2; exit 2 ;; esac
[ $# -eq 0 ] || { echo "allowance: it takes only --seconds <number>" >&2; exit 2; }
now=${ALLOWANCE_NOW:-$(date +%s)}
at() { date -u -r "$1" +%H:%M 2>/dev/null || date -u -d "@$1" +%H:%M; }

# reading <what was asked> <gh api arguments>: one "kind|limit|used|reset|what" line, or "unread|||what".
reading() {
  local what=$1; shift
  gh api -i "$@" 2>/dev/null | tr -d '\r' | awk -v what="$what" '
    tolower($1) == "x-ratelimit-limit:" { limit = $2 } tolower($1) == "x-ratelimit-used:" { used = $2 }
    tolower($1) == "x-ratelimit-reset:" { reset = $2 } tolower($1) == "x-ratelimit-resource:" { kind = $2 }
    /^$/ { exit }
    END { if (limit != "" && used != "" && reset != "") print (kind == "" ? "core" : kind) "|" limit "|" used "|" reset "|" what; else print "unread||||" what }'
}

readings=$(
  reading "our repositories" repos/ourostack/ouroboros
  reading "our repositories" repos/ourostack/.github
  reading "your account" user
  reading "files" repos/ourostack/.github/contents/README.md
  reading "GraphQL" graphql -f 'query={viewer{login}}'
  reading "GraphQL" graphql -f 'query={viewer{login}}'
)

# Answers with one kind and one reset time are one counter: show its highest use, and what was asked.
echo "GitHub API allowance, shared by every agent on this sign-in ($(at "$now") UTC):"
printf '%s\n' "$readings" | grep -v '^unread' | sort -t'|' -k1,1 -k4,4 -k3,3nr | awk -F'|' '
  { key = $1 "|" $4 }
  key != last { if (last != "") print line "|" asked; last = key; line = $1 "|" $2 "|" $3 "|" $4; asked = $5; next }
  index(asked, $5) == 0 { asked = asked ", " $5 }
  END { if (last != "") print line "|" asked }' | while IFS='|' read -r kind limit used reset asked; do
  left=$((limit - used)); [ "$left" -gt 0 ] || left=0
  name=REST; [ "$kind" != graphql ] || name=GraphQL
  # The allowance lasts an hour, so the time since it began gives the rate.
  gone=$((now - (reset - 3600))); note=""
  if [ "$left" -eq 0 ]; then note=" Calls on it are refused until then."
  elif [ "$gone" -ge 300 ] && [ "$used" -gt 0 ]; then
    out=$((now + left * gone / used))
    [ "$out" -ge "$reset" ] || note=" At this rate it runs out at $(at "$out")."
  fi
  echo "  $name: $left of $limit left, back to full at $(at "$reset").$note Read on: $asked."
done
unread=$(printf '%s\n' "$readings" | grep '^unread' | cut -d'|' -f5 | sort -u | paste -sd, - | sed 's/,/, /g')
[ -z "$unread" ] || echo "  Couldn't read: $unread."

grep -q 'gh_cache\.py' "$(command -v gh)" 2>/dev/null ||
  echo "  gh on this machine pays for every look, even when nothing has changed. To make those free: https://github.com/ourostack/.github/blob/main/tools/gh-cache/README.md"

[ "$seconds" -gt 0 ] || exit 0
echo
echo "gh commands seen starting on this machine in $seconds seconds (it looks about 3 times a second, so it misses the quickest; other machines share the allowance and aren't seen):"
end=$(($(date +%s) + seconds))
# The first look is what was already running, so it only fills in who started what.
{ ps -axo pid=,ppid=,command= 2>/dev/null; echo "- - looked"
while [ "$(date +%s)" -lt "$end" ]; do
  ps -axo pid=,ppid=,command= 2>/dev/null
  sleep 0.3
done; } | awk '
  $1 == "-" { counting = 1; next }
  { pid = $1; parent = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); command[pid] = $0 }
  $1 ~ /(^|\/)gh$/ && !(pid in known) { known[pid] = 1; if (counting) { seen[pid] = $0; from[pid] = parent } }
  # Every agent shell starts with the same long preamble every time, so show the command inside it.
  function short(text,  at) {
    if (text ~ /shell-snapshots/ && (at = index(text, "eval "))) text = "agent shell: " substr(text, at + 5)
    gsub(/[0-9a-f]+-[0-9a-f]+-[0-9a-f-]+/, "…", text)
    return length(text) > 150 ? substr(text, 1, 150) "…" : text
  }
  END {
    for (p in seen) {
      total++
      n = split(seen[p], w, " "); kind = "gh"
      for (i = 2; i <= n && i <= 3; i++) kind = kind " " w[i]
      kinds[short(kind)]++
      who[(from[p] in command) ? short(command[from[p]]) : "a program that had already ended"]++
    }
    printf "total\t%d\t\n", total
    for (k in kinds) printf "kind\t%d\t%s\n", kinds[k], k
    for (k in who) printf "who\t%d\t%s\n", who[k], k
  }' | sort -t"$(printf '\t')" -k1,1 -k2,2nr | awk -F'\t' '
  $1 == "total" { total = $2 } $1 == "kind" && ++a <= 6 { kinds = kinds sprintf("  %5d  %s\n", $2, $3) } $1 == "who" && ++b <= 6 { who = who sprintf("  %5d  %s\n", $2, $3) }
  END { printf "  %5d  in all\n", total; if (total) printf "What they were:\n%sWhat started them:\n%s", kinds, who }'

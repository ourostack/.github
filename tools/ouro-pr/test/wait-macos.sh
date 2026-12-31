#!/usr/bin/env bash
# Writes waits with the bash and tools macOS ships, since run.sh runs only on Linux: bash 3.2 stopped on ${name,,} before any
# wait was written.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat >"$work/bin/gh" <<'GH'
#!/bin/bash
case "$*" in
  "pr view 5 --json url --jq .url") echo "https://github.com/ourostack/example/pull/5" ;;
  "api repos/ourostack/example/pulls/6 --jq .state") echo open ;;
  "pr view https://github.com/ourostack/example/pull/6 --json comments --jq "*)
    echo 'on 19 Waiting on a run, because x'; echo 'is 19 IC_19 "Waiting on a run, because x\n\nWhat ends the wait: OuroStack/Example#5 lands"' ;;
  "pr merge --disable-auto https://github.com/ourostack/example/pull/5") ;;
  "api graphql "*) echo off ;;
  "pr comment https://github.com/ourostack/example/pull/5 "*) echo posted >>"$WAIT_LOG"; echo "https://github.com/ourostack/example/pull/5#issuecomment-20" ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
GH
chmod +x "$work/bin/gh"
fails=0
waits() { # waits <text> <how many times it says that #6 names this one too>
  local out code=0 said posted
  : >"$work/writes"
  out=$(OURO_PR_MAIN=1 OURO_PR_NOW=1800000000 WAIT_LOG="$work/writes" PATH="$work/bin:$PATH" /bin/bash "$here/../ouro-pr.sh" wait 5 "$1" 2>&1) || code=$?
  said=$(grep -cF "The wait on #6 names this pull request too" <<<"$out"); posted=$(grep -c posted "$work/writes")
  if [ "$code $said $posted" = "0 $2 1" ]; then echo "ok   $1"
  else fails=1; printf 'FAIL %s: exit %s, said %s times, posted %s times\n%s\n' "$1" "$code" "$said" "$posted" "$out"; fi
}
waits "a build, because it needs one" 0
waits "_#6_ to merge, because it needs this one" 1
waits "the colour #6b6b6b, because it reads better" 0
waits "OuroStack/Example#6 (https://github.com/ourostack/example/pull/6), because it needs this one" 1
exit "$fails"

#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script="$here/../ouro-pr.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  "pr view 5 --json url --jq .url") echo "https://github.com/ourostack/example/pull/5" ;;
  "pr view https://github.com/ourostack/example/pull/6 --json state --jq .state") echo OPEN ;;
  "pr view https://github.com/ourostack/example/pull/6 --json comments --jq "*) echo "on 19 Waiting on #5" ;;
  "pr merge --disable-auto https://github.com/ourostack/example/pull/5") ;;
  "api graphql "*) echo off ;;
  "pr comment https://github.com/ourostack/example/pull/5 "*) echo posted >>"$WAIT_LOG"; echo "https://github.com/ourostack/example/pull/5#issuecomment-20" ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
GH
chmod +x "$work/bin/gh"

run_wait() {
  local output
  output=$(env OURO_PR_MAIN=1 OURO_PR_NOW=1800000000 WAIT_LOG="$work/writes" PATH="$work/bin:$PATH" \
    bash "$script" wait 5 "$1" 2>&1)
  grep -qF "now waits on" <<<"$output"
  printf '%s\n' "$output"
}

rm -f "$work/writes"
run_wait "a build, because it needs one" >/dev/null
grep -qF posted "$work/writes"
rm -f "$work/writes"
output=$(run_wait "#6 to merge, because it needs this one")
grep -qF "#6 is waiting for this pull request too" <<<"$output"
grep -qF posted "$work/writes"

#!/usr/bin/env bash
# Tests for allowance.sh, with test/bin/gh answering for GitHub and test/bin/ps for this machine. Nothing leaves this machine.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
STUB_DIR=$(mktemp -d); export STUB_DIR; trap 'rm -rf "$STUB_DIR"' EXIT
chmod +x "$here/bin/"*; export PATH="$here/bin:$PATH"
# 12:30 UTC on 1 January 2026. The first counter began at 12:00 and the second at 12:15.
export ALLOWANCE_NOW=1767270600
first=1767272400 second=1767273300
fails=0
answer() { echo "$2" >"$STUB_DIR/${1//\//_}"; }
says() { if grep -qF -- "$2" <<<"$out"; then echo "ok   $1"; else echo "FAIL $1: no \"$2\" in:"; echo "$out"; fails=1; fi; }
never() { if grep -qF -- "$2" <<<"$out"; then echo "FAIL $1: \"$2\" is in:"; echo "$out"; fails=1; else echo "ok   $1"; fi; }
run() { out=$(bash "$here/../allowance.sh" "$@" 2>&1); code=$?; }

answer repos/ourostack/ouroboros "403|core|15000|15000|$first"
answer repos/ourostack/.github "403|core|15000|15000|$first"
answer user "200|core|15000|1500|$second"
answer repos/ourostack/.github/contents/README.md "200|core|15000|1502|$second"
answer graphql "200|graphql|10000|8000|$first"
run --seconds 0
says "a refused call still says what is left" "REST: 0 of 15000 left, back to full at 13:00. Calls on it are refused until then. Read on: our repositories."
says "the second REST counter has its own line, with its highest use" "REST: 13498 of 15000 left, back to full at 13:15. Read on: files, your account."
says "GraphQL says when it runs out at this rate" "GraphQL: 2000 of 10000 left, back to full at 13:00. At this rate it runs out at 12:37."
if [ "$code" = 0 ]; then echo "ok   it exits 0"; else echo "FAIL exit $code"; fails=1; fi
never "--seconds 0 skips this machine" "gh commands"

rm "$STUB_DIR/user" "$STUB_DIR/graphql"
run --seconds 0
says "a call with no answer is named, never counted as healthy" "Couldn't read: GraphQL, your account."
never "no GraphQL line without a reading" "GraphQL: "

# test/bin/ps answers with ps.1 the first time and ps.2 after that.
{ echo "  10  1 /bin/zsh -c source /x/shell-snapshots/a.sh && eval 'watch-one'"; echo "  11 10 gh event listen --resource x"; } >"$STUB_DIR/ps.1"
{ cat "$STUB_DIR/ps.1"; echo "  20  1 bash /x/asks-a-lot.sh"; echo "  21 20 gh pr view 1"; echo "  22 20 /opt/bin/gh pr view 2"; echo "  23 10 gh api user"
  echo "  24  1 vim gh notes"; } >"$STUB_DIR/ps.2"
run --seconds 1
says "it counts what started, not what was already running" "      3  in all"
never "a command that was already running isn't listed" "gh event listen"
says "the same command counts together, whatever its path" "      2  gh pr view"
says "it names what started it" "      2  bash /x/asks-a-lot.sh"
says "an agent's shell shows the command inside it" "      1  agent shell: 'watch-one'"

run --seconds soon
if [ "$code" = 2 ]; then echo "ok   a wrong number is refused"; else echo "FAIL exit $code for a wrong number"; fails=1; fi
exit $fails

#!/usr/bin/env bash
# Tests for allowance.sh, with test/bin/gh answering for GitHub. Nothing leaves this machine.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
STUB_DIR=$(mktemp -d); export STUB_DIR; trap 'rm -rf "$STUB_DIR"' EXIT
chmod +x "$here/bin/gh"; export PATH="$here/bin:$PATH"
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

# A slow gh started by a named script shows up under that script.
mkdir "$STUB_DIR/bin"; cp "$(command -v sleep)" "$STUB_DIR/bin/gh"
printf '#!/usr/bin/env bash\n"%s/bin/gh" 8\n:\n' "$STUB_DIR" >"$STUB_DIR/asks-a-lot.sh"
(sleep 1; bash "$STUB_DIR/asks-a-lot.sh") >/dev/null 2>&1 &
run --seconds 4
says "it counts the gh command" "gh 8"
says "it names what started it" "asks-a-lot.sh"

run --seconds soon
if [ "$code" = 2 ]; then echo "ok   a wrong number is refused"; else echo "FAIL exit $code for a wrong number"; fails=1; fi
exit $fails

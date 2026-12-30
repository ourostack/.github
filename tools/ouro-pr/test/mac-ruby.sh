#!/usr/bin/env bash
# Runs the part of ouro-pr.sh that reads workflow files with the Ruby macOS ships (2.6), which an agent's shell finds before a
# newer one, so a call it lacks fails here (#1161). It needs a Mac.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/stub"
ln -s "$here/stub-gh.sh" "$work/bin/gh"
printf '#!/bin/sh\nexec /usr/bin/ruby "$@"\n' >"$work/bin/ruby"; chmod +x "$work/bin/ruby"
version=$(/usr/bin/ruby -e 'print RUBY_VERSION') || exit 1
echo "the Ruby macOS ships is $version"
fails=0
git init -q -b main "$work/clone" && git -C "$work/clone" remote add origin https://github.com/ourostack/example.git || exit 1
echo '{"number":5,"state":"OPEN","url":"https://github.com/ourostack/example/pull/5","baseRefName":"main","baseRefOid":"base1","headRefName":"fix","headRefOid":"head1","title":"A change","body":"What it does","comments":[]}' >"$work/stub/pr"
echo '[{"type":"file","path":".github/workflows/ci.yml","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]' >"$work/stub/workflows"
: >"$work/stub/no-checks"; : >"$work/stub/events"; : >"$work/stub/pushes"; : >"$work/stub/pushed-at"; echo open >"$work/stub/state"
merges() { # merges <name> <exit> <text its output has> <workflow, for printf>
  local out code=0 merged=1
  printf "$4" >"$work/stub/workflow"; : >"$work/stub/log"
  out=$(cd "$work/clone" && PATH="$work/bin:$PATH" STUB_DIR="$work/stub" OURO_SESSION=s OURO_PR_NOW=1767225600 OURO_PR_MAIN=1 \
    OURO_PR_REREAD_SECONDS=0 OURO_WATCH_SECONDS=0 bash "$here/../ouro-pr.sh" merge 5 2>&1) || code=$?
  grep -q "^pr merge --squash" "$work/stub/log" && merged=0
  if [ "$code" = "$2" ] && [ "$merged" = "$2" ] && [[ $out == *"$3"* ]]; then echo "ok   $1"
  else echo "FAIL $1 (exit $code, wanted $2 and '$3'): $out"; fails=1; fi
}
merges "a workflow for other files doesn't run" 0 "no checks run on this pull request" 'on:\n  pull_request:\n    paths: ["src/**"]\n'
merges "nor one that starts with a byte-order mark" 0 "no checks run on this pull request" '\xef\xbb\xbfname: a — b\non:\n  pull_request:\n    paths: ["src/**"]\n'
merges "nor one for pushes to another branch" 0 "no checks run on this pull request" 'on:\n  push:\n    branches: ["release/*"]\n'
merges "a workflow for these files may run" 1 "trigger pull_request: workflow may run" 'on:\n  pull_request:\n    paths: ["*.md"]\n'
merges "one with no filter may run" 1 "trigger pull_request: unfiltered event" 'on: [pull_request]\n'
merges "one that isn't YAML can't be read" 1 "trigger unknown: (" 'on: [\n'
merges "one with an alias can't be read" 1 "trigger unknown: Unknown alias" 'on: &a [workflow_dispatch]\ncopy: *a\n'
exit $fails

#!/usr/bin/env bash
# Runs the part of ouro-pr.sh that reads workflow files with the Ruby macOS ships (2.6), which an agent's shell finds before a
# newer one, so a call it lacks fails here (#1161). Then the same with a newer Ruby installed too, which reads the workflows
# that one refuses (#1191). It needs a Mac with Homebrew's Ruby.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/stub"
ln -s "$here/stub-gh.sh" "$work/bin/gh"
printf '#!/bin/sh\nexec /usr/bin/ruby "$@"\n' >"$work/bin/ruby"; chmod +x "$work/bin/ruby"
version=$(/usr/bin/ruby -e 'print RUBY_VERSION') || exit 1
echo "the Ruby macOS ships is $version"
fails=0
newer=""
for ruby in /opt/homebrew/opt/ruby/bin/ruby /opt/homebrew/opt/ruby@*/bin/ruby /usr/local/opt/ruby/bin/ruby /usr/local/opt/ruby@*/bin/ruby; do
  [ ! -x "$ruby" ] || { newer=$ruby; break; }
done
[ -n "$newer" ] || { echo "FAIL this Mac has no newer Ruby to try"; exit 1; }
echo "the newer one is $("$newer" -e 'print RUBY_VERSION')"
mkdir -p "$work/none" "$work/some/ruby@9/bin" "$work/newer" && ln -s "$newer" "$work/some/ruby@9/bin/ruby" && ln -s "$newer" "$work/newer/ruby"
ln -s "$(command -v jq)" "$work/bin/jq" # its folder can hold a newer Ruby too
path="$work/bin:/usr/bin:/bin" places=$work/none
git init -q -b main "$work/clone" && git -C "$work/clone" remote add origin https://github.com/ourostack/example.git || exit 1
echo '{"number":5,"state":"OPEN","url":"https://github.com/ourostack/example/pull/5","baseRefName":"main","baseRefOid":"base1","headRefName":"fix","headRefOid":"head1","title":"A change","body":"What it does","comments":[]}' >"$work/stub/pr"
echo '[{"type":"file","path":".github/workflows/ci.yml","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]' >"$work/stub/workflows"
: >"$work/stub/no-checks"; : >"$work/stub/events"; : >"$work/stub/pushes"; : >"$work/stub/pushed-at"; echo open >"$work/stub/state"
merges() { # merges <name> <exit> <text its output has> <workflow, for printf>
  local out code=0 merged=1
  printf "$4" >"$work/stub/workflow"; : >"$work/stub/log"
  out=$(cd "$work/clone" && PATH="$path" OURO_PR_RUBY_PLACES="$places" STUB_DIR="$work/stub" OURO_SESSION=s OURO_PR_NOW=1767225600 OURO_PR_MAIN=1 \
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
merges "one that isn't YAML can't be read" 1 "trigger unknown: the only Ruby found here ($version) is too old to read every valid workflow" 'on: [\n'
merges "a filter written once and named again is read" 0 "no checks run on this pull request" 'on:\n  pull_request:\n    paths: &paths ["src/**"]\n  push:\n    branches: [main]\n    paths: *paths\n'
merges "such a filter for these files may run" 1 "trigger pull_request: workflow may run" 'on:\n  push:\n    branches: [main]\n    paths: &paths ["*.md"]\n  pull_request:\n    paths: *paths\n'

filter='on:\n  pull_request:\n    paths: ["src/**"]\n'
job='jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n'
newer_reads() { # newer_reads <where the newer one is>
  merges "$1: a value with a colon in braces" 0 "no checks run on this pull request" "$filter$job    container: { image: node:20 }\n"
  merges "$1: a link in braces" 0 "no checks run on this pull request" "$filter$job    env: { U: https://example.com/a }\n"
  merges "$1: values with a colon or a question mark in brackets" 0 "no checks run on this pull request" "$filter$job    x: [self-hosted, pool:big, a?b]\n"
  merges "$1: a first line with the YAML version" 0 "no checks run on this pull request" "%%YAML 1.2\n---\n$filter$job"
  merges "$1: a workflow for these files still may run" 1 "trigger pull_request: workflow may run" 'on: { pull_request: { paths: ["*.md"] } }\nenv: { U: https://example.com/a }\n'
  merges "$1: one that isn't YAML still can't be read" 1 "trigger unknown: (" 'on: [\n'
  merges "$1: a filter written once and named again is read" 0 "no checks run on this pull request" 'on:\n  pull_request:\n    paths: &paths ["src/**"]\n  push:\n    branches: [main]\n    paths: *paths\n'
  merges "$1: such a filter for these files may run" 1 "trigger pull_request: workflow may run" 'on:\n  push:\n    branches: [main]\n    paths: &paths ["*.md"]\n  pull_request:\n    paths: *paths\n'
}
merges "with only the Mac's Ruby, the message blames that Ruby" 1 "so this file may be fine. Install a newer one (on a Mac: brew install ruby)" "$filter$job    container: { image: node:20 }\n"
braces="$filter$job    container: { image: node:20 }\n" mac_only=$path
mkdir "$work/broken" && printf '#!/bin/sh\necho "cannot load such file -- psych" >&2\nexit 1\n' >"$work/broken/ruby" && chmod +x "$work/broken/ruby"
for path in "$work/broken:$mac_only" "$mac_only:$work/broken"; do
  merges "a Ruby that doesn't work is passed over" 0 "no checks run on this pull request" "$filter"
  merges "and the Mac's Ruby still gets the blame for what it can't read" 1 "the only Ruby found here ($version) is too old" "$braces"
done
mkdir "$work/no-ruby"
for tool in $(ls /usr/bin /bin); do
  case $tool in ruby | *:) ;; *) ln -s "$(PATH=/usr/bin:/bin command -v "$tool")" "$work/no-ruby/$tool" 2>/dev/null ;; esac
done
ln -s "$here/stub-gh.sh" "$work/no-ruby/gh"; ln -sf "$(PATH=$mac_only command -v jq)" "$work/no-ruby/jq"
path=$work/broken:$work/no-ruby; merges "with only a Ruby that doesn't work, nothing merges and the message names it" 1 "$work/broken/ruby does not work, and no Ruby that can read workflow files was found" "$filter"
path=$work/no-ruby; merges "nor with no Ruby at all" 1 "no Ruby that can read workflow files was found" "$filter"
path=$mac_only places=""; merges "Homebrew's own folder is searched" 0 "no checks run on this pull request" "$braces"
mkdir -p "$work/plain/ruby/bin" && ln -s "$newer" "$work/plain/ruby/bin/ruby"
places=$work/plain; merges "and so is a place with only the plain ruby package" 0 "no checks run on this pull request" "$braces"
places=$work/none:$work/some; newer_reads "Homebrew's Ruby is not on the path"
places=$work/none; path=$path:$work/newer; newer_reads "it comes after the Mac's on the path"
path=$work/newer:$path; newer_reads "it comes first on the path"
exit $fails

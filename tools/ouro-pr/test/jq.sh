#!/usr/bin/env bash
# Tests for a computer without jq. Git for Windows doesn't come with it, and an old claim there looked like a failed read, so nobody
# could take the issue. On Windows this fetches the real jq. Anywhere else, uname and the download are stand-ins.
# shellcheck disable=SC2329,SC2317 # gh, uname and type are called by the script this loads
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fails=0
same() { if [ "$2" = "$3" ]; then echo "ok   $1"; else printf 'FAIL %s: got %q, wanted %q\n' "$1" "$3" "$2"; fails=1; fi; }
real=$(type -P jq) || real=""
export XDG_CACHE_HOME="$work/cache"
# shellcheck source=/dev/null
OURO_PR_LIB=1 . "$here/../ouro-pr.sh"
set +e
type() { if [ "$*" = "-P jq" ]; then return 1; else builtin type "$@"; fi; } # no jq on the path

case $(uname -s) in
  MINGW*|MSYS*|CYGWIN*) ;;
  *)
    bare() { (command() { [ "$*" != "-v jq" ] && builtin command "$@"; }; export -f command; OURO_PR_LIB="" OURO_PR_MAIN=1 bash "$here/../ouro-pr.sh" "$@"); }
    bare status https://github.com/o/r/issues/7 >"$work/said" 2>&1; same "without jq, a Mac or Linux stops" 1 $?
    same "and says what to install" 1 "$(grep -c 'Install jq' "$work/said")"
    bare claim --help >"$work/help" 2>&1; same "help needs no jq" 0 $?
    bare status o/r#7 --as "x --help" >"$work/said" 2>&1; same "words that end like a call for help aren't one" "1 1" "$? $(grep -c 'Install jq' "$work/said")"
    uname() { echo MINGW64_NT-10.0; }
    builtin type -P sha256sum >/dev/null || sha256sum() { shasum -a 256; }
    # As jq for Windows does: \r\n, unless it's given -b.
    printf '#!/usr/bin/env bash\nif [ "$1" = -b ]; then shift; exec "%s" "$@"; fi\n"%s" "$@" | sed "s/$/\\r/"\n' "$real" "$real" >"$work/download"
    chmod +x "$work/download"; export OURO_PR_JQ_FROM="file://$work/download"
    (jq_ready) 2>"$work/said"; same "a download with another checksum is refused" 1 $?
    same "and isn't kept" "" "$(ls "$work/cache/ouro-pr")"
    jq_sum=$(sha256sum <"$work/download" | cut -d' ' -f1)
    ;;
esac

jq_ready; same "a missing jq is fetched" 0 $?
same "and only it is kept" "jq-$jq_version.exe" "$(ls "$work/cache/ouro-pr")"
same "a watch, which is another bash, gets it too" 1 "$(bash -c 'jq -n 1')"
IFS=$'\t' read -r _ last <<<"$(jq -r '[.a, .b] | @tsv' <<<'{"a":"x","b":"fixes"}')"
same "its lines have no \\r" fixes "$last"
OURO_PR_JQ_FROM="file://$work/nowhere" jq_ready; same "the next run uses the one it kept" 0 $?

printf '#!/bin/sh\necho "Unknown option: $1" >&2; exit 2\n' >"$work/old"; chmod +x "$work/old"
type() { if [ "$*" = "-P jq" ]; then echo "$work/old"; else builtin type "$@"; fi; }
jq_ready; same "an installed jq older than 1.7 is passed over" "0 jq-$jq_version.exe" "$? ${jq_program##*/}"

# What went wrong: a claim older than the lapse, on an issue that an open pull request names.
gh() {
  case "$*" in
    *"/pulls?state=open"*) printf 'last\n%s\n' '{"html_url":"https://github.com/o/r/pull/9","body":"Fixes #7","head":{"ref":"b","repo":{"full_name":"o/r"}}}' ;;
    *"/activity"*) printf 'read\n1000|1970-01-01T00:16:40Z\n' ;; # "read": it was a list
    *) return 1 ;;
  esac
}
same "the pushes to its pull request are read" "push|fixes||1000|1970-01-01T00:16:40Z|https://github.com/o/r/pull/9" "$(open_pr_pushes o/r 7)"
exit $fails

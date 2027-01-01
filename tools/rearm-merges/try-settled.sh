#!/usr/bin/env bash
# Compiles and tests the commit settle.mjs made, in the clone it runs in, and writes $1/verdict: "yes", or "no: <why>". It writes nothing
# when it can't tell. A failing test counts only when it fails three times here and passes without the change.
# Usage: try-settled.sh <results folder>
set -euo pipefail
results=$1 base=$(git rev-parse HEAD^)
verdict() { echo "$1" | tee "$results/verdict"; exit 0; }
cd engine

# A merge by words can leave a line too long or badly indented.
cargo fmt --all || verdict "no: it isn't valid Rust"
git -c user.name="Merge keeper" -c user.email=merge-keeper@users.noreply.github.com commit -q --amend --no-edit -a

compiles() { cargo clippy --workspace --all-targets --locked -- -D warnings > "$1" 2>&1; }
if ! compiles "$results/clippy.log"; then
  tail -n 100 "$results/clippy.log"
  # Cargo says "error" for a failed download or a full disk too, but only the compiler gives a line of code.
  grep -qE '^ +--> |lock file .* needs to be updated|failed to parse (lock file|manifest)' "$results/clippy.log" || exit 1
  git checkout -q --detach "$base"
  compiles "$results/clippy-base.log" || exit 1 # main is broken, and this can't be judged
  verdict "no: it doesn't compile cleanly"
fi

tests() { cargo nextest run --workspace --locked --test-threads 16 --no-fail-fast --retries 2 --no-output-indent --status-level fail --final-status-level flaky "$@"; }
if ! tests > "$results/tests.log" 2>&1; then
  tail -n 200 "$results/tests.log"
  failing=$(sed -E 's/\x1b\[[0-9;]*m//g' "$results/tests.log" | sed -n '/Summary \[/,$p' | awk '/^ *(TRY [0-9]+ )?(FAIL|SIG[A-Z]+|ABORT|TIMEOUT|TMT|LEAK-FAIL) / { print $NF }' | sort -u)
  [ -n "$failing" ] || exit 1
  git checkout -q --detach "$base"
  ours=""
  for test in $failing; do
    code=0
    tests -E "test(=$test)" > "$results/base.log" 2>&1 || code=$?
    # nextest: 100 is a failed test, so main has the same trouble. 4 is no such test, so the change brought it.
    case $code in 100) ;; 0 | 4) ours+=" $test" ;; *) exit 1 ;; esac
  done
  git checkout -q --detach -
  [ -z "$ours" ] || verdict "no: these tests fail with it:$(tr ' ' '\n' <<<"$ours" | sort -u | tr '\n' ' ' | sed 's/ $//')"
fi
git bundle create -q "$results/settled.bundle" "$base..HEAD"
verdict yes

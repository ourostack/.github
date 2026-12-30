#!/usr/bin/env bash
# Tests for check.mjs. A number that must fail is assembled from pieces, so this file holds none and passes its own check.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
check="$here/../check.mjs"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fails=0
expect() { # expect <0|1|2> <name> <command...>
  local want=$1 name=$2; shift 2
  "$@" >"$tmp/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name (exit $got, wanted $want)"; sed 's/^/     /' "$tmp/out"; fails=1; fi
}
text() { printf '%b' "$1" | node "$check" --text; }
A=212 B=867 C=5309 LAT=48.85 LON=2.29

expect 0 "clean text passes" text 'Fix the sheet\n\nIt opened twice.'
expect 1 "a +1 number fails" text "to +1$A$B$C"
expect 1 "a spaced +1 number fails" text "to +1 ($A) $B-$C"
expect 1 "a (212) number fails" text "($A) $B-$C"
expect 1 "a dashed number fails" text "$A-$B-$C"
expect 1 "a number from another country fails" text "+4420${A}${B}53"
expect 1 "bare digits fail where the line says phone" text "phone: $A$B$C"
expect 1 "bare digits fail as a provider public id" text "--provider-public-id $A$B$C"
expect 0 "bare digits pass where nothing says phone" text "run $A$B$C finished"
expect 0 "a 555 exchange passes" text '+12125550142, (212) 555-0142 and 212-555-0142'
expect 0 "a 555 area code passes" text '+15550100289'
expect 0 "a UK drama number passes" text '+44 7700 900123'
expect 0 "a timestamp, a hash, a version and a 32-bit limit pass" text 'call at 1797956688664 4bbe6a4f8 v1.2.3 handles 4294967296'

expect 1 "an exact pair fails" text "at ${LAT}84,${LON}45"
expect 1 "a town-level pair fails on a line about a place" text "[shared location: $LAT,$LON]"
expect 1 "a labelled latitude fails on its own" text "\"latitude\": ${LAT}84"
expect 0 "a made-up pair passes, spaced or not" text '[shared location: 37.3347,-122.0090] or 12.3456, -65.4321'
expect 0 "a list of floats passes" text "[0.1234, 0.5678, 0.9101]"
expect 0 "numbers that are no place pass" text 'scale 1.25, 0.75'

text "one\nphone $A$B$C" 2>"$tmp/err"; grep -q "line 2" "$tmp/err" && ! grep -q "$B" "$tmp/err" && echo "ok   names the line, never the number" || { echo "FAIL the message shows the number or the wrong line"; cat "$tmp/err"; fails=1; }

# A range checks what it adds and its messages, not what was there before.
repo="$tmp/repo"; git init -q "$repo"; cd "$repo"; git config user.email t@example.com; git config user.name t
echo "phone $A$B$C" > old.txt; git add .; git commit -qm base; base=$(git rev-parse HEAD)
echo "fine" >> old.txt; git commit -qam "Clean"
expect 0 "an old number the range does not add passes" node "$check" "$base...HEAD"
expect 1 "--tree finds the old number" node "$check" --tree
echo "path ${LAT}84,${LON}45" > art.svg; git add .; git commit -qm "Drawing"
expect 0 "a drawing's coordinates pass" node "$check" "$base...HEAD"
printf 'a\n++ call %s\n' "$A$B$C" > "new file.txt"; git add .; git commit -qm "Add"
expect 1 "a number the range adds fails" node "$check" "$base...HEAD"
grep -q "file=new file.txt,line=2" "$tmp/out" && echo "ok   names the file and line" || { echo "FAIL the place is not named"; cat "$tmp/out"; fails=1; }
git rm -q "new file.txt"; git commit -qm "Take it out"; clean=$(git rev-parse HEAD)
git commit -q --allow-empty -m "Subject" -m "Text $A-$B-$C"
expect 1 "a number in a commit message fails" node "$check" "$clean...HEAD"

# The queue may merge everything ahead on the last pull request's pass, so the workflow's own step checks each one that isn't on the branch yet.
sed -n '/name: Added lines and commit messages/,$ { /^        run: |$/,$ s/^          //p; }' "$here/../../../.github/workflows/private-details-pr.yml" > "$tmp/step.sh"
mkdir -p "$tmp/guard-tools/tools" "$tmp/bin"; ln -s "$here/.." "$tmp/guard-tools/tools/private-details"
printf '#!/bin/sh\nshift; exec "$@"\n' > "$tmp/bin/timeout"; chmod +x "$tmp/bin/timeout"
step() { env PATH="$tmp/bin:$PATH" BASE="$1" QUEUE_REF="$2" HEAD="$(git rev-parse HEAD)" bash -e "$tmp/step.sh"; }
queue=refs/remotes/origin/gh-readonly-queue/release/next
entry() { # entry <number>: end a queued pull request here, as GitHub does
  local head; head=$(git rev-parse HEAD); git update-ref "$queue/pr-$1-$before" "$head"; from=$before; before=$head
}
start() { # start: an empty queue on a branch that holds one clean file
  git for-each-ref --format='delete %(refname)' "$queue" | git update-ref --stdin
  git checkout -qf --detach "$clean"; git update-ref refs/remotes/origin/release/next "$clean"; before=$clean
}
number() { echo "phone $A$B$C" > queued.txt; git add .; git commit -qm "Add a file"; }
inqueue() { step "$from" refs/heads/release/next; }

start; git commit -q --allow-empty -m "Subject" -m "Text $A-$B-$C"; entry 1
git commit -q --allow-empty -m "Next"; entry 2
expect 1 "in the queue, a number in the message of a pull request ahead fails" inqueue
expect 0 "on a pull request, only its own commits count" step "$from" ""
git update-ref refs/remotes/origin/release/next "$from"
expect 0 "in the queue, what is already on the branch passes" inqueue

for how in "git rm -q queued.txt" "echo clean > queued.txt" "git mv queued.txt queued.svg" "true"; do
  for branch in kept gone; do
    start; number; entry 1; first="$queue/pr-1-$from"
    eval "$how"
    git add -A; git commit -q --allow-empty -m "Next"; entry 2
    git commit -q --allow-empty -m "Last"; entry 3
    [ $branch = kept ] || git update-ref -d "$first"
    expect 1 "in the queue, a number ahead fails when the next one runs '$how' (queue branch $branch)" inqueue
  done
done
start; git commit -q --allow-empty -m "Clean"; entry 1; number; git rm -q queued.txt; git commit -qm "Take it out"; entry 2
expect 0 "in the queue, a pull request may take out what it added itself" inqueue
git commit -q --allow-empty -m "Last"; entry 3
expect 0 "in the queue, so may one ahead" inqueue
expect 1 "in the queue, a commit that isn't here fails" env PATH="$tmp/bin:$PATH" BASE="$from" QUEUE_REF=refs/heads/release/next HEAD=0123456789012345678901234567890123456789 bash -e "$tmp/step.sh"
cd "$here"
expect 2 "no mode is a usage error" node "$check"
expect 1 "an unreadable range fails rather than passing" node "$check" "nope...HEAD"
expect 1 "an empty range end fails rather than passing" node "$check" "...nope"
cp "$check" "$tmp/check.mjs"; expect 1 "a missing made-up list fails rather than passing" node "$tmp/check.mjs" --text < /dev/null
exit $fails

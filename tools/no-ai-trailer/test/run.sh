#!/usr/bin/env bash
# Tests for check.sh (ack list skips only listed SHAs, new offenders stay red, PR text is checked, and only the exact
# line Copilot's cloud adds is let through), for the pattern in ruleset-cloud-line.json, and for apply-repo-rulesets.sh.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
check="$here/../check.sh"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fails=0
expect() { # expect <0|1> <name> <command...>
  local want=$1 name=$2; shift 2
  "$@" >"$tmp/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name (exit $got, wanted $want)"; sed 's/^/     /' "$tmp/out"; fails=1; fi
}

# A fake gh serving one repo whose main has a clean commit, an acknowledged offender and a new offender.
mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'G'
#!/usr/bin/env bash
[ -z "${FAKE_CALLS:-}" ] || echo "$*" >> "$FAKE_CALLS"
case "$*" in
  *"orgs/ourostack/repos"*) echo "demo main" ;;
  *"repos/ourostack/demo/commits?sha=main&"*) cat "$FAKE_COMMITS" ;;
  *) exit 1 ;;
esac
G
chmod +x "$tmp/bin/gh"
old=1111111111111111111111111111111111111111; new=2222222222222222222222222222222222222222; clean=3333333333333333333333333333333333333333
printf '%s | ourostack/demo | copilot-swe-agent[bot] | test reason | ourostack/.github#1\n' "$old" > "$tmp/ack.txt"
sweep() { PATH="$tmp/bin:$PATH" FAKE_COMMITS="$tmp/commits.json" ACK_FILE="$tmp/ack.txt" bash "$check" --sweep; }
commit_json() { printf '{"sha":"%s","commit":{"message":"%s"}}' "$1" "$2"; }
trailer='Subject (#1)\n\nCo-authored-by: copilot-swe-agent[bot] <1+Copilot@users.noreply.github.com>'

printf '[%s,%s]' "$(commit_json $clean 'Clean (#2)')" "$(commit_json $old "$trailer")" > "$tmp/commits.json"
expect 0 "sweep is green when the only offender is acknowledged" sweep
printf '[%s,%s,%s]' "$(commit_json $clean 'Clean (#2)')" "$(commit_json $old "$trailer")" "$(commit_json $new "$trailer")" > "$tmp/commits.json"
expect 1 "sweep is red for a new offender beside an acknowledged one" sweep
grep -q "${new:0:12}" "$tmp/out" && ! grep -q "${old:0:12}" "$tmp/out" && echo "ok   only the new offender is reported" || { echo "FAIL wrong offenders reported"; fails=1; }
# It runs every 10 minutes on an allowance shared by every workflow here (#1364): one list, then one call a repository.
: > "$tmp/calls"
FAKE_CALLS="$tmp/calls" sweep >/dev/null 2>&1
[ "$(wc -l < "$tmp/calls" | tr -d ' ')" = 2 ] && echo "ok   sweep reads one list and one page a repository" || { echo "FAIL sweep made $(wc -l < "$tmp/calls") calls, wanted 2:"; sed 's/^/     /' "$tmp/calls"; fails=1; }

# Dependency bots signing off their own bump are not AI credit; an AI co-author line still is.
dep=4444444444444444444444444444444444444444; dep2=5555555555555555555555555555555555555555; imp=6666666666666666666666666666666666666666
signoff='build(deps): bump x\n\nSigned-off-by: dependabot[bot] <support@github.com>'
bot_json() { printf '{"sha":"%s","author":{"login":"%s"},"commit":{"message":"%s"}}' "$1" "$2" "$3"; }
printf '[%s]' "$(bot_json $dep 'dependabot[bot]' "$signoff")" > "$tmp/commits.json"
expect 0 "sweep accepts a dependabot sign-off on its own commit" sweep
printf '[%s]' "$(bot_json $dep2 'dependabot[bot]' "$signoff\n\nCo-authored-by: Copilot <1+Copilot@users.noreply.github.com>")" > "$tmp/commits.json"
expect 1 "sweep still fails a dependabot commit with an AI co-author" sweep
printf '[%s]' "$(bot_json $imp 'someone' "$signoff")" > "$tmp/commits.json"
expect 1 "sweep fails a dependabot sign-off on a non-bot commit" sweep

# Range mode on a real repository.
unset GIT_CONFIG_COUNT # an ambient signing config must not leak into the scratch repo
git init -q "$tmp/repo" && cd "$tmp/repo" && git config user.email t@t && git config user.name t && git config commit.gpgsign false
git commit -q --allow-empty -m base
git commit -q --allow-empty -m "feat: x" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
bad=$(git rev-parse HEAD)
expect 1 "range flags an unacknowledged trailer" bash "$check" HEAD~1..HEAD
printf '%s | ourostack/demo | Copilot | test | ourostack/.github#1\n' "$bad" > "$tmp/ack.txt"
expect 0 "range skips an acknowledged SHA" env ACK_FILE="$tmp/ack.txt" bash "$check" HEAD~1..HEAD
git commit -q --allow-empty -m "feat: y" -m "Co-authored-by: Ari Mendelow <ari@example.com>"
expect 0 "a human co-author is fine" env ACK_FILE="$tmp/ack.txt" bash "$check" HEAD~1..HEAD

git commit -q --allow-empty --author='dependabot[bot] <support@github.com>' -m "build(deps): bump y" -m "Signed-off-by: dependabot[bot] <support@github.com>"
expect 0 "range accepts a dependabot sign-off by dependabot" env ACK_FILE="$tmp/ack.txt" bash "$check" HEAD~1..HEAD
git commit -q --allow-empty -m "build(deps): bump z" -m "Signed-off-by: dependabot[bot] <support@github.com>"
expect 1 "range fails that sign-off from a human author" env ACK_FILE="$tmp/ack.txt" bash "$check" HEAD~1..HEAD

# Pull request title and body.
expect 1 "PR body with a bot credit fails" bash -c "printf 'Body\n\nCo-authored-by: ouro-current[bot] <1+x@users.noreply.github.com>\n' | bash '$check' --text"
expect 0 "clean PR body passes" bash -c "printf 'Subject\n\nA clean body.\n' | bash '$check' --text"

# The one line that may land, and everything close to it that may not (ourostack/.github#749). Each line goes through
# all three modes, because each reads messages its own way.
cloud='Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'
: > "$tmp/none.txt"
text() { printf 'Subject\n\nBody.\n\n%s\n' "$1" | bash "$check" --text; }
range() { git commit -q --allow-empty --cleanup=verbatim -m "$(printf 'Subject\n\nBody.\n\n%s\nx' "$1")" && ACK_FILE="$tmp/none.txt" bash "$check" HEAD~1..HEAD; }
one_sweep() {
  jq -n --arg sha "$new" --arg m "$(printf 'Subject\n\nBody.\n\n%s\nx' "$1")" '[{sha: $sha, commit: {message: $m}}]' > "$tmp/commits.json"
  ACK_FILE="$tmp/none.txt" PATH="$tmp/bin:$PATH" FAKE_COMMITS="$tmp/commits.json" bash "$check" --sweep
}
all_modes() { # all_modes <0|1> <line(s)>
  local m; for m in text range one_sweep; do expect "$1" "$m $([ "$1" = 0 ] && echo allows || echo flags): $(printf %q "$2")" "$m" "$2"; done
}
allowed=(
  "$cloud"
  "$cloud"$'\r'
  "$cloud"$'\n'"$cloud"
  'Co-authored-by: Ari Mendelow <ari.claude9@mendelow.me>'
  'Co-authored-by: Ari Mendelow <ari.claude9@mendelow.me>'$'\r'
  "$cloud"$'\n''Co-authored-by: Ari Mendelow <ari.claude9@mendelow.me>'
)
# Both check.sh and GitHub's pattern refuse these.
refused=(
  'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'
  'Co-authored-by: Copilot <copilot@github.com>'
  'Co-authored-by: Claude <noreply@anthropic.com>'
  'Co-authored-by: Claude <ari.claude9@mendelow.me>'
  'Co-authored-by: Codex <codex@openai.com>'
  'Co-authored-by: Cursor <cursoragent@cursor.com>'
  'Co-authored-by: Devin <devin@example.com>'
  'Co-authored-by: ChatGPT <a@example.com>'
  'Co-authored-by: Gemini <a@example.com>'
  'Co-authored-by: Someone <a@anthropic.com>'
  'Co-authored-by: Someone <a@openai.com>'
  'Co-authored-by: Someone <copilot@example.com>'
  'Co-authored-by: Someone <48+Copilot@users.noreply.github.com>'
  'Co-authored-by: Ari Mendelow <a@mendelow.me> Claude <a@example.com>'
  'Co-authored-by: claude[bot] <1+claude[bot]@users.noreply.github.com>'
  'Co-authored-by: ouro-current[bot] <1+x@users.noreply.github.com>'
  'Co-authored-by: dependabot[bot] <support@github.com>'
  "$cloud"$'\n''Co-authored-by: Claude <noreply@anthropic.com>'
  'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'$'\n'"$cloud"
)
# GitHub's pattern can't tell these from the allowed line, so check.sh is what catches them.
only_check=(
  'Co-authored-by: Copilot-CLI <cli@example.com>'
  'Co-authored-by: Someone <copilot-cli@github.com>'
  'Co-authored-by: other-agent[bot] <1+x@users.noreply.github.com>'
  "$cloud and more"
  " $cloud"
  "Co-Authored-By: ${cloud#*: }"
  'Co-authored-by: copilot-swe-agent <198982749+Copilot@users.noreply.github.com>'
  'Co-authored-by: copilot-swe-agent[bot] <1+x@users.noreply.github.com>'
  'Co-authored-by: Someone <49+Copilot@users.noreply.github.com>'
  'Co-authored-by: Claude'
  'Co-authored-by: Ari Mendelow <claude@example.com>'
  "Assisted-by: ${cloud#*: }"
)
for l in "${allowed[@]}"; do all_modes 0 "$l"; done
for l in "${refused[@]}" "${only_check[@]}"; do all_modes 1 "$l"; done
expect 1 "bytes that aren't UTF-8 don't hide a credit after them" bash -c "printf 'Caf\\351\nCo-authored-by: Claude <noreply@anthropic.com>\n' | LC_ALL=en_US.UTF-8 bash '$check' --text"
expect 1 "a NUL byte doesn't hide a credit after it" bash -c "printf 'a\\0b\nCo-authored-by: Claude <noreply@anthropic.com>\n' | bash '$check' --text"
long() { { echo 'Co-authored-by: Claude <noreply@anthropic.com>'; yes filler | head -200000; } | bash "$check" --text; }
expect 1 "a credit at the top of a very long message is found" long
mkdir "$tmp/bin3"; printf '#!/bin/sh\nexit 2\n' > "$tmp/bin3/grep"; chmod +x "$tmp/bin3/grep"
expect 1 "a search that fails is not a clean message" bash -c "echo fine | PATH='$tmp/bin3:$PATH' bash '$check' --text"

# The pattern itself. GitHub runs it in RE2; Node wants the (?i) as a flag. Nothing in it reads differently there.
rules="$here/.."
matches() { # exit 0 when the rule would let the message in, 1 when it would refuse it
  printf 'Subject\n\n%s' "$1" | node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1])).rules[0].parameters;
    if (!p.negate || p.operator !== "regex" || !p.pattern.startsWith("(?i)")) process.exit(2);
    process.exit(new RegExp(p.pattern.slice(4), "i").test(require("fs").readFileSync(0, "utf8")) ? 1 : 0)' "$rules/${2:-ruleset-cloud-line.json}"
}
for l in "${allowed[@]}"; do expect 0 "the rule lets in: $(printf %q "$l")" matches "$l"; done
for l in "${refused[@]}"; do expect 1 "the rule refuses: $(printf %q "$l")" matches "$l"; done
for l in "${only_check[@]}"; do expect 0 "the rule can't refuse, so check.sh has to: $(printf %q "$l")" matches "$l"; done
pattern() { jq -r '.rules[0].parameters.pattern' "$rules/$1"; }
for f in ruleset-queue-push.json ruleset-repo.json; do
  expect 0 "$f has the organization rule's pattern" test "$(pattern "$f")" = "$(pattern ruleset-cloud-line.json)"
done
# ouro-ui's push rule has its own version: it takes ordinary bots, refuses a bare tool name, and leaves copilot/ branches alone.
ui=ruleset-queue-push-ouro-ui.json
for l in "${allowed[@]}" 'Co-authored-by: ouro-current[bot] <1+x@users.noreply.github.com>' 'Co-authored-by: dependabot[bot] <support@github.com>'; do
  expect 0 "ouro-ui's push rule lets in: $(printf %q "$l")" matches "$l" "$ui"
done
for l in "${refused[@]}" 'Co-authored-by: Claude'; do
  case $l in *ouro-current*|*dependabot*) continue ;; esac
  expect 1 "ouro-ui's push rule refuses: $(printf %q "$l")" matches "$l" "$ui"
done
queue_branches='["~DEFAULT_BRANCH","refs/heads/gh-readonly-queue/**"]'
expect 0 "the push rule is active, has no bypass, and covers all but the default branch and the queue's own" \
  jq -e --argjson q "$queue_branches" '.enforcement == "active" and .bypass_actors == [] and .conditions.ref_name == {include: ["~ALL"], exclude: $q}' "$rules/ruleset-queue-push.json"
expect 0 "ouro-ui's push rule differs only in its pattern and in leaving copilot/ branches alone" \
  jq -e --slurpfile o "$rules/ruleset-queue-push.json" --argjson q "$queue_branches" '.conditions.ref_name.exclude == $q + ["refs/heads/copilot/**"]
    and ((.rules[0].parameters.pattern = $o[0].rules[0].parameters.pattern) | .conditions.ref_name.exclude = $q | . == $o[0])' "$rules/$ui"
expect 0 "the new rule has its own name and label, is active, has no bypass, and covers every default branch and the trial branch" \
  jq -e --slurpfile old "$rules/ruleset.json" '.name != $old[0].name and .rules[0].parameters.name != $old[0].rules[0].parameters.name
    and .enforcement == "active" and .bypass_actors == [] and .conditions.repository_name.include == ["~ALL"] and .conditions.repository_name.exclude == []
    and .conditions.ref_name == {exclude: [], include: ["~DEFAULT_BRANCH", "refs/heads/trial/cloud-credit-line"]}' "$rules/ruleset-cloud-line.json"

# apply-repo-rulesets.sh leaves a repository alone while either organization rule is switched on, and only then.
mkdir "$tmp/bin2"
cat > "$tmp/bin2/gh" <<'G'
#!/usr/bin/env bash
case "$*" in
  *"-X "*) echo "$*" >> "$FAKE_WRITES" ;;
  *"orgs/ourostack/repos"*) echo "${FAKE_REPO:-demo}" ;;
  *graphql*) echo "${FAKE_QUEUE:-}" ;;
  *"repos/ourostack/"*"/rulesets --jq "*) printf '%s' "$FAKE_RULES" | jq -r "${@: -1}" ;;
  *) exit 1 ;;
esac
G
chmod +x "$tmp/bin2/gh"
applied() { # applied <created|untouched> <name> <rulesets json>
  : > "$tmp/writes"
  PATH="$tmp/bin2:$PATH" FAKE_WRITES="$tmp/writes" FAKE_RULES="$3" bash "$rules/apply-repo-rulesets.sh" >"$tmp/out" 2>&1 || { echo "FAIL $2 (it stopped)"; cat "$tmp/out"; fails=1; return; }
  local got=untouched; ! grep -q "POST repos/ourostack/demo/rulesets" "$tmp/writes" || got=created
  if [ "$got" = "$1" ]; then echo "ok   $2"; else echo "FAIL $2 ($got, wanted $1)"; fails=1; fi
}
org_rule() { printf '{"id":%s,"name":"%s","source_type":"Organization","enforcement":"%s"}' "$1" "$2" "$3"; }
old_name=no-ai-credit-trailer new_name=$(jq -r .name "$rules/ruleset-cloud-line.json")
applied untouched "the old organization rule, switched on, is enough" "[$(org_rule 1 $old_name active)]"
applied untouched "the new organization rule, switched on, is enough" "[$(org_rule 2 "$new_name" active)]"
applied untouched "the new rule on and the old one off is enough" "[$(org_rule 1 $old_name disabled),$(org_rule 2 "$new_name" active)]"
applied created "a switched-off organization rule doesn't count" "[$(org_rule 1 $old_name disabled)]"
applied created "a rule that only evaluates doesn't count" "[$(org_rule 2 "$new_name" evaluate)]"
applied created "no organization rule means the repository gets its own" "[]"
removed() { # removed <yes|no> <name> <rulesets json>
  : > "$tmp/writes"
  PATH="$tmp/bin2:$PATH" FAKE_WRITES="$tmp/writes" FAKE_RULES="$3" bash "$rules/apply-repo-rulesets.sh" --remove >"$tmp/out" 2>&1 || { echo "FAIL $2 (it stopped)"; fails=1; return; }
  local got=no; ! grep -q "DELETE repos/ourostack/demo/rulesets/9" "$tmp/writes" || got=yes
  if [ "$got" = "$1" ]; then echo "ok   $2"; else echo "FAIL $2 ($got, wanted $1)"; fails=1; fi
}
own='{"id":9,"name":"no-ai-credit-trailer","source_type":"Repository","enforcement":"active"}'
removed yes "--remove takes a repository's own copy when an organization rule is on" "[$own,$(org_rule 2 "$new_name" active)]"
removed no "--remove keeps it when the organization rule is off" "[$own,$(org_rule 1 $old_name disabled)]"

push_file() { # push_file <repository> <PUT|POST>: the file its push rule is written from, when it has one already or not
  local has=""; [ "$2" = POST ] || has=',{"id":7,"name":"no-ai-credit-trailer-on-push"}'
  : > "$tmp/writes"
  PATH="$tmp/bin2:$PATH" FAKE_WRITES="$tmp/writes" FAKE_QUEUE=1 FAKE_REPO=$1 FAKE_RULES="[$(org_rule 2 "$new_name" active)$has]" \
    bash "$rules/apply-repo-rulesets.sh" >"$tmp/out" 2>&1
  sed -n "s|.*-X $2 repos/ourostack/$1/rulesets.* --input .*/\\([^ ]*\\) --silent|\\1|p" "$tmp/writes"
}
for how in PUT POST; do
  expect 0 "$how: a repository with a merge queue gets the common push rule" test "$(push_file demo $how)" = ruleset-queue-push.json
  expect 0 "$how: ouro-ui gets its own push rule" test "$(push_file ouro-ui $how)" = "$ui"
done

exit $fails

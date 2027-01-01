#!/usr/bin/env bash
# no-ai-trailer: fail when a commit on main credits an AI tool or a bot (Co-authored-by, Assisted-by, ...).
#   check.sh <range>      commits in the git range, e.g. before..after
#   check.sh --sweep      the recent main commits of every unarchived ourostack repository, since SINCE
#   check.sh --text       a pull request's title and body on stdin (what a default merge message would copy)
# acknowledged.txt lists historic offenders by full SHA (SHA | repo | credit | reason | fix PR); only those are skipped.
# One line may land: the credit Copilot's cloud requires on commits made there (ourostack/.github#749), character for character.
# GitHub copies a branch's co-author trailers into the squash commit unless the merge passes an explicit message.
set -euo pipefail

# Commits landed before the guard existed stay as they are: history is never rewritten.
SINCE=${SINCE:-2026-11-16T19:10:00Z}
ACK_FILE=${ACK_FILE:-$(dirname "${BASH_SOURCE[0]}")/acknowledged.txt}
acked() { [ -f "$ACK_FILE" ] && grep -q "^$1[[:space:]]*|" "$ACK_FILE"; }
AI_CREDIT='^[[:space:]]*[A-Za-z-]+-by[[:space:]]*:.*(\[bot\]|(^|[^A-Za-z0-9])(copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)([^A-Za-z]|$))'
# The whole line Copilot's cloud adds. Anything else that credits Copilot, or this with a character changed, is still flagged.
CLOUD_LINE='Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'
# Ari is a person, whatever is in front of the @ in his address.
PERSON='^[[:space:]]*[A-Za-z-]+-by[[:space:]]*:[[:space:]]*Ari Mendelow <[^<>@[:space:]]+@mendelow\.me>[[:space:]]*$'
# A dependency bot signing off its own bump is not AI credit; any co-author line still is.
DEP_BOT='^[[:space:]]*signed-off-by[[:space:]]*:[[:space:]]*(dependabot|renovate)\[bot\]'
FIX='merge with an explicit message that has no such line: gh ouro-pr merge <pr>, or gh pr merge <pr> --squash --subject "<title> (#<pr>)" --body "<body without the line>". Do not rewrite main; the next merge must be clean.'

# Whether the message on stdin is clean of AI and bot credit, reading it a line at a time. --sweep does the same in jq.
# Only a finished search that found nothing is clean: a filter that fails (a full disk, a killed grep) counts as a credit.
# Bytes, not characters, or bytes that aren't UTF-8 could hide a credit; NULs go first for the same reason.
clean() {
  local st LC_ALL=C; export LC_ALL
  tr -d '\000' | sed $'s/\r$//' | grep -avxF -e "$CLOUD_LINE" | grep -aviE "$PERSON" | grep -aiE "$AI_CREDIT" >/dev/null
  st=("${PIPESTATUS[@]}")
  [ "${st[0]}" = 0 ] && [ "${st[1]}" = 0 ] && [ "${st[2]}" -le 1 ] && [ "${st[3]}" -le 1 ] && [ "${st[4]}" = 1 ]
}

bad=0
if [ "${1:-}" = --sweep ]; then
  # The list names each default branch, so a repository costs one call: this runs every 10 minutes on an allowance its
  # repository's workflows share (ourostack/.github#1364).
  repos=$(gh api --paginate orgs/ourostack/repos --jq '.[] | select(.archived == false) | "\(.name) \(.default_branch)"')
  while read -r repo branch; do
    [ -n "$repo" ] || continue
    while read -r sha; do
      acked "$sha" && continue
      echo "::error::ourostack/$repo $branch ${sha:0:12} credits an AI tool or a bot. Fix: $FIX"; bad=1
    done < <(gh api "repos/ourostack/$repo/commits?sha=$branch&since=$SINCE&per_page=100" | jq -r --arg re "$AI_CREDIT" --arg dep "$DEP_BOT" --arg person "$PERSON" --arg cloud "$CLOUD_LINE" '
      .[] | ((.author.login // .commit.author.name // "") | ascii_downcase | . == "dependabot[bot]" or . == "renovate[bot]") as $isdep
      | select([.commit.message | split("\n")[] | sub("\r$"; "")
          | select(. != $cloud and (test($person; "i") | not) and (($isdep and test($dep; "i")) | not))]
        | any(.[]; test($re; "i"))) | .sha')
  done <<< "$repos"
elif [ "${1:-}" = --text ]; then
  if ! clean; then echo "::error::the pull request title or body credits an AI tool or a bot, and a merge would copy it to main. Fix: $FIX"; bad=1; fi
else
  range=${1:?usage: check.sh <range> | --sweep}
  for sha in $(git rev-list "$range"); do
    acked "$(git rev-parse "$sha")" && continue
    msg=$(git log -1 --format=%B "$sha")
    case "$(git log -1 --format=%an "$sha" | tr A-Z a-z)" in dependabot\[bot\]|renovate\[bot\]) msg=$(printf '%s\n' "$msg" | grep -viE "$DEP_BOT" || true) ;; esac
    if printf '%s\n' "$msg" | clean; then :; else
      echo "::error::commit ${sha:0:12} credits an AI tool or a bot: $(git log -1 --format=%s "$sha"). Fix: $FIX"; bad=1
    fi
  done
fi
exit $bad

#!/usr/bin/env bash
# Deploys $SITE with $WRANGLER so a page of either version finds its files in both (README.md). .live-site is the folder
# the last deploy put live, and .live-site-version Cloudflare's id for it; action.yml keeps both between runs.
set -euo pipefail
: "${SITE:?}" "${HASHED:?}" "${WRANGLER:?}"
[ -n "$(ls -A "$SITE/$HASHED" 2>/dev/null)" ] || { echo "::error::$SITE/$HASHED has no files: check the site and hashed inputs"; exit 1; }
live() { $WRANGLER deployments status --json | jq -er '.versions | select(length == 1) | .[0].version_id'; }

if [ -d .live-site ]; then
  mv "$SITE" .new-site
  # First the live pages, with every file only the new build has beside theirs. Only when Cloudflare says that folder is
  # still what is live: after a rollback, a deploy by hand or a lost record it isn't, and must not come back.
  if now=$(live) && [ "$now" = "$(cat .live-site-version 2>/dev/null)" ] && cp -Rp .new-site "$SITE" && cp -Rp .live-site/. "$SITE"/; then
    echo "::notice::To undo this deploy: $WRANGLER rollback $now. Without that id, wrangler goes back to the first of its two deploys."
    $WRANGLER deploy
    sleep "${WAIT:-30}"
  else
    echo "::notice::Deploying once: the folder kept from the last deploy couldn't be confirmed as the live version, or combined with this one"
  fi
  rm -rf "$SITE"
  # Then the new pages, with the newest 2,000 earlier files beside theirs.
  cp -Rp .new-site "$SITE"
  [ ! -d ".live-site/$HASHED" ] || (cd ".live-site/$HASHED" && find . -type f -exec ls -t {} + | awk -v keep="${KEEP:-2000}" 'NR <= keep') | while IFS= read -r file; do
    [ -e "$SITE/$HASHED/$file" ] || { mkdir -p "$(dirname "$SITE/$HASHED/$file")"; cp -p ".live-site/$HASHED/$file" "$SITE/$HASHED/$file"; }
  done
  rm -rf .new-site
fi
$WRANGLER deploy
rm -rf .live-site .live-site-version
cp -Rp "$SITE" .live-site
live > .live-site-version || rm -f .live-site-version

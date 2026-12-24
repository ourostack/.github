#!/usr/bin/env bash
# Deploys $SITE twice with $DEPLOY, so a page of either version finds its files in both (README.md). .live-site is the
# folder the last deploy put live, kept by action.yml between runs; without one there is a single, ordinary deploy.
set -euo pipefail
: "${SITE:?}" "${HASHED:?}" "${DEPLOY:?}"
[ -n "$(ls -A "$SITE/$HASHED" 2>/dev/null)" ] || { echo "::error::$SITE/$HASHED has no files: check the site and hashed inputs"; exit 1; }

if [ -d .live-site ]; then
  # The live pages, with the new build's files beside theirs.
  mv "$SITE" .new-site
  cp -Rp .live-site "$SITE"
  mkdir -p "$SITE/$HASHED"
  cp -Rp .new-site/"$HASHED"/. "$SITE/$HASHED"/
  $DEPLOY
  # The new pages, with the earlier files beside theirs. The build's own files are copied last, so they are the newest.
  rm -rf "$SITE"
  cp -Rp .new-site "$SITE"
  cp -Rp .live-site/"$HASHED"/. "$SITE/$HASHED"/
  cp -R .new-site/"$HASHED"/. "$SITE/$HASHED"/
  rm -rf .new-site
  (cd "$SITE/$HASHED" && find . -type f -exec ls -t {} + | tail -n +"$((${KEEP:-2000} + 1))" | while IFS= read -r old; do rm -- "$old"; done)
fi
$DEPLOY
rm -rf .live-site
cp -Rp "$SITE" .live-site

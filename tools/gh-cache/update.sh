#!/bin/bash
set -uo pipefail

export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH" GIT_TERMINAL_PROMPT=0
# launchd starts no second updater while one runs, so one that hung on a dead connection would be the last.
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=http.lowSpeedLimit GIT_CONFIG_VALUE_0=1000 GIT_CONFIG_KEY_1=http.lowSpeedTime GIT_CONFIG_VALUE_1=60
root=$HOME/.local/share/gh-cache
state=$root/state
mkdir -p "$state" "$root/releases"
attempted=$(date -u +%Y-%m-%dT%H:%M:%SZ)
target=$(sed -n '3p' "$state/attempt" 2>/dev/null || true)
reason=
result=failed
tmp=$(mktemp -d "${TMPDIR:-/tmp}/gh-cache-update.XXXXXX") || exit 1
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT

record() {
  local file=$state/attempt.new.$$
  printf '%s\n%s\n%s\n%s\n' "$attempted" "$result" "$target" "$reason" >"$file"
  mv -f "$file" "$state/attempt"
}
fail() {
  reason=${1//$'\n'/ }
  [ -n "$reason" ] || reason="update failed"
  record
  echo "gh-cache update failed: $reason" >&2
  exit 1
}

# Whether gh can check certificates itself, asked each time because this Mac or its network may have changed. launchd's PATH leaves out
# where gh usually is. The Pythons are gh's own list.
for python in /Library/Developer/CommandLineTools/usr/bin/python3 /Applications/Xcode.app/Contents/Developer/usr/bin/python3 /usr/bin/python3; do
  [ -x "$python" ] && [ -f "$root/current/certificates.py" ] || continue
  [ "$python" != /usr/bin/python3 ] || [ ! -d /System/Library ] || break
  PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" "$python" -I -S "$root/current/certificates.py" "$state/certificates" /etc/ssl/cert.pem
  break
done

remote=${GH_CACHE_REMOTE:-https://github.com/ourostack/.github.git}
git=${GH_CACHE_GIT:-git}
repo=$tmp/repo
latest=$("$git" ls-remote "$remote" refs/heads/main 2>"$tmp/error") || fail "$(head -n 1 "$tmp/error")"
target=${latest%%[[:space:]]*}
if [ -n "$target" ] && [ -f "$root/current/gh" ] && [ "$(readlink "$root/current")" = "releases/$target" ] &&
  [ "$(cat "$state/set-up" 2>/dev/null)" = "$target" ]; then
  printf '%s\n' "$target" >"$state/installed.new.$$"
  mv -f "$state/installed.new.$$" "$state/installed"
  result=current
  record
  exit 0
fi
if ! "$git" init -q "$repo" 2>"$tmp/error"; then fail "could not initialize temporary checkout"; fi
if ! "$git" -C "$repo" remote add origin "$remote" 2>"$tmp/error"; then fail "could not configure the update source"; fi
if ! "$git" -C "$repo" -c protocol.version=2 fetch --depth=1 --filter=blob:none origin refs/heads/main 2>"$tmp/error"; then
  fail "$(head -n 1 "$tmp/error")"
fi
"$git" -C "$repo" rev-parse --verify FETCH_HEAD 2>"$tmp/error" >"$tmp/commit" || fail "could not read fetched commit"
target=$(cat "$tmp/commit")
[[ "$target" =~ ^[0-9a-f]{40,64}$ ]] || fail "the fetched main reference was not a commit"
"$git" -C "$repo" cat-file -e "$target^{commit}" 2>"$tmp/error" || fail "the fetched commit is incomplete"
"$git" -C "$repo" ls-tree -r --name-only "$target" -- tools/gh-cache >"$tmp/expected" 2>"$tmp/error" || fail "could not inspect the fetched file set"
for required in tools/gh-cache/gh tools/gh-cache/gh_cache.py tools/gh-cache/api_filter.py tools/gh-cache/closest.py tools/gh-cache/rerun.py tools/gh-cache/last_failure.py tools/gh-cache/signin.py tools/gh-cache/waiting.py tools/gh-cache/waiting.jq tools/gh-cache/certificates.py tools/gh-cache/read.py tools/gh-cache/totals.py tools/gh-cache/jobs.py tools/gh-cache/run-watch.sh tools/gh-cache/reload.sh tools/gh-cache/install.sh tools/gh-cache/update.sh tools/gh-cache/status.sh; do
  grep -Fqx "$required" "$tmp/expected" || fail "the fetched commit is missing $required"
done
if ! "$git" -C "$repo" checkout --force "$target" -- tools/gh-cache 2>"$tmp/error"; then
  fail "could not check out the complete gh-cache directory"
fi
if ! "$git" -C "$repo" diff --quiet "$target" -- tools/gh-cache 2>"$tmp/error"; then
  fail "the gh-cache checkout is incomplete or does not match the commit"
fi
(cd "$repo" && find tools/gh-cache -type f -print | LC_ALL=C sort) >"$tmp/actual"
if ! diff -u "$tmp/expected" "$tmp/actual" >/dev/null 2>&1; then
  fail "the checked-out gh-cache file set does not match the commit"
fi

release=$root/releases/$target
stage=$root/releases/.new-$target-$$
rm -rf "$stage"
mkdir -p "$stage"
if ! cp -R "$repo/tools/gh-cache/." "$stage/" 2>"$tmp/error"; then
  rm -rf "$stage"
  fail "could not stage the complete gh-cache directory"
fi
(cd "$stage" && find . -type f -print | LC_ALL=C sort) >"$tmp/staged"
sed 's#^tools/gh-cache/#./#' "$tmp/expected" | LC_ALL=C sort >"$tmp/staged-expected"
if ! diff -u "$tmp/staged-expected" "$tmp/staged" >/dev/null 2>&1; then
  rm -rf "$stage"
  fail "the staged gh-cache file set is incomplete"
fi
if ! diff -qr "$repo/tools/gh-cache" "$stage" >/dev/null 2>&1; then
  rm -rf "$stage"
  fail "the staged gh-cache files do not match the fetched commit"
fi
for file in "$stage"/*.sh "$stage"/gh; do
  [ ! -f "$file" ] || bash -n "$file" || { rm -rf "$stage"; fail "a shell file in the fetched commit is invalid"; }
done
chmod 755 "$stage/gh" "$stage/gh-cache" "$stage/update.sh" "$stage/status.sh"
if [ ! -e "$release" ]; then mv "$stage" "$release"; else rm -rf "$stage"; touch "$release"; fi
touch "$root/releases/$(basename "$(readlink "$root/current" 2>/dev/null || echo "$target")")" 2>/dev/null
link=$root/current.new.$$
ln -s "releases/$target" "$link" || fail "could not prepare the atomic version switch"
if [ "$(uname -s)" = Darwin ]; then
  mv -fh "$link" "$root/current" || fail "could not activate the fetched commit"
else
  mv -fT "$link" "$root/current" || fail "could not activate the fetched commit"
fi
printf '%s\n' "$target" >"$state/installed.new.$$"
mv -f "$state/installed.new.$$" "$state/installed"
/bin/bash "$root/current/install.sh" --set-up 2>"$tmp/error" || fail "the new version is in use, but setting it up failed: $(head -n 1 "$tmp/error")"
cat "$tmp/error" >&2
printf '%s\n' "$target" >"$state/set-up"
# Old versions go after a day, by when nothing can still be starting from one.
find "$root/releases" -mindepth 1 -maxdepth 1 ! -name "$target" -mtime +0 -exec rm -rf {} + 2>/dev/null
result=current
reason=
record
echo "gh-cache is current at $target"

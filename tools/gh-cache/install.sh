#!/bin/bash
# Installs or updates gh-cache for this user. README.md says what it does.
#   curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
set -euo pipefail

share=$HOME/.local/share/gh-cache
bin=$share/bin
local_gh=$HOME/.local/bin/gh
plist=$HOME/Library/LaunchAgents/bot.ouro.gh-cache.update.plist
start='# >>> gh-cache PATH >>>'
end='# <<< gh-cache PATH <<<'

path_files() {
  printf '%s\n' "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.zlogin" "$HOME/.bashrc"
  local file found=
  for file in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
    if [ -f "$file" ]; then printf '%s\n' "$file"; found=1; fi
  done
  # bash reads only the first of those three, so making one that isn't there would switch off another that is.
  [ -n "$found" ] || printf '%s\n' "$HOME/.profile"
}

# Fails when a block has no end, because then nothing says which of the lines after it are ours.
without_block() { awk -v start="$start" -v end="$end" '$0 == start { bad = bad || skip; skip=1; next } $0 == end { skip=0; next } !skip; END { exit (bad || skip) }' "$1"; }

# Whether a gh is a copy of ours: the second line of every version names gh_cache.py.
ours() { [ -f "$1" ] && awk 'NR == 2 { found = /gh_cache\.py/; exit } END { exit !found }' "$1"; }

job=gui/$(id -u)/bot.ouro.gh-cache.update
# launchctl, for half a minute at most, because it can hang, and Control-C doesn't always reach it here.
ask() {
  if [ -x /usr/bin/perl ]; then /usr/bin/perl -e 'alarm 30; exec @ARGV' launchctl "$@"; else launchctl "$@"; fi
}
turned_off() { grep -Eq '"bot\.ouro\.gh-cache\.update" => (disabled|true)' <<<"$(ask print-disabled "${job%/*}" 2>/dev/null)"; }
# The file the loaded updater came from, or nothing. launchd knows a job by its name alone, whichever home folder it came from, so in a
# throwaway home, such as a test's, it's this user's real updater that is loaded.
loaded_from() { { ask print "$job" 2>/dev/null || true; } | sed -n 's/^[[:space:]]*path = //p'; }

# Deletes the updater's file, first so that a gh running just now has nothing to load again, and unloads the updater if it came from that
# file or from a home folder that no longer exists. An update running just then can write the file again until it's unloaded.
remove_updater() {
  rm -f "$plist"
  command -v launchctl >/dev/null 2>&1 || return 0
  local from
  from=$(loaded_from)
  if [ -n "$from" ] && { [ ! -e "$from" ] || [ "$from" -ef "$plist" ]; }; then ask bootout "$job" >/dev/null 2>&1 || true; fi
  rm -f "$plist"
}

damaged() { echo "$1 was left as it is: its gh-cache block has lost its last line, \"$end\". Put that back or take the block out, then run this again." >&2; }

write_path_block() {
  local file=$1 body block output
  body=$(mktemp)
  block=$(mktemp)
  output=$(mktemp)
  if ! without_block "$file" >"$body"; then damaged "$file"; rm -f "$body" "$block" "$output"; return; fi
  cat >"$block" <<'EOF'
# >>> gh-cache PATH >>>
_gh_cache_bin="$HOME/.local/share/gh-cache/bin"
_gh_cache_rest=${PATH-}
_gh_cache_front=$_gh_cache_bin
while :; do
  case $_gh_cache_rest in
    *:*) _gh_cache_entry=${_gh_cache_rest%%:*}; _gh_cache_rest=${_gh_cache_rest#*:}; _gh_cache_more=1 ;;
    *) _gh_cache_entry=$_gh_cache_rest; _gh_cache_more=0 ;;
  esac
  if [ "$_gh_cache_entry" != "$_gh_cache_bin" ]; then
    _gh_cache_front=$_gh_cache_front:$_gh_cache_entry
  fi
  [ "$_gh_cache_more" -eq 1 ] || break
done
PATH=$_gh_cache_front
export PATH
unset _gh_cache_bin _gh_cache_rest _gh_cache_front _gh_cache_entry _gh_cache_more
# <<< gh-cache PATH <<<
EOF
  # Last, so that nothing in the file goes ahead of it. A .bashrc often stops early for a shell nobody types in, so there it's first too.
  { case $file in */.bashrc) cat "$block" ;; esac; cat "$body" "$block"; } >"$output"
  cmp -s "$output" "$file" || cat "$output" >"$file"
  rm -f "$body" "$block" "$output"
}

if [ "${1:-}" = --uninstall ]; then
  remove_updater
  while IFS= read -r file; do
    [ -f "$file" ] || continue
    tmp=$(mktemp)
    if ! without_block "$file" >"$tmp"; then damaged "$file"
    elif [ -s "$tmp" ] || [ -L "$file" ]; then cat "$tmp" >"$file"; else rm -f "$file"; fi
    rm -f "$tmp"
  done < <(path_files)
  if ours "$local_gh"; then rm -f "$local_gh"; fi
  rm -rf "$share"
  remove_updater # again, for a gh that had read the file just before it went
  echo "Removed gh-cache and its PATH entries."
  exit 0
fi

# The updater runs --set-up from each new version, so a change to anything below arrives by itself too.
if [ "${1:-}" != --set-up ]; then
  mkdir -p "$share"
  script=${BASH_SOURCE[0]:-}
  if [ -n "$script" ] && [ -f "$(dirname "$script")/update.sh" ]; then
    updater=$(dirname "$script")/update.sh # run from a clone
  else
    updater=$(mktemp)
    trap 'rm -f "$updater"' EXIT
    curl -fsSL "https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/update.sh" -o "$updater"
  fi
  if ! /bin/bash "$updater"; then
    echo "gh-cache was not installed; the previous working copy, if any, was left in place." >&2
    exit 1
  fi
  /bin/bash "$share/current/install.sh" --set-up --load
  exit
fi

mkdir -p "$bin"
for name in gh gh-cache; do
  [ "$(readlink "$bin/$name")" != "../current/$name" ] || continue
  # Renamed into place, so that there is a gh at every moment.
  ln -sfn "../current/$name" "$bin/$name.new"
  if [ "$(uname -s)" = Darwin ]; then mv -fh "$bin/$name.new" "$bin/$name"; else mv -fT "$bin/$name.new" "$bin/$name"; fi
done
cat >"$bin/update" <<'EOF'
#!/bin/bash
exec /bin/bash "$HOME/.local/share/gh-cache/current/update.sh"
EOF
chmod 755 "$bin/update"

# Earlier versions were installed at ~/.local/bin/gh, and a daemon's own PATH may still find gh there. It becomes a way into this one,
# so it can't fall behind. Anybody else's program there is left alone.
if ours "$local_gh"; then
  cat >"$local_gh.new" <<'EOF'
#!/bin/bash
# The way into gh-cache for anything that still finds gh here. gh_cache.py and the rest are in ~/.local/share/gh-cache.
exec "$HOME/.local/share/gh-cache/bin/gh" "$@"
EOF
  chmod 755 "$local_gh.new"
  mv -f "$local_gh.new" "$local_gh"
  rm -f "$share/gh_cache.py" "$share/closest.py"
fi

while IFS= read -r file; do
  touch "$file"
  write_path_block "$file"
done < <(path_files)

mkdir -p "$(dirname "$plist")" "$HOME/.cache/gh-cache"
cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>bot.ouro.gh-cache.update</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$bin/update</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>900</integer>
  <key>StandardOutPath</key><string>$HOME/.cache/gh-cache/update.log</string>
  <key>StandardErrorPath</key><string>$HOME/.cache/gh-cache/update.log</string>
</dict>
</plist>
EOF
if [ "${2:-}" = --load ] && command -v launchctl >/dev/null 2>&1; then
  from=$(loaded_from)
  if [ -f "$from" ] && ! [ "$from" -ef "$plist" ]; then
    echo "The updater loaded for this user is another home folder's ($from), so it was left alone, and this copy won't stay up to date." >&2
  elif turned_off; then
    echo "The updater is turned off, so this copy won't stay up to date. To turn it on, run: launchctl enable $job" >&2
  else
    tries=5
    if ask print "$job" >/dev/null 2>&1; then
      # Stopped between unloading and loading, it would stay unloaded, so Control-C and the like wait. bootout can still be finishing
      # when it returns, and bootstrap fails until it has, which takes as long as a running updater needs to end.
      tries=30
      trap '' HUP INT TERM
      ask bootout "$job" >/dev/null 2>&1 || true # by name, since one loaded from a home folder that has gone keeps this one out
    fi
    limit=$((SECONDS + 30))
    for ((try = 1; try <= tries && SECONDS <= limit; try++)); do
      if ask bootstrap "${job%/*}" "$plist" 2>/dev/null; then try=0; break; fi
      [ "$try" != 5 ] || [ "$tries" = 5 ] || echo "Waiting up to half a minute for the updater that was running to end." >&2
      sleep 1
    done
    trap - HUP INT TERM
    # A bootout that failed leaves it loaded.
    if [ "$try" != 0 ] && ! ask print "$job" >/dev/null 2>&1; then
      echo "The updater isn't running, so this copy won't stay up to date. Run install.sh again while this user is logged in at the Mac." >&2
    fi
  fi
fi
[ "${2:-}" != --load ] || echo "Installed gh-cache at $bin/gh. Run 'gh-cache status' to check this machine."

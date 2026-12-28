#!/bin/bash
# Installs or updates gh-cache for this user. README.md says what it does.
#   curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
set -euo pipefail

share=$HOME/.local/share/gh-cache
bin=$share/bin
plist=$HOME/Library/LaunchAgents/bot.ouro.gh-cache.update.plist
start='# >>> gh-cache PATH >>>'
end='# <<< gh-cache PATH <<<'

path_files() {
  printf '%s\n' "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.zlogin"
  printf '%s\n' "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"
}

write_path_block() {
  local file=$1 body block output
  body=$(mktemp)
  block=$(mktemp)
  output=$(mktemp)
  awk -v start="$start" -v end="$end" '$0 == start { skip=1; next } $0 == end { skip=0; next } !skip' "$file" >"$body"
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
  { cat "$block"; cat "$body"; } >"$output"
  cat "$output" >"$file"
  rm -f "$body" "$block" "$output"
}

if [ "${1:-}" = --uninstall ]; then
  if command -v launchctl >/dev/null 2>&1 && [ -f "$plist" ]; then
    launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  fi
  for file in "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
    [ -f "$file" ] || continue
    tmp=$(mktemp)
    awk -v start="$start" -v end="$end" '$0 == start { skip=1; next } $0 == end { skip=0; next } !skip' "$file" >"$tmp"
    cat "$tmp" >"$file"
    rm -f "$tmp"
  done
  rm -f "$plist" "$bin/gh" "$bin/gh-cache" "$bin/update"
  rm -rf "$share"
  echo "Removed gh-cache and its PATH entries. The existing ~/.local/bin/gh was not changed."
  exit 0
fi

mkdir -p "$share" "$bin"
updater=$share/current/update.sh
if [ ! -f "$updater" ]; then
  here=$(dirname "${BASH_SOURCE[0]:-}")
  if [ -f "$here/update.sh" ]; then
    updater=$here/update.sh
  else
    updater=$share/update.bootstrap.sh
    curl -fsSL "https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/update.sh" -o "$updater"
    chmod 700 "$updater"
  fi
fi
/bin/bash "$updater"
if [ ! -f "$share/current/gh" ] || [ ! -f "$share/current/gh_cache.py" ]; then
  echo "gh-cache was not installed; the previous working copy, if any, was left in place." >&2
  exit 1
fi

ln -sfn ../current/gh "$bin/gh"
ln -sfn ../current/gh-cache "$bin/gh-cache"
cat >"$bin/update" <<'EOF'
#!/bin/bash
exec /bin/bash "$HOME/.local/share/gh-cache/current/update.sh"
EOF
chmod 755 "$bin/update"

while IFS= read -r file; do
  touch "$file"
  write_path_block "$file"
done < <(path_files | sort -u)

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
if command -v launchctl >/dev/null 2>&1; then
  launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$plist" || echo "Could not load the updater; run install.sh again from a logged-in session." >&2
fi
echo "Installed gh-cache at $bin/gh. Run 'gh-cache status' to check this machine."

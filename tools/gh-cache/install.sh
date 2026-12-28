#!/bin/bash
# Puts the cache in front of gh for this user, or brings it up to date. Run it again any time. README.md says what it does.
#   curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache/install.sh | bash
# To take it out: rm ~/.local/bin/gh
set -euo pipefail
from=https://raw.githubusercontent.com/ourostack/.github/main/tools/gh-cache
bin=$HOME/.local/bin share=$HOME/.local/share/gh-cache
mkdir -p "$bin" "$share"
if [ -e "$bin/gh" ] && ! grep -q 'gh_cache\.py' "$bin/gh"; then echo "$bin/gh is there already and isn't this, so nothing was changed." >&2; exit 1; fi
here=$(dirname "${BASH_SOURCE[0]:-}")
get() { # beside this script when it was run from a clone, or from GitHub
  if [ -f "$here/gh_cache.py" ] && [ -f "$here/gh" ]; then cp "$here/$1" "$2.new"; else curl -fsSL "$from/$1" -o "$2.new"; fi
}
get gh_cache.py "$share/gh_cache.py"; get closest.py "$share/closest.py"; get gh "$bin/gh"
chmod 755 "$bin/gh.new"
# The parts that do the work go first, so gh is never without them.
mv "$share/gh_cache.py.new" "$share/gh_cache.py"; mv "$share/closest.py.new" "$share/closest.py"; mv "$bin/gh.new" "$bin/gh"
"$bin/gh" --version >/dev/null
found=$(command -v gh || true)
[ "$found" = "$bin/gh" ] || echo "Installed, but this shell finds ${found:-no gh} first. Put $bin ahead of it in PATH, or nothing changes."
echo "Done: $bin/gh"

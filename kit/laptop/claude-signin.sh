#!/bin/bash
# Keeps Claude's sign-in on this Mac in a file, so a locked login keychain doesn't stop lanes: puts claude-from-file in front of claude
# and cswap in new shells, and installs claude-headless, which uses it. Safe to run again. To undo it, take the claude-signin line out of ~/.zshrc and ~/.zshenv.
set -euo pipefail
KIT=$(cd "$(dirname "$0")" && pwd) S=$HOME/.local/share/claude-signin
mkdir -p "$S/bin" "$HOME/.local/bin"
put() { install -m 755 "$KIT/$1" "$2.new" && mv "$2.new" "$2"; }  # a claude starting now still reads a whole one
put claude-signin-to-file.py "$S/claude-signin-to-file.py"
for n in claude cswap; do put claude-from-file "$S/bin/$n"; done
put claude-headless "$HOME/.local/bin/claude-headless"
for f in .zshenv .zshrc; do  # .zshrc puts other folders first, so it has to come last there too
  grep -q claude-signin/bin "$HOME/$f" 2>/dev/null || printf '\n# Claude works while the login keychain is locked (arimendelow/desk#575)\nexport PATH="$HOME/.local/share/claude-signin/bin:$PATH"\n' >> "$HOME/$f"
done
# Now, while the keychain is open. A Mac with no account yet gets the file at its first start of Claude.
/usr/bin/python3 "$S/claude-signin-to-file.py" || echo "Claude still needs the login keychain open here. Run this again once an account is in it."

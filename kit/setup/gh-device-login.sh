#!/bin/bash
set -u
H=$1; U=$2
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin GH_BROWSER=true GH_NO_UPDATE_NOTIFIER=1
ROOT=~/mini-setup/gh-flow; D=$ROOT/$H/$U
mkdir -p "$ROOT"; chmod 700 "$ROOT"
saved(){ local said; said=$(/usr/bin/python3 "$(dirname "$0")/gh-signin-to-file.py" "$H" --says "$U" 2>/dev/null); echo "${said:-unclear}"; }
case $(saved) in
  works) rm -f "$D/hosts.yml"; echo "DONE $H $U (already signed in)"; exit 0;;
  refused) echo "NOTE $H $U: GitHub refuses the saved sign-in, so this starts a new one. If another session is already repairing it, stop this one";;
  none) ;;
  *) echo "FAIL $H $U: couldn't ask GitHub whether the saved sign-in works, so no new one was started. Is GitHub in reach, or the login keychain locked?"; exit 3;;
esac
left=none; [ -f "$D/hosts.yml" ] && left=$(GH_CONFIG_DIR="$D" saved)
[ "$left" = unclear ] && { echo "FAIL $H $U: an approved sign-in waits in $D, but GitHub can't be asked about it now. Run this again later"; exit 3; }
if [ "$left" != works ]; then
[ -e "$D" ] && mv "$D" ~/.Trash/"gh-flow-$U-at-$H-$(date +%s)"
mkdir -p "$D"; chmod 700 "$D"
GH_CONFIG_DIR="$D" gh auth login --hostname "$H" --git-protocol https --web --insecure-storage --clipboard=false --scopes workflow </dev/null 2>&1 \
  | while IFS= read -r line; do
      # "First copy your one-time code: ABCD-1234", or since gh put it on the clipboard itself, "One-time code (ABCD-1234) copied to clipboard".
      [[ $line =~ [Oo]ne-time\ code:?\ \(?([A-Z0-9]{4}-[A-Z0-9]{4}) ]] && echo "CODE ${BASH_REMATCH[1]} https://$H/login/device"
      case "$line" in *gh?_*) ;; *) echo "$line" >> "$D/log";; esac
    done
fi
GOT=$(GH_CONFIG_DIR="$D" gh api --hostname "$H" user --jq .login 2>/dev/null)
[ -n "$GOT" ] || { echo "FAIL $H $U: GitHub didn't say who signed in. Its log is in $D. If gh saved a sign-in there, the next run uses it"; exit 1; }
if [ "$GOT" != "$U" ]; then
  echo "WRONG $H wanted $U, approved as $GOT"
  rm -f "$D/hosts.yml"; mv "$D" ~/.Trash/"gh-flow-$U-at-$H-wrong-$(date +%s)"; exit 4
fi
/usr/bin/python3 "$(dirname "$0")/gh-signin-to-file.py" "$H" --from "$D" 2>> "$D/log"; took=$?
[ $took = 3 ] && { echo "FAIL $H $U: the new sign-in is in gh's file, but GitHub couldn't be asked about it. Run this again later"; exit 3; }
if [ $took = 0 ]; then
  rm -f "$D/hosts.yml"  # the flow's own copy
  echo "$H/$U" > "$D/done"; mv "$D" ~/.Trash/"gh-flow-$U-at-$H-imported-$(date +%s)"
  echo "DONE $H $U"; exit 0
fi
echo "FAIL $H $U: signed in, but gh doesn't work with it from its own file (see $D/log)"; exit 1

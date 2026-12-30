#!/bin/bash
# reload.sh <state folder> <plist>: loads the updater again when it has stopped. gh starts it in the background, where nobody sees what
# it says, so what a person should know goes in state/stopped, which gh shows on a terminal.
state=$1 plist=$2
PATH=$PATH:/usr/bin:/bin:/usr/sbin:/sbin
job=gui/$(/usr/bin/id -u)/bot.ouro.gh-cache.update

# launchctl, for a minute at most, so that one that hangs doesn't leave more and more of these behind.
ask() {
  if [ -x /usr/bin/perl ]; then /usr/bin/perl -e 'alarm($ENV{GH_CACHE_LAUNCHCTL_SECONDS} || 60); exec @ARGV' launchctl "$@"; else launchctl "$@"; fi
}
# A sandbox may not load it, and launchctl gives every failure the same number. But a sandbox may not start another one either, which
# gives 71.
sandboxed() { sandbox-exec -p '(version 1)(allow default)' /usr/bin/true; [ "$?" = 71 ]; }
fine() { rm -f "$state/stopped"; exit 0; }
stopped() { [ ! -e "$plist" ] || printf 'gh-cache: %s\n' "$1" >"$state/stopped"; exit 0; } # with no plist, it was uninstalled just now

[ -e "$plist" ] || exit 0
mkdir -p "$state"
# After a sandbox was refused, every command looks whether it's in one too, so that the first one outside loads it.
if [ -e "$state/refused" ]; then
  ! sandboxed || exit 0
  rm -f "$state/refused"
fi
echo >"$state/checked" || exit 0 # before it asks, so that commands started meanwhile don't ask too

tries=1
if about=$(ask print "$job"); then
  from=$(sed -n 's/^[[:space:]]*path = //p' <<<"$about")
  # launchd knows a job by its name alone, so another home folder's can be loaded in this one's place.
  if [ -z "$from" ] || [ "$from" -ef "$plist" ]; then fine; fi
  if [ -e "$from" ]; then
    stopped "this Mac gets no new versions here, because the updater that's loaded is another home folder's: $from"
  fi
  ask bootout "$job" # that home folder has gone
  tries=20 # it can still be ending when bootout returns
fi
while :; do
  ! ask bootstrap "${job%/*}" "$plist" || fine
  tries=$((tries - 1))
  [ "$tries" -gt 0 ] || break
  sleep 1
done
# Another gh, or an install, may have loaded it in between.
if about=$(ask print "$job"); then
  from=$(sed -n 's/^[[:space:]]*path = //p' <<<"$about")
  if [ -z "$from" ] || [ "$from" -ef "$plist" ]; then fine; fi
fi
if sandboxed; then
  echo >"$state/refused"
  rm -f "$state/checked"
  exit 0
fi
if ask print-disabled "${job%/*}" | grep -Eq '"bot\.ouro\.gh-cache\.update" => (disabled|true)'; then
  stopped "its updater is turned off, so this Mac gets no new versions. To turn it on: launchctl enable $job"
fi
stopped "its updater has stopped and couldn't be loaded again, so this Mac gets no new versions. To see why: launchctl bootstrap ${job%/*} $plist"

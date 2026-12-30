#!/bin/bash
# Tries gh-cache's updater repair against the real launchd. Only for a throwaway GitHub Mac.
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only on a GitHub machine"; exit 1; }
set -u
src=$PWD
t=$RUNNER_TEMP
share=$HOME/.local/share/gh-cache
state=$share/state
gh=$share/bin/gh
job=gui/$(id -u)/bot.ouro.gh-cache.update
plist=$HOME/Library/LaunchAgents/bot.ouro.gh-cache.update.plist
https=https://github.com/ourostack/.github.git

loaded() { launchctl print "$job" >/dev/null 2>&1; }
old() { touch -t "$(date -v-3H +%Y%m%d%H%M)" "$state/attempt"; }
fresh() { [ -z "$(find "$state/attempt" -mmin +120)" ]; }
check() { local what=$1; shift; if "$@"; then echo "PASS $what"; else echo "FAIL $what"; fi; }
not() { ! "$@"; }
# How many seconds until this is true, at most $1.
within() { local max=$1 n=0; shift; until "$@"; do n=$((n + 1)); [ "$n" -le "$max" ] || return 1; sleep 1; done; echo "FACT true after ${n}s: $*"; }
both() { loaded && fresh; }
stop() { launchctl bootout "$job" 2>/dev/null; within 30 not loaded >/dev/null; rm -f "$state/stopped" "$state/checked"; old; }
# What a command says when its error stream is a terminal.
tty_gh() { script -q /dev/null "$@" 2>&1 | tr -d '\r\004\010' | sed 's/^\^D//'; }

echo "== machine"; sw_vers; echo "FACT session: $(launchctl managername)"
# The launchd job reads the same git settings, so it takes these files as main and never the published ones.
git clone -q --bare "$src" "$t/remote.git"
git -C "$t/remote.git" update-ref refs/heads/main "$(git rev-parse HEAD)"
git -C "$t/remote.git" config uploadpack.allowFilter true
git -C "$t/remote.git" config uploadpack.allowAnySHA1InWant true
git config --global url."file://$t/remote.git".insteadOf "$https"

echo "== 1. install"
bash tools/gh-cache/install.sh; code=$?; echo "exit $code"
[ "$code" = 0 ] || { echo "FAIL the trial's own setup: nothing after this was tried"; exit 1; }
[ "$(uname -s)" = Darwin ] || { echo "PASS the trial's own setup, on Linux"; cmp tools/gh-cache/gh "$gh"; exit; }
check "installed and loaded" within 30 both
echo "FACT gh is this branch's: $(cmp -s tools/gh-cache/gh "$gh" && echo yes || echo no)"

echo "== 1b. a throwaway home's install and uninstall, as this tool's tests do"
for which in before after; do
  loaded || launchctl bootstrap "gui/$(id -u)" "$plist"; within 30 both >/dev/null
  if [ $which = before ]; then script=$src/install-before.sh; else script=$src/tools/gh-cache/install.sh; fi
  mkdir -p "$t/home-$which"
  HOME=$t/home-$which bash "$script" --set-up; HOME=$t/home-$which bash "$script" --uninstall
  echo "FACT $which this change, the real updater is still loaded: $(loaded && echo yes || echo no)"
done
check "a throwaway home leaves the real updater loaded" loaded
mkdir -p "$t/home-load"; HOME=$t/home-load bash "$src/tools/gh-cache/install.sh" --set-up --load
check "also when it loads its own" test "$(launchctl print "$job" | sed -n 's/^[[:space:]]*path = //p')" = "$plist"
loaded || launchctl bootstrap "gui/$(id -u)" "$plist"; git checkout -q . 
echo "running main's own test on this Mac:"
git worktree add -q --detach "$t/main" HEAD && cp "$src/install-before.sh" "$t/main/tools/gh-cache/install.sh" && cp "$src/test-before.py" "$t/main/tools/gh-cache/test/test.py"
python3 "$t/main/tools/gh-cache/test/test.py" -k a_block_without_its_end 2>&1 | tail -3
echo "FACT after main's test, the real updater is still loaded: $(loaded && echo yes || echo no)"
loaded || launchctl bootstrap "gui/$(id -u)" "$plist"

echo "== 2. stopped, then any gh command"
stop; check "it is stopped first" not loaded
"$gh" --version >"$t/out" 2>"$t/err"; echo "exit $?"
"$(/usr/bin/which -a gh | grep -v gh-cache | head -1)" --version >"$t/real" 2>&1
check "output is the real gh's" cmp -s "$t/out" "$t/real"
check "nothing on the error stream" test ! -s "$t/err"
check "loaded and has run" within 60 both

echo "== 2b. a terminal that closes as soon as gh ends, 20 times"
missed=0
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  stop; tty_gh "$gh" --version >/dev/null; within 5 loaded >/dev/null || missed=$((missed + 1))
done
echo "FACT not loaded within 5s: $missed of 20"; check "loaded every time" test "$missed" = 0

echo "== 3. twelve gh commands at once"
stop
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do "$gh" --version >/dev/null 2>>"$t/err3" & done; wait
check "loaded and has run" within 60 both
check "none of them said anything" test ! -s "$t/err3"
check "none noted a failure" test ! -e "$state/stopped"

echo "== 4. over SSH"
sudo launchctl enable system/com.openssh.sshd; sudo launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist 2>&1; sudo systemsetup -f -setremotelogin on 2>&1
sudo dseditgroup -o edit -a "$USER" -t user com.apple.access_ssh 2>&1
mkdir -p ~/.ssh; chmod 700 ~/.ssh; ssh-keygen -q -t ed25519 -N '' -f "$t/key"; cat "$t/key.pub" >>~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys; chmod go-w "$HOME"
far() { ssh -i "$t/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$@"; }
echo "FACT session over SSH: $(far "$USER@localhost" launchctl managername)"
stop; far "$USER@localhost" "$gh --version" 2>&1
check "loaded and has run, from SSH" within 60 both
echo "installing over SSH:"; far "$USER@localhost" "bash $share/current/install.sh --set-up --load"
check "still loaded after an install over SSH" within 30 loaded

launchctl bootstrap "gui/$(id -u)" "$plist" >"$t/said" 2>&1; echo "FACT already loaded, launchctl bootstrap: $? $(head -1 "$t/said")"

echo "== 5. a sandboxed shell"
cat >"$t/strict.sb" <<E
(version 1)(deny default)(allow process*)(allow signal)(allow sysctl-read)(allow file-read*)(allow ipc*)
(allow file-write* (literal "/dev/null") (literal "/dev/tty") (subpath "/private/tmp") (subpath "/private/var/folders"))
E
cat >"$t/home.sb" <<E
(version 1)(deny default)(allow process*)(allow signal)(allow sysctl-read)(allow file-read*)(allow ipc*)(allow file-write*)(allow file-ioctl)
E
cat >"$t/loose.sb" <<E
(version 1)(allow default)(deny network*)(deny file-write* (subpath "$HOME"))
E
for box in strict home loose; do
  echo "-- $box"
  stop
  sandbox-exec -f "$t/$box.sb" launchctl print "$job" >"$t/said" 2>&1; echo "FACT $box, launchctl print of a stopped job: $? $(head -1 "$t/said")"
  sandbox-exec -f "$t/$box.sb" launchctl bootstrap "gui/$(id -u)" "$plist" >"$t/said" 2>&1; echo "FACT $box, launchctl bootstrap: $? $(head -1 "$t/said")"
  sandbox-exec -f "$t/$box.sb" "$gh" --version >"$t/out" 2>"$t/err"; echo "exit $?"
  check "$box: nothing on the error stream" test ! -s "$t/err"
  sleep 5
  echo "FACT $box: loaded from the sandbox: $(loaded && echo yes || echo no); noted as failed: $([ -e "$state/stopped" ] && echo yes || echo no)"
  "$gh" --version >/dev/null
  check "$box: the next command outside loads it" within 10 loaded
  # Loaded, with an old attempt, as a Mac is when it has just woken: a sandboxed command must not say it has stopped.
  loaded || launchctl bootstrap "gui/$(id -u)" "$plist"
  within 30 both >/dev/null; rm -f "$state/stopped" "$state/checked"; old
  sandbox-exec -f "$t/$box.sb" launchctl print "$job" >"$t/said" 2>&1; echo "FACT $box, launchctl print of a loaded job: $? $(head -1 "$t/said")"
  sandbox-exec -f "$t/$box.sb" "$gh" --version >/dev/null 2>&1; sleep 4
  tty_gh "$gh" --version >"$t/tty"
  check "$box: no false word that a loaded updater has stopped" not grep -q 'updater has stopped' "$t/tty"
done

echo "== 6. turned off on purpose"
stop; launchctl disable "$job"; stop
launchctl bootstrap "gui/$(id -u)" "$plist" >"$t/said" 2>&1; echo "FACT disabled, launchctl bootstrap: $? $(head -1 "$t/said")"
tty_gh "$gh" --version >"$t/tty1"; within 10 test -e "$state/stopped"
tty_gh "$gh" --version >"$t/tty2"; cat "$t/tty2"
check "the first says nothing" not grep -q 'updater has stopped' "$t/tty1"
check "the next says so on a terminal" grep -q 'updater has stopped' "$t/tty2"
"$gh" --version >/dev/null 2>"$t/err"; check "and nothing to a pipe" test ! -s "$t/err"
check "it stays off" not loaded
launchctl enable "$job"; touch -t "$(date -v-15M +%Y%m%d%H%M)" "$state/checked"
"$gh" --version >/dev/null; check "turned on again, it loads" within 60 both
tty_gh "$gh" --version >"$t/tty3"; check "and the message is gone" not grep -q 'updater has stopped' "$t/tty3"

echo "== 7. installing while the updater runs"
cat >"$t/stubborn" <<'E'
trap '' TERM INT HUP
echo $$ >"$RUNNER_TEMP_/running"
for i in $(seq 1 600); do sleep 0.2; done
E
busy() { # the updater now runs something that ends when asked, or never does until launchd kills it
  rm -f "$t/running"
  if [ "$1" = stubborn ]; then printf '#!/bin/bash\nRUNNER_TEMP_=%s exec /bin/bash %s/stubborn\n' "$t" "$t" >"$share/bin/update"
  else printf '#!/bin/bash\necho $$ >%s/running\nexec sleep 120\n' "$t" >"$share/bin/update"; fi
  launchctl kickstart -k "$job"; within 40 test -s "$t/running"
}
for kind in polite stubborn; do
  busy $kind; from=$(date +%s)
  bash "$share/current/install.sh" --set-up --load; echo "exit $?"
  echo "TIME $kind: install took $(($(date +%s) - from))s"
  check "$kind: loaded afterwards" loaded
  old; launchctl kickstart "$job"; check "$kind: and it runs" within 60 both
done

echo "== 8. an install stopped halfway, while the updater won't end"
for name in INT TERM HUP; do
  busy stubborn
  python3 - "$share/current/install.sh" $name <<'E'
import os, signal, subprocess, sys, time
p = subprocess.Popen(["/bin/bash", sys.argv[1], "--set-up", "--load"], start_new_session=True, preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
time.sleep(4); os.killpg(p.pid, getattr(signal, "SIG" + sys.argv[2])); print("ended", p.wait())
E
  check "$name: loaded afterwards" within 5 loaded
done

echo "== 9. what a gh command costs"
cat >"$t/fakegh" <<'E'
#!/bin/sh
exit 0
E
mkdir -p "$t/real" 2>/dev/null || { rm -f "$t/real"; mkdir -p "$t/real"; }; cp "$t/fakegh" "$t/real/gh"; chmod 755 "$t/real/gh"
mkdir -p "$t/before/bin"; cp -R "$share/current/." "$t/before/current"; git show origin-main-gh:tools/gh-cache/gh >"$t/before/current/gh" 2>/dev/null || cp "$src/gh-before" "$t/before/current/gh"
chmod 755 "$t/before/current/gh"; ln -s ../current/gh "$t/before/bin/gh"
within 60 both >/dev/null; touch "$state/attempt"
cat >"$t/time.py" <<'E'
import os, statistics, subprocess, sys, time
new, before, real, attempt = sys.argv[1:]
env = dict(os.environ, PATH=real + ":/usr/bin:/bin")
def once(g):
    s = time.perf_counter(); subprocess.run([g, "--version"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); return (time.perf_counter() - s) * 1000
for name, age in (("updater fine", 60), ("last attempt old, updater loaded", 10800)):
    os.utime(attempt, (time.time() - age,) * 2)
    a, b = [], []
    for i in range(300): b.append(once(before)); a.append(once(new))
    a, b = a[20:], b[20:]
    print("TIME %s: before %.1f ms, after %.1f ms (medians of %d); slowest tenth %.1f and %.1f" % (name, statistics.median(b), statistics.median(a), len(a), sorted(b)[-28], sorted(a)[-28]))
E
python3 "$t/time.py" "$gh" "$t/before/bin/gh" "$t/real" "$state/attempt"

echo "== 10. uninstall"
bash tools/gh-cache/install.sh --uninstall
check "unloaded and gone" not loaded
check "no plist left" test ! -e "$plist"

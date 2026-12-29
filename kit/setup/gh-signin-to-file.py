#!/usr/bin/python3
"""Moves gh's sign-in on this Mac from the login keychain into gh's own file, ~/.config/gh/hosts.yml, which only this account can read.

    gh-signin-to-file.py [host]                  # github.com unless you name another; safe to run again
    gh-signin-to-file.py <host> --from <folder>  # adds the one account signed in there, for gh-device-login.sh

gh waits 60 seconds on a locked keychain, asks for its password on the screen and leaves a `security` process behind, each time it's
called. It asks the keychain first even when the file has a sign-in, so the keychain's copy goes once the file's works.
Nobody signs in again. It never runs `gh auth logout`, which cancels the sign-in at GitHub: on 25 December 2026 a cancel ended all ten.
No token is printed. Exit: 0 every account on the host is in the file; 1 something failed, and the sign-in is where it was.
"""
import base64, calendar, ctypes, fcntl, json, os, re, subprocess, sys, tempfile, time

HOST = sys.argv[1] if len(sys.argv) > 1 else "github.com"
FROM = sys.argv[3] if sys.argv[2:3] == ["--from"] else None
CONFIG = os.environ.get("GH_CONFIG_DIR") or os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "gh")
STATE = os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "gh")
HOSTS = os.path.join(CONFIG, "hosts.yml")
PLAIN, RENEWS = f"gh:{HOST}", f"gh:_refreshable:{HOST}"
FIELDS = ("access_token", "refresh_token", "expires_in", "expires_at", "refresh_token_expires_in", "refresh_token_expires_at")
SAFE = re.compile(r"[A-Za-z0-9_.:+-]+")


def stop(why):
    print(f"FAILED: {why}", file=sys.stderr)
    sys.exit(1)


def security(*args):
    # Long enough for a busy Mac. Python ends the process when the time is up, so none is left behind.
    try:
        return subprocess.run(["/usr/bin/security", *args], capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        stop("the keychain didn't answer in two minutes. Is it locked?")


def locked():
    # `security` would put a password box on the screen to find out.
    state = ctypes.c_uint32()
    err = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security").SecKeychainGetStatus(None, ctypes.byref(state))
    return err == 0 and not state.value & 1


def leftovers(names):
    """The commands that take gh's entries out. Finding and deleting one works while the keychain is locked; reading it doesn't."""
    pairs = [(s, n) for n in names for s in (PLAIN, RENEWS)] + [(PLAIN, "")]
    return [f"security delete-generic-password -s {s} -a '{n}'" for s, n in pairs if security("find-generic-password", "-s", s, "-a", n).returncode == 0]


def stored(service, user):
    """What gh keeps for this account in the keychain, or None."""
    r = security("find-generic-password", "-s", service, "-a", user, "-w")
    if r.returncode == 44:
        return None
    if r.returncode:
        stop(f"can't read {service} from the keychain (security said {r.returncode})")
    text = r.stdout.strip()
    if text.startswith("go-keyring-base64:"):
        return base64.b64decode(text.split(":", 1)[1]).decode()
    if text.startswith("go-keyring-encoded:"):
        return bytes.fromhex(text.split(":", 1)[1]).decode()
    return text


def block(lines, head, indent):
    """(first, end) of what's under `head`, which stands at this indent."""
    want = " " * indent + head + ":"
    for i, line in enumerate(lines):
        if line.rstrip() == want:
            end = i + 1
            while end < len(lines) and (not lines[end].strip() or len(lines[end]) - len(lines[end].lstrip()) > indent):
                end += 1
            return i + 1, end
    return None


def read(path=HOSTS):
    with open(path) as f:
        return f.read().splitlines()


def write(lines):
    fd, name = tempfile.mkstemp(dir=CONFIG, prefix=".hosts.")  # 0600
    with os.fdopen(fd, "w") as f:
        f.write("\n".join(lines) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(name, os.path.realpath(HOSTS))


def with_signin(lines, user, active, token, record):
    first, end = block(lines, HOST, 0)
    part = lines[first:end]
    a, b = block(part, user, 8)
    if record:
        new = [" " * 12 + "refreshable_oauth_token:"] + [f'{" " * 16}{k}: "{record[k]}"' for k in FIELDS if record.get(k)]
    else:
        new = [" " * 12 + f"oauth_token: {token}"]
    part[a:b] = new
    if active:
        part = [x for x in part if not x.startswith("    oauth_token:")]
        if token:
            part.append(f"    oauth_token: {token}")
    return lines[:first] + part + lines[end:]


def soon(record):
    """gh renews in the last ten minutes, and goes ahead without the lock once it has waited a minute for it."""
    at = record.get("expires_at", "")
    return not at.endswith("Z") or calendar.timegm(time.strptime(at[:19], "%Y-%m-%dT%H:%M:%S")) < time.time() + 1800


def undo(before, wrote):
    if read() != wrote:  # gh has renewed another account in it since
        stop("the sign-in is in both places: the file changed during the move, so it wasn't put back. Run this again")
    write(before)


def works(user):
    env = {k: v for k, v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN")}
    env["GH_CACHE_OFF"] = "1"
    for wait in (0, 5, 20):
        time.sleep(wait)
        r = subprocess.run(["gh", "api", "--hostname", HOST, "user", "--jq", ".login"], capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)
        if r.returncode == 0:
            return r.stdout.strip() == user
    return False


def add():
    new = read(os.path.join(FROM, "hosts.yml"))
    theirs = new[slice(*block(new, HOST, 0))]
    a, b = block(theirs, "users", 4)
    try:
        lines = read()
    except FileNotFoundError:
        lines = []
    here = block(lines, HOST, 0)
    if not here:
        return write(lines + [f"{HOST}:"] + theirs)
    part = lines[here[0]:here[1]]
    users = block(part, "users", 4) or stop(f"can't tell which accounts gh has in {HOSTS}")
    old = block(part, theirs[a].strip().rstrip(":"), 8)
    if old:
        del part[old[0] - 1:old[1]]
    write(lines[:here[0]] + part[:users[0]] + theirs[a:b] + part[users[0]:] + lines[here[1]:])


def main():
    try:
        lines = read()
    except FileNotFoundError:
        stop(f"gh has no {HOSTS}: sign it in first")
    here = block(lines, HOST, 0)
    if not here:
        stop(f"gh isn't signed in to {HOST}")
    part = lines[here[0]:here[1]]
    users = block(part, "users", 4)
    names = [m[1] for x in part[slice(*users)] if (m := re.fullmatch(r" {8}([A-Za-z0-9_-]+):\s*", x))] if users else []
    active = next((x.split(":", 1)[1].strip() for x in part if x.startswith("    user:")), None)
    if not names or active not in names:
        stop(f"can't tell which accounts gh has in {HOSTS}")
    if locked() and (old := leftovers(names)):
        stop("the keychain is locked, so gh's sign-in can't be read out of it, and nothing was changed. Unlock it and run this again.\n"
             "If it can't be unlocked, sign each account in to the file with gh-device-login.sh, check `gh api user`, then take the old ones out, which needs no password:\n  " + "\n  ".join(old))
    # The one in use first: it's the one that's tried, so if it's refused nothing has moved.
    for user in sorted(names, key=lambda n: n != active):
        plain = stored(PLAIN, user)
        kept = None if plain else stored(RENEWS, user)
        if not plain and not kept:
            a, b = block(lines[here[0]:here[1]], user, 8)
            if b == a:
                stop(f"no sign-in for {user} in the keychain or in the file")
            print(f"{user}: already in the file")
            continue
        record = {k: str(v) for k, v in json.loads(kept).items()} if kept else None
        if not all(SAFE.fullmatch(v) for v in ([plain] if plain else record.values())) or (record and not (record.get("access_token") and record.get("refresh_token"))):
            stop(f"{user}'s sign-in in the keychain isn't in a form this knows")
        if record and soon(record):
            stop(f"gh is about to renew {user}'s sign-in, which mustn't happen during the move. Run this again in half an hour")
        before = read()
        wrote = with_signin(before, user, user == active, plain, record)
        write(wrote)
        # One that never ends is read from the file before the keychain, so try it there before the keychain's copy goes.
        if user == active and plain and not works(user):
            undo(before, wrote)
            stop(f"gh didn't work with {user}'s sign-in in the file, so nothing was moved")
        gone = security("delete-generic-password", "-s", PLAIN if plain else RENEWS, "-a", user)
        if gone.returncode:
            undo(before, wrote)
            stop(f"couldn't take {user}'s sign-in out of the keychain (security said {gone.returncode}), so nothing was moved")
        print(f"{user}: moved to {HOSTS}")
    if stored(PLAIN, "") is not None:  # gh's second copy, for the account in use
        security("delete-generic-password", "-s", PLAIN, "-a", "")


if __name__ == "__main__":
    os.umask(0o077)
    os.makedirs(CONFIG, exist_ok=True)
    os.makedirs(STATE, exist_ok=True)
    # gh holds this while it renews a sign-in. A renewal in the middle of the move would leave the file with an ended one.
    with open(os.path.join(STATE, "refresh.lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if FROM:
            sys.exit(add())
        main()
        who = [x.split(":", 1)[1].strip() for x in read()[slice(*block(read(), HOST, 0))] if x.startswith("    user:")][0]
    if not works(who):
        stop("gh doesn't answer as itself after the move. The sign-in is in the file; look at `gh auth status`")

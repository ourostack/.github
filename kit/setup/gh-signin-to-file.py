#!/usr/bin/python3
"""Moves gh's sign-in on this Mac from the login keychain into gh's own file, ~/.config/gh/hosts.yml, which only this account can read.

    gh-signin-to-file.py [host]                  # github.com unless you name another; safe to run again
    gh-signin-to-file.py <host> --from <folder>  # adds the one account signed in there, for gh-device-login.sh
    gh-signin-to-file.py [host] --one-line       # only puts each account in the file on one line, on every host unless you name one
    gh-signin-to-file.py <host> --says <login>   # what GitHub says to that saved sign-in: works, refused, none or unclear

gh waits 60 seconds on a locked keychain, asks for its password on the screen and leaves a `security` process behind, each time it's
called. It asks the keychain first even when the file has a sign-in, so the keychain's copy goes once the file's works.
Nobody signs in again. It never runs `gh auth logout`, which cancels the sign-in at GitHub: on 25 December 2026 a cancel ended all ten.
Each account goes on one line, `<login>: {refreshable_oauth_token: {access_token: ...}}`, so that hiding what follows `oauth_token: ` hides
every token. The braces go around the whole account, because gh keeps them when it renews the sign-in about every eight hours. Around the
tokens alone they last only until the first renewal, which spreads the tokens over lines of their own (arimendelow/desk#645).
No token is printed. Exit: 0 every account on the host is in the file; 1 something failed, and each sign-in that works is still there.
3 the new sign-in is in the file, but GitHub couldn't be asked about it.
"""
import base64, calendar, fcntl, json, os, re, subprocess, sys, tempfile, time

ARGS = [a for a in sys.argv[1:] if a != "--one-line"]
ONE_LINE = len(ARGS) < len(sys.argv) - 1
HOST = ARGS[0] if ARGS else "github.com"
FROM = ARGS[2] if ARGS[1:2] == ["--from"] else None
SAYS = ARGS[2] if ARGS[1:2] == ["--says"] else None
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


STATUS = """import ctypes
state = ctypes.c_uint32()
err = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security").SecKeychainGetStatus(None, ctypes.byref(state))
if err == 0:
    print("open" if state.value & 1 else "locked")
elif err in (-25307, -25294):
    print("open")  # there is no login keychain"""


def locked():
    """True, False, or None when the keychain doesn't answer. `security` would put a password box on the screen to find out. This asks in a
    process of its own, because a frozen `securityd` never answers, and the caller may hold gh's lock."""
    try:
        said = subprocess.run([sys.executable, "-c", STATUS], capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL).stdout.strip()
    except subprocess.TimeoutExpired:
        return None
    return {"locked": True, "open": False}.get(said)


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


def entry(part, user):
    """(first, end) of an account's own lines under `users:`, its name's included, or None. One on a single line is one line."""
    for i, line in enumerate(part):
        if line.startswith(f"{' ' * 8}{user}: {{"):
            return i, i + 1
    under = block(part, user, 8)
    return under and (under[0] - 1, under[1])


def on_one_line(user, fields):
    def text(v):
        return "{" + ", ".join(f"{k}: {text(x)}" for k, x in v.items()) + "}" if isinstance(v, dict) else v
    return f"{' ' * 8}{user}: {text(fields)}"


def folded(part, user):
    """The host's lines with this account on one line. Values stay as gh wrote them, and a shape this doesn't know stops it."""
    a, b = entry(part, user)
    fields, inner = {}, None
    for line in part[a + 1:b]:
        if not line.strip():
            continue
        m = re.fullmatch(r"( {12}| {16})([A-Za-z0-9_]+):(?: (.+))?", line.rstrip())
        deep = m and len(m[1]) == 16
        if not m or (deep and (inner is None or not m[3])):
            stop(f"{user}'s part of {HOSTS} isn't in a form this knows, so it was left as it is")
        value = m[3]
        # A quoted value, or one already in braces, stays. A bare one may hold a comma or a brace, which mean something on one line.
        if value and not SAFE.fullmatch(value) and not re.fullmatch(r"\"(?:[^\"\\]|\\.)*\"|'(?:[^']|'')*'|\{.*\}", value):
            if not re.match(r"[A-Za-z0-9/]", value) or " #" in value:
                stop(f"{user}'s part of {HOSTS} isn't in a form this knows, so it was left as it is")
            value = json.dumps(value)
        if deep:
            inner[m[2]] = value
        else:
            inner = {} if value is None else None
            fields[m[2]] = inner if value is None else value
    return part[:a] + [on_one_line(user, fields)] + part[b:] if fields else part


def accounts(part):
    users = block(part, "users", 4)
    return [m[1] for x in part[slice(*users)] if (m := re.match(r" {8}([A-Za-z0-9_-]+):(?:\s*$| \{)", x))] if users else []


def in_use(part):
    return next((x.split(":", 1)[1].strip() for x in part if x.startswith("    user:")), None)


def with_signin(lines, user, active, token, record):
    first, end = block(lines, HOST, 0)
    part = lines[first:end]
    a, b = entry(part, user)
    if record:
        new = {"refreshable_oauth_token": {k: f'"{record[k]}"' for k in FIELDS if record.get(k)}}
    else:
        new = {"oauth_token": token}
    part[a:b] = [on_one_line(user, new)]
    if active:
        part = for_host(part, token)
    return lines[:first] + part + lines[end:]


def for_host(part, token):
    """gh uses the host's own `oauth_token:` line before the account's, so a renewing sign-in must not leave an old one there."""
    part = [x for x in part if not x.startswith("    oauth_token:")]
    return part + ([f"    oauth_token: {token}"] if token else [])


def soon(record):
    """gh renews in the last ten minutes, and goes ahead without the lock once it has waited a minute for it."""
    at = record.get("expires_at", "")
    return not at.endswith("Z") or calendar.timegm(time.strptime(at[:19], "%Y-%m-%dT%H:%M:%S")) < time.time() + 1800


def undo(before, wrote):
    if read() != wrote:  # gh has renewed another account in it since
        stop("the sign-in is in both places: the file changed during the move, so it wasn't put back. Run this again")
    write(before)


def gh(*args, token=None):
    env = {k: v for k, v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "CLICOLOR_FORCE", "GH_FORCE_TTY")}
    env["GH_CACHE_OFF"] = "1"
    if token:  # then gh looks nowhere else
        env["GH_TOKEN"] = env["GH_ENTERPRISE_TOKEN"] = token
    return subprocess.run(["gh", *args], capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)


def in_keychain(user):
    """Whether the keychain holds a sign-in for this account: True, False, or None when it holds one it won't give, as when it's locked.
    Asked before gh, which waits a minute on a locked keychain and leaves a process behind. The name of an item reads without unlocking."""
    found = False
    for service in (PLAIN, RENEWS):
        item = ["/usr/bin/security", "find-generic-password", "-s", service, "-a", user]
        for ask in (item, item + ["-w"]):
            try:
                code = subprocess.run(ask, capture_output=True, timeout=30, stdin=subprocess.DEVNULL).returncode
            except subprocess.TimeoutExpired:
                return None
            if code == 44:
                break
            if code or (ask is item and locked() is not False):
                return None
            found = True
    return found


def kept_for(users, active):
    """The keychain's entries for these accounts, as arguments for `security`. An item's name reads without unlocking. An answer other than
    "not there" counts as there. HOST is read here, because every_host() changes it."""
    pairs = [(f"{kind}{HOST}", user) for user in users for kind in ("gh:", "gh:_refreshable:")] + ([(f"gh:{HOST}", "")] if active in users else [])
    items = [("-s", service, "-a", user) for service, user in pairs]
    return [x for x in items if security("find-generic-password", *x).returncode != 44]


def would_ask(users, active):
    """Whether gh would ask for the keychain's password if it now looked for these accounts' sign-ins."""
    return locked() is not False and bool(kept_for(users, active))


def says(user):
    """What GitHub says to one saved sign-in: works, refused, none, or unclear when it couldn't be asked. That a token is saved proves
    nothing: on 29 December 2026 GitHub refused one (arimendelow/desk#646)."""
    held = in_keychain(user)
    if held is None:
        return "unclear"
    try:
        lines = read()
    except FileNotFoundError:
        lines = []
    part = lines[slice(*(block(lines, HOST, 0) or (0, 0)))]
    if would_ask(accounts(part), in_use(part)):  # gh looks for every account on the host, not only this one
        return "unclear"
    try:
        found = json.loads(gh("auth", "status", "--hostname", HOST, "--json", "hosts").stdout)["hosts"].get(HOST) or []
    except (ValueError, KeyError):
        return "unclear"
    a = next((a for a in found if a.get("login") == user), None)
    if not a:
        return "none"
    if a.get("state") == "success":
        return "works"
    if a.get("state") == "refresh_expired":  # GitHub refused to renew it, and gh has already taken it out
        return "refused"
    if not re.search(r"\b401\b", str(a.get("error"))):
        return "unclear"
    if a.get("tokenSource") == "keyring" or str(a.get("tokenSource")).endswith("hosts.yml"):
        return "refused"
    return "unclear" if held else "none"  # gh found no token and asked without one, which gets a 401 too


def works(user):
    for wait in (0, 5, 20):
        time.sleep(wait)
        r = gh("api", "--hostname", HOST, "user", "--jq", ".login")
        if r.returncode == 0:
            return r.stdout.strip() == user
    return False


def add():
    new = read(os.path.join(FROM, "hosts.yml"))
    theirs = new[slice(*block(new, HOST, 0))]
    user = next(iter(accounts(theirs)), None) or stop(f"no account is signed in in {FROM}")
    theirs = folded(theirs, user)
    try:
        lines = read()
    except FileNotFoundError:
        lines = []
    here = block(lines, HOST, 0)
    if not here:
        return write(lines + [f"{HOST}:"] + theirs)
    part = lines[here[0]:here[1]]
    users = block(part, "users", 4) or stop(f"can't tell which accounts gh has in {HOSTS}")
    old = entry(part, user)
    if old:
        del part[slice(*old)]
    a, b = entry(theirs, user)
    part = part[:users[0]] + theirs[a:b] + part[users[0]:]
    active = in_use(part) == user
    if active:
        part = for_host(part, next((x.split(":", 1)[1].strip() for x in theirs if x.startswith("    oauth_token:")), None))
    wrote = lines[:here[0]] + part + lines[here[1]:]
    write(wrote)
    answer = says(user)
    if answer == "works":
        return
    if answer == "unclear":  # somebody has just approved it, so it's kept
        print(f"{user}'s new sign-in is in {HOSTS}, but GitHub couldn't be asked about it", file=sys.stderr)
        sys.exit(3)
    undo(lines, wrote)
    stop(f"GitHub refuses what gh now uses for {user}, so the file is as it was. An older sign-in in the keychain may be in the way")


def every_host():
    """One line for each account on each host. A host that doesn't answer keeps the shape it had, and is named."""
    global HOST
    left = []
    for HOST in [HOST] if ARGS else [m[1] for x in read() if (m := re.fullmatch(r"([A-Za-z0-9.-]+):\s*", x))]:
        try:
            one_line()
        except SystemExit:
            left.append(HOST)
    if left:
        stop(f"tokens may still show in {HOSTS} for {', '.join(left)}")


def one_line():
    """Changes only the shape. The caller holds gh's lock, so no renewal can land in between."""
    lines = read()
    here = block(lines, HOST, 0) or stop(f"gh isn't signed in to {HOST}")
    part = lines[here[0]:here[1]]
    for user in accounts(part):
        part = folded(part, user)
    wrote = lines[:here[0]] + part + lines[here[1]:]
    if wrote == lines:
        return print(f"{HOST}: already on one line")
    user = in_use(part)
    if would_ask([user], user):
        stop(f"{HOST}: the keychain is locked and still has a sign-in for {user}, so gh can't be tried and the file is as it was. Run this without --one-line first")
    write(wrote)
    if not works(user):
        undo(lines, wrote)
        stop(f"{HOST}: gh didn't work as {user} afterwards, so the file is as it was")
    print(f"{HOST}: each account is on one line, and gh works")


def accepted(user, token, renews):
    """What GitHub says to this token as this account's: "lasts", "ends", or None when it didn't accept it. One copied from another Mac works,
    but ends within hours, so one that can't renew lasts only if GitHub names no end for it."""
    said = gh("api", "-i", "--hostname", HOST, "user", "--jq", ".login", token=token)
    answer = said.stdout.splitlines() if said.returncode == 0 else []
    ends = any("github-authentication-token-expiration" in x.lower() for x in answer)
    if not answer or answer[-1].strip() != user:
        return None
    return "ends" if ends and not renews else "lasts"


def file_lasts(part, user):
    mine = "\n".join(part[slice(*entry(part, user))])
    token = re.search(r"\b(?:oauth|access)_token: \"?([A-Za-z0-9_.:+-]+)", mine)
    return bool(token) and accepted(user, token[1], "refresh_token: " in mine) == "lasts"


def take_out(user, items):
    for item in items:
        gone = security("delete-generic-password", *item)
        if gone.returncode:
            stop(f"couldn't take {user}'s old sign-in out of the keychain (security said {gone.returncode})")
    print(f"{user}: the sign-in in the file works, so the old one is out of the keychain")


def clear_locked(part, names, active):
    """On a locked keychain an entry can be found and deleted, but not read. So an old one goes once GitHub accepts the account's
    sign-in in the file, and stays otherwise: it may be the only one."""
    kept = []
    for user in names:
        old = kept_for([user], active)
        if not old:
            continue
        if file_lasts(part, user):
            take_out(user, old)
        else:
            kept.append(user)
    if kept:
        stop(f"the keychain is locked, and GitHub didn't confirm a sign-in in the file that works and lasts for {', '.join(kept)}, so what the keychain has for them was left. If GitHub couldn't be reached, run this again. Otherwise unlock the keychain first")


def main():
    try:
        lines = read()
    except FileNotFoundError:
        stop(f"gh has no {HOSTS}: sign it in first")
    here = block(lines, HOST, 0)
    if not here:
        stop(f"gh isn't signed in to {HOST}")
    part = lines[here[0]:here[1]]
    names, active = accounts(part), in_use(part)
    if not names or active not in names:
        stop(f"can't tell which accounts gh has in {HOSTS}")
    shut = locked()
    if shut is None:
        stop("can't tell whether the keychain is locked: it didn't answer")
    if shut:
        clear_locked(part, names, active)
    # The one in use first: it's the one that's tried, so if it's refused nothing has moved.
    for user in sorted(names, key=lambda n: n != active):
        plain = stored(PLAIN, user)
        kept = None if plain else stored(RENEWS, user)
        if not plain and not kept:
            a, b = entry(part, user)
            if not any("oauth_token:" in x for x in part[a:b]):
                stop(f"no sign-in for {user} in the keychain or in the file")
            print(f"{user}: already in the file")
            continue
        record = {k: str(v) for k, v in json.loads(kept).items()} if kept else None
        if not all(SAFE.fullmatch(v) for v in ([plain] if plain else record.values())) or (record and not (record.get("access_token") and record.get("refresh_token"))):
            stop(f"{user}'s sign-in in the keychain isn't in a form this knows")
        if record and soon(record):
            stop(f"gh is about to renew {user}'s sign-in, which mustn't happen during the move. Run this again in half an hour")
        # One that has ended, or soon will, mustn't replace one that lasts. With none in the file there is nothing to lose, but the one in use is always tried.
        if user == active or any("oauth_token:" in x for x in part[slice(*entry(part, user))]):
            said = accepted(user, plain or record["access_token"], bool(record))
            if said != "lasts" and file_lasts(part, user):
                take_out(user, kept_for([user], active))
                continue
            if not said:
                stop(f"GitHub didn't confirm {user}'s sign-in in the keychain, nor one in the file that works and lasts, so both were left. If GitHub couldn't be reached, run this again")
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
    one_line()


if __name__ == "__main__":
    if SAYS:
        sys.exit(print(says(SAYS)))
    os.umask(0o077)
    os.makedirs(CONFIG, exist_ok=True)
    os.makedirs(STATE, exist_ok=True)
    # gh holds this while it renews a sign-in. A renewal in the middle of the move would leave the file with an ended one.
    with open(os.path.join(STATE, "refresh.lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if FROM:
            sys.exit(add())
        if ONE_LINE:
            sys.exit(every_host())
        main()
        who = in_use(read()[slice(*block(read(), HOST, 0))])
    if not works(who):
        stop("gh doesn't answer as itself after the move. The sign-in is in the file; look at `gh auth status`")

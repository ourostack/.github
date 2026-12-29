"""signin.py <real gh> auth status ...: runs it as asked, and when GitHub refused a sign-in, says what can safely be known about it.

On 29 December 2026 GitHub refused one shared sign-in. Agents then opened gh's hosts.yml to learn when it was written and when it runs
out, and 13 of them printed the tokens in it, because each hid only the names it knew. So this picks what it shows by name, from gh's
own list, which leaves the tokens out, and never opens hosts.yml.
"""
import os, signal, sys

SECONDS = 15  # for all of it, loading included. gh has already said what it had to say
KEEP_OUT = ("`gh auth token` prints the token itself, and hosts.yml holds any that are saved in a file. What prints there stays in your\n"
            "session's log, and filters have missed some, so leave that file closed.")
SHARED = ("Other agents and machines may use this same sign-in, and somebody may be repairing it already. A new sign-in or a logout can end\n"
          "it for them too, so unless the repair is yours, leave `gh auth login`, `refresh` and `logout` alone.")


def refused():
    """What gh_cache.py says when GitHub answers 401. It asks nothing more, because gh is waiting for that answer."""
    named = next((n for n in ("GH_TOKEN", "GITHUB_TOKEN") if os.environ.get(n)), None)
    return ("GitHub refused this sign-in (401). " + ("It's the token in %s, not gh's saved one. " % named if named else "") +
            "`gh auth status` says what's safe to know about it.\n" + KEEP_OUT + "\n" + SHARED + "\n")


def moment(text):
    import datetime, re
    try:
        return datetime.datetime.fromisoformat(re.sub(r"\.\d+", "", text).replace("Z", "+00:00")).astimezone(datetime.timezone.utc)
    except (TypeError, ValueError):
        return None


def said(when, now):
    """2026-12-29 09:02Z (31 minutes ago). Written out from the date it was read as, so nothing else can come through."""
    minutes = round((when - now).total_seconds() / 60)
    size, unit = next((abs(minutes) // n, u) for n, u in ((1440, "day"), (60, "hour"), (1, "minute")) if abs(minutes) >= n or n == 1)
    length = "%d %s%s" % (size, unit, "" if size == 1 else "s")
    return when.strftime("%Y-%m-%d %H:%MZ") + (" (in %s)" % length if minutes > 0 else " (%s ago)" % length)


def about(account, now):
    """One sign-in in a few sentences, or None when GitHub didn't refuse it."""
    import datetime, re
    # When a locked keychain gives gh no token, GitHub answers 401 too, but not in these words.
    if account.get("state") != "error" or not re.search(r"\b401\b.*Bad credentials", str(account.get("error")), re.S):
        return None
    source = str(account.get("tokenSource"))
    if source in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
        return "The token in %s, which gh uses before its saved sign-in. When it runs out isn't known here." % source
    lines = []
    if source.endswith("hosts.yml"):
        try:
            written = datetime.datetime.fromtimestamp(os.stat(source).st_mtime, datetime.timezone.utc)
            lines.append("Written: hosts.yml last changed %s." % said(written, now))
        except OSError:
            pass
    elif source == "keyring":
        lines.append("Kept in: this computer's keychain, not hosts.yml.")
    access, refresh = moment(account.get("tokenExpiresAt")), moment(account.get("refreshTokenExpiresAt"))
    if account.get("refreshable") is True:
        lines.insert(0, "Kind: a short-lived access token, and a refresh token gh renews it with (`refreshable_oauth_token`).")
    else:
        lines.insert(0, "Kind: one token that isn't renewed (`oauth_token`). gh has no end date for it.")
    if access:
        lines.append("Runs out: access token %s%s." % (said(access, now), ", refresh token " + said(refresh, now) if refresh else ""))
        if access > now:
            lines.append("So running out isn't why GitHub refuses it.")
    login = str(account.get("login"))
    name = login if re.fullmatch(r"[A-Za-z0-9-]{1,39}(_[A-Za-z0-9]{1,8})?", login) else "This sign-in"
    return "\n  ".join([name + (", the one gh uses now" if account.get("active") else ", not the one gh uses now")] + lines)


def notice(real):
    import datetime, json, subprocess
    # Without --no-refresh it could renew the sign-in, and a renewal that's cut off loses it.
    r = subprocess.run([real, "auth", "status", "--json", "hosts", "--no-refresh"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL)
    now = datetime.datetime.now(datetime.timezone.utc)
    found = [text for accounts in json.loads(r.stdout)["hosts"].values() for text in (about(a, now) for a in accounts) if text]
    return found and "\n".join(["", "GitHub refused a sign-in (401). What's safe to know about it:", *found, "", KEEP_OUT, SHARED,
                                "`gh api user` says when it works again."])


def main(real, args):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    os.environ["GH_CACHE_STATUS"] = "1"  # a program that picks the account can call this again for the same question. That one says nothing
    try:
        import rerun
        child, before = rerun.start(real, args)
    except Exception:
        os.execv(real, [real] + args)
    status = rerun.end(child, before)
    if status and sys.stderr:
        def late(*_):
            raise rerun.Late
        try:
            signal.signal(signal.SIGALRM, late)
            signal.alarm(SECONDS)
            text = notice(real)
            signal.alarm(0)
            if text:
                rerun.tell(text)
        except (Exception, KeyboardInterrupt):
            pass
    sys.exit(status)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])

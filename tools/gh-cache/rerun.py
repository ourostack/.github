"""rerun.py <real gh> run rerun ...: starts the rerun, then shows what failed last time and the open issues closest to it.

The rerun starts first, exactly as asked, and keeps its output, exit code and signals. The rest is last_failure.py: it goes to
the error stream, takes 20 seconds at most, and says nothing when a lookup is slow, refused or empty.
"""
import os, signal, subprocess, sys, threading  # no others: on a busy Mac, loading what only the lookup needs took 10 seconds

SECONDS = 20


class Late(Exception):
    """The 20 seconds are over."""


def load():
    try:
        import last_failure
    except Exception:
        pass


def tell(text):
    """To the error stream, past Python's own buffer: what's left there when the reader has gone would change the exit code to 120."""
    os.write(2, (text + "\n").encode())


def start(real, args):
    """gh as a child that gets our signals, and what they did before. signin.py starts it this way too."""
    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
    # A signal waits until it can be passed on. Handlers set before gh starts would undo what it inherits, such as nohup's ignored SIGHUP.
    held = signal.pthread_sigmask(signal.SIG_BLOCK, signals)
    try:
        child = subprocess.Popen([real] + args, close_fds=False,  # --input <(...) is an open file this process was given
                                 preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, held))
        return child, {s: signal.signal(s, lambda number, _: child.send_signal(number)) for s in signals}
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, held)


def end(child, before):
    """Its exit code. If a signal ended it, that ends this process as well."""
    status = child.wait()
    for s in before:
        signal.signal(s, before[s])
    if status < 0:
        if -status != signal.SIGKILL:
            signal.signal(-status, signal.SIG_DFL)
        os.kill(os.getpid(), -status)
    return status


def main(real, args):
    child, before = start(real, args)
    elsewhere = os.environ.get("GH_HOST", "github.com") != "github.com" or any(a.startswith("--hostname") for a in args)
    token = None if elsewhere else subprocess.Popen([real, "auth", "token", "--hostname", "github.com"], stdin=subprocess.DEVNULL,
                                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    if token:
        threading.Thread(target=load, daemon=True).start()  # while the rerun is on its way, so it uses up less of the 20 seconds
    status = end(child, before)
    if status == 0 and token and sys.stderr:
        def late(*_):
            raise Late
        try:
            signal.signal(signal.SIGALRM, late)
            signal.alarm(SECONDS)
            import last_failure
            said = last_failure.notice(last_failure.GitHub(token.communicate()[0].strip()), args)
            signal.alarm(0)
            if said:
                tell(said)
        except (Exception, KeyboardInterrupt):
            pass
    sys.exit(status)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])

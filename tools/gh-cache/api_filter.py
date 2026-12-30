"""Keep a failed gh api filter from returning an error body as its answer."""
import os, shutil, signal, subprocess, sys, tempfile


def main(command):
    try:
        os.fstat(1)
        output = tempfile.TemporaryFile()
    except OSError:
        os.execv(command[0], command)
    with output:
        signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
        held = signal.pthread_sigmask(signal.SIG_BLOCK, signals)  # as in rerun.py: a signal waits until it can be passed on
        def forward(number, _):
            try:
                child.send_signal(number)
            except ProcessLookupError:
                pass
        try:
            child = subprocess.Popen(command, stdout=output, close_fds=False,
                                     preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, held))
            before = {s: signal.signal(s, forward) for s in signals}
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, held)
        status = child.wait()
        for s in before:
            signal.signal(s, before[s])
        if status < 0:
            if -status != signal.SIGKILL:
                signal.signal(-status, signal.SIG_DFL)
            os.kill(os.getpid(), -status)
        if status == 0:
            output.seek(0)
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            shutil.copyfileobj(output, sys.stdout.buffer)
        return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

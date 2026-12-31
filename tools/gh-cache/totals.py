import collections, datetime, json, os, re, stat, sys


def main():
    if len(sys.argv) != 2:
        raise ValueError("give one UTC date, YYYY-MM-DD")
    day = datetime.date.fromisoformat(sys.argv[1])
    if day.isoformat() != sys.argv[1]:
        raise ValueError("give one UTC date, YYYY-MM-DD")
    store = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache"), "gh-cache")
    path = os.path.join(store, "calls-" + day.isoformat() + ".tsv")
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, encoding="utf-8", errors="strict") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError("the call log is not a regular file")
        counts = collections.Counter()
        for line in source:
            fields = line.rstrip("\n").split("\t", 4)
            if (len(fields) != 5 or not all(fields) or not fields[4].split("\t", 1)[0] or not line.endswith("\n")
                    or fields[1] not in ("charged", "free", "kept", "refused", "invoked")
                    or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", fields[2])
                    or (fields[1] == "refused" and len(fields[4].split("\t")) < 3)
                    or (fields[1] != "invoked" and not fields[3].startswith("/"))):
                raise ValueError("the call log contains an incomplete line")
            when = datetime.datetime.strptime(fields[0], "%Y-%m-%dT%H:%M:%SZ")
            if when.date() != day or when.strftime("%Y-%m-%dT%H:%M:%SZ") != fields[0]:
                raise ValueError("the call log contains an invalid date")
            endpoint = fields[3].split(" ", 1)[0].split("?", 1)[0]
            if fields[1] == "charged" and endpoint != "/graphql":
                counts[fields[0][:13] + ":00:00Z"] += 1
    for hour, count in sorted(counts.items()):
        print(json.dumps({"hour": hour, "observed_rest": count}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, UnicodeError, ValueError):
        print("gh-cache totals: couldn't read a complete call log for that UTC date", file=sys.stderr)
        sys.exit(1)

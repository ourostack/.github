# Runs on ourostack/.github cf068791 and ourostack/desk d321630e

This branch holds results only. It never merges.

- `real-claims-desk-and-clock.txt`: real claims through Desk's readers and the PR clock. Command: `node compare.mjs`, which only reads.
- `clock/turn-*.log`: whole test files with Node's clock turned. `turn-github-*` is .github, the others are Desk. Command: `TURNED_BY=<milliseconds> NODE_OPTIONS=--import=<path>/turned.mjs node --test --test-reporter=tap <file>`; Desk's also have `--import tests/desk/mcp/__tests__/_isolated_env.mjs`.
- `clock/settle2-*.log`: the same with git's clock turned too, by `git-turned.sh` first on PATH as `git`. `dg6` is cf068791, `githubmain` is main 68ed76d2.
- `mac/`: claim tool cases with a Mac's own /bin/bash 3.2. `hears-merged.log` is cf068791. `words-new.log` is the same tool before main was merged in. `hears-old.log` is eaa4fb8c's tool with the newer test. `wait-mac.log` is wait.sh at eaa4fb8c.
- All of it ran on a Mac with a load of about 100, so the long files took many minutes.

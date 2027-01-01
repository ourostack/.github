# escape-rollup

Counts escapes across ourostack each Monday: bugs a person found before a machine did. The rule is [agents/escapes-become-checks.md](../../agents/escapes-become-checks.md).

- `rollup.mjs`: finds issues labelled `escape` (and issues titled `Escape: ...`, the escape form's title, in case a repository lacks the label), reads each one's "Should have been caught at" stage (`unit`, `corpus`, `ui-check`, `canary`, `review`, else `unset`), and prints a table of the last 12 weeks by stage. Escapes filed without the label are listed with the `gh label create` line that fixes them. Node built-ins and `gh` only.
- `test/run.sh`: runs `rollup.test.mjs`.
- [`../../.github/workflows/escape-rollup.yml`](../../.github/workflows/escape-rollup.yml): writes the table to the job summary every Monday, on demand, and on a pull request that touches this folder. `red-main-tests` in `brand-audit.yml` runs the tests on every pull request.
- [`../../.github/ISSUE_TEMPLATE/escape.yml`](../../.github/ISSUE_TEMPLATE/escape.yml): the escape form, offered by every ourostack repository without its own `.github/ISSUE_TEMPLATE` folder.

Run it yourself: `node tools/escape-rollup/rollup.mjs [--org ourostack] [--weeks 12]`.

The `escape` label is created where it is needed, by whoever files the first escape there (the command is in the rule). No job holds a token that writes to every repository.

#!/usr/bin/env bash
# Tests for rollup.mjs: the stage parser, the week, the rollup, the Markdown and main() against a fake gh.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
exec node --test "$here/rollup.test.mjs"

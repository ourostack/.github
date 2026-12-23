#!/usr/bin/env bash
# Tests for check.mjs, with certificates made on the spot and a fake gh.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
exec node --test "$here/check.test.mjs"

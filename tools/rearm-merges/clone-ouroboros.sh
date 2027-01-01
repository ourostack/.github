#!/usr/bin/env bash
# All of main's history, in ./ouroboros, with no login kept in it. A download from GitHub sometimes hangs, so it's stopped and tried once more.
set -euo pipefail
get() { rm -rf ouroboros && timeout 180 git clone -q --single-branch --branch main https://github.com/ourostack/ouroboros.git ouroboros; }
get || get

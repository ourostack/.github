#!/usr/bin/env bash
# mergiraf merges code by its structure (https://mergiraf.org, GPL-3.0, run as it is). Its own build for Linux, pinned by its SHA-256.
set -euo pipefail
version=0.20.0 sha256=4341127da8d1da29eced669fbacc1e5d6e530115098de0b82cc9dc551a1acf37
at=${RUNNER_TEMP:?}/mergiraf
mkdir -p "$at"
curl -fsSL --max-time 60 --retry 3 --retry-all-errors -o "$at.tgz" \
  "https://codeberg.org/mergiraf/mergiraf/releases/download/v$version/mergiraf_x86_64-unknown-linux-gnu.tar.gz"
echo "$sha256  $at.tgz" | sha256sum -c -
tar -xzf "$at.tgz" -C "$at"
echo "$at" >> "$GITHUB_PATH"

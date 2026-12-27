#!/usr/bin/env bash
# A pretend GitHub, and a pretend gh that reads through its own http_unix_socket setting as the real one does.
exec python3 "$(dirname "$0")/test.py"

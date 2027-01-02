#!/bin/bash
# git with its clock turned by TURNED_BY milliseconds, unless a test sets the date itself.
if [ "${TURNED_BY:-0}" != 0 ]; then t=$(( $(date +%s) + TURNED_BY / 1000 )); export GIT_COMMITTER_DATE="${GIT_COMMITTER_DATE:-@$t +0000}" GIT_AUTHOR_DATE="${GIT_AUTHOR_DATE:-@$t +0000}"; fi
exec "/usr/bin/git" "$@"

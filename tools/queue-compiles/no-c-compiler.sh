#!/bin/sh
# Stands in for the C compiler and archiver of a system this machine isn't: it writes each file it's asked for, empty.
while [ $# -gt 0 ]; do
  case "$1" in
    -o) : > "$2"; shift ;;
    -Fo* | -fo*) : > "${1#-?o}" ;;
    -out:* | /OUT:* | -OUT:*) : > "${1#*:}" ;;
    *.a) : > "$1" ;;
  esac
  shift
done

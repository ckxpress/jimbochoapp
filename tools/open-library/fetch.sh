#!/bin/sh
# Downloads Open Library's monthly dumps, about 15 GB, for select.mjs.
#
#   sh tools/open-library/fetch.sh <directory> <YYYY-MM-DD>
#
# The date names one month's dumps, so that all four files are the same one's:
# `sh tools/open-library/fetch.sh --latest` prints the newest.
set -eu

if [ "${1:-}" = --latest ]; then
  curl -fsSI --retry 5 https://openlibrary.org/data/ol_dump_works_latest.txt.gz \
    | tr -d '\r' | sed -n 's/^[Ll]ocation:.*ol_dump_works_\([0-9-]*\)\.txt\.gz.*/\1/p' | grep .
  exit
fi

DIR=${1:?usage: fetch.sh <directory> <YYYY-MM-DD>}
DATE=${2:?usage: fetch.sh <directory> <YYYY-MM-DD>}
mkdir -p "$DIR"
for name in reading-log works authors editions; do
  file="$DIR/ol_dump_$name.txt.gz"
  tries=0
  # Resumed from where it stopped: a 10 GB transfer does get cut off.
  until curl -fL -sS -C - -o "$file" \
    "https://archive.org/download/ol_dump_$DATE/ol_dump_${name}_$DATE.txt.gz"
  do
    tries=$((tries + 1))
    [ "$tries" -lt 20 ] || { echo "✗ could not download $name" >&2; exit 1; }
    sleep 15
  done
  ls -lh "$file" | awk '{ print "  " $5 "  " $NF }'
done

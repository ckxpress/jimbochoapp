#!/bin/sh
# Downloads Open Library's monthly dumps, about 15 GB, for select.mjs.
#
#   sh tools/open-library/fetch.sh <directory> <YYYY-MM-DD>
#
# The date names one month's dumps, so that all four files are the same one's:
# `sh tools/open-library/fetch.sh --latest` prints the newest. Needs aria2.
set -eu

if [ "${1:-}" = --latest ]; then
  curl -fsSI --retry 5 https://openlibrary.org/data/ol_dump_works_latest.txt.gz \
    | tr -d '\r' | sed -n 's/^[Ll]ocation:.*ol_dump_works_\([0-9-]*\)\.txt\.gz.*/\1/p' | grep .
  exit
fi

DIR=${1:?usage: fetch.sh <directory> <YYYY-MM-DD>}
DATE=${2:?usage: fetch.sh <directory> <YYYY-MM-DD>}
BASE=${OL_DUMPS:-https://archive.org/download/ol_dump_$DATE}
mkdir -p "$DIR"
: > "$DIR/log"
for name in reading-log works authors editions; do
  file="ol_dump_$name.txt.gz"
  echo "$(date -u +%H:%M) $name"
  # In four parts at once, stopped and resumed when one slows to a crawl.
  # The first run took these one connection at a time with no such limit, and
  # sat on the 10 GB one for five and a half hours until it was stopped.
  tries=0
  until aria2c -d "$DIR" -o "$file" -c -x4 -s4 -k20M \
    --lowest-speed-limit=100K --connect-timeout=30 --timeout=60 \
    --max-tries=5 --retry-wait=10 --file-allocation=none \
    --console-log-level=error --show-console-readout=false --summary-interval=120 --download-result=hide \
    "$BASE/ol_dump_${name}_$DATE.txt.gz" >> "$DIR/log" 2>&1
  do
    tries=$((tries + 1))
    echo "  stopped, $(du -h "$DIR/$file" 2>/dev/null | cut -f1) so far: $(grep -o 'errorCode=.*' "$DIR/log" | tail -1)"
    [ "$tries" -lt 100 ] || { echo "✗ could not download $name" >&2; exit 1; }
    sleep "${OL_WAIT:-15}"
  done
  ls -lh "$DIR/$file" | awk '{ print "  " $5 "  " $NF }'
done

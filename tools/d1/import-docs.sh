#!/bin/sh
# Applies the chunks from `node tools/build-d1-docs.js` to a D1 docs database.
#
# Resumable: each chunk that succeeds is recorded in build/d1-docs/.applied,
# and every statement is INSERT OR REPLACE so retrying an interrupted chunk is
# safe. POSIX sh: CI runs /bin/sh as dash.
#
# Usage: sh tools/d1/import-docs.sh <docs-database-name> [--local]
set -eu

DB_NAME="${1:-}"
[ -n "$DB_NAME" ] || { echo "usage: sh tools/d1/import-docs.sh <docs-database-name> [--local]" >&2; exit 2; }
shift
REMOTE="--remote"
for a in "$@"; do [ "$a" = "--local" ] && REMOTE="--local"; done

DIR="build/d1-docs"
DONE="$DIR/.applied"
[ -f "$DIR/chunks.json" ] || { echo "No $DIR/chunks.json — run: node tools/build-d1-docs.js" >&2; exit 1; }
touch "$DONE"

run() {
  echo "  → $1"
  npx wrangler d1 execute "$DB_NAME" $REMOTE --yes --file="$1"
}

applied() {
  grep -Fxq "$1" "$DONE" 2>/dev/null
}

if ! applied "schema"; then
  echo "Schema…"
  run tools/d1/docs-schema.sql
  echo "schema" >> "$DONE"
fi

echo "Docs…"
node -e '
  const m = require("./build/d1-docs/chunks.json");
  for (const c of m.chunks) console.log(c.file);
' | while IFS= read -r f; do
  if applied "$f"; then
    echo "  · $f (already applied)"
    continue
  fi
  run "$DIR/$f"
  echo "$f" >> "$DONE"
done

echo
echo "Verifying…"
npx wrangler d1 execute "$DB_NAME" $REMOTE --yes --command "SELECT COUNT(*) AS docs FROM docs;"
echo "Expected: $(node -e 'console.log(require("./build/d1-docs/chunks.json").rows)') docs."

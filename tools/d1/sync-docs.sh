#!/bin/sh
# Applies the delta from `node tools/d1/sync-docs.js` to a D1 docs database.
#
# Resumable: every chunk is idempotent (DELETE by id, INSERT OR REPLACE by id)
# and recorded in build/d1/sync-docs/.applied once applied.
# POSIX sh: CI runs /bin/sh as dash.
#
# Usage: sh tools/d1/sync-docs.sh <docs-database-name>
set -eu

DB_NAME="${1:-}"
[ -n "$DB_NAME" ] || { echo "usage: sh tools/d1/sync-docs.sh <docs-database-name>" >&2; exit 2; }

DIR="build/d1/sync-docs"
DONE="$DIR/.applied"
[ -f "$DIR/plan.json" ] || {
  echo "No $DIR/plan.json — run: node tools/d1/sync-docs.js $DB_NAME" >&2
  exit 1
}

if [ "$(node -e 'console.log(require("./build/d1/sync-docs/plan.json").chunks.length)')" = "0" ]; then
  echo "Nothing to sync: D1 docs already matches this build."
  exit 0
fi

touch "$DONE"
applied() { grep -Fxq "$1" "$DONE" 2>/dev/null; }

run() {
  f=$1
  if applied "$f"; then
    echo "  · $f (already applied)"
    return 0
  fi
  printf '  → %-22s' "$f"
  out=$(npx wrangler d1 execute "$DB_NAME" --remote --yes --json --file="$DIR/$f")
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const j = JSON.parse(s);
        let read = 0, written = 0;
        for (const r of (Array.isArray(j) ? j : [j])) {
          const m = r.meta || {};
          read += m.rows_read || 0;
          written += m.rows_written || 0;
        }
        console.log("read " + read + "  written " + written);
      } catch (e) { console.log("(could not read meta)"); }
    });
  '
  echo "$f" >> "$DONE"
}

echo
node -e '
  const p = require("./build/d1/sync-docs/plan.json");
  console.log("Docs plan from " + p.builtAt);
  console.log("  docs: +" + p.docs.inserted + " ~" + p.docs.updated + " -" + p.docs.deleted +
              "  (estimated " + p.estimatedWrites.toLocaleString("en-US") + " writes)");
'
echo

node -e '
  const p = require("./build/d1/sync-docs/plan.json");
  for (const c of p.chunks) console.log(c.file);
' | while IFS= read -r f; do
  [ -n "$f" ] && run "$f"
done

echo
echo "Verifying…"
npx wrangler d1 execute "$DB_NAME" --remote --yes --command "SELECT COUNT(*) AS docs FROM docs;"

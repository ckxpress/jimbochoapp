# Stage 1 on Cloudflare: Full Book API & OG Previews

## What Stage 1 changes

Previously, search and filtered browse ran on Cloudflare Workers + D1 (`jimbocho-search`), while opening a book page, opening "我的書架", or loading a shared shelf still booted `sql-wasm.wasm` (~1.2 MB) and issued HTTP range requests against `books.db` (~500 MB) in R2.

Stage 1 moves all read-only lookups onto the Cloudflare Worker:

| Route | Database | Replaces |
|---|---|---|
| `GET /api/search` | `DB` (`jimbocho-search`) | Search & filtered browse (existing) |
| `GET /api/book?id=<id>` | `DB` + `DOCS_DB` (`jimbocho-docs`) | `SqliteSource.record(id)` (no WASM, no R2 range reads) |
| `GET /api/books?id=a&id=b...` | `DB` (`jimbocho-search`) | `SqliteSource.byIds(ids)` for shelves & shared shelves |
| `GET /api/siblings?isbn=...&exclude=...` | `DB` (`jimbocho-search`) | `SqliteSource.siblings(isbn, exclude)` |
| `GET /book/<id>` or `/book?id=<id>` | `DB` + `DOCS_DB` | Shareable book URL with Open Graph cover, description & JSON-LD `Book` metadata |

Keeping `docs` (~124 MB deflated blobs) in a second D1 database (`jimbocho-docs`, bound as `DOCS_DB`) keeps both databases well inside D1's 500 MB free-tier ceiling (`jimbocho-search` ~342 MB + `jimbocho-docs` ~140 MB), with room to grow toward 1M books.

Rollout is zero-downtime and backwards-compatible:
- `/api/books` and `/api/siblings` work immediately on the existing `jimbocho-search` DB as soon as the updated Worker is deployed.
- Until `DOCS_DB` is bound, `/api/book` returns `hasDoc: false` and `site/app.js` falls back cleanly to `SqliteSource.record(id)`.

---

## Rollout steps

### 1. Deploy the updated Worker

Deploy [workers/search/index.js](../workers/search/index.js) (either via `npx wrangler deploy` from `workers/search/` or by pasting the single self-contained file in the Cloudflare dashboard editor).

Verify:

```sh
curl -s "https://jimbocho-search.likerland.workers.dev/api/books?id=3ook:9789887018933" | jq .
```

### 2. Create and populate `jimbocho-docs`

```sh
npx wrangler d1 create jimbocho-docs --location apac
```

Export and import the `docs` table from a built `site/data/books.db`:

```sh
npm run build:db
node tools/build-d1-docs.js
sh tools/d1/import-docs.sh jimbocho-docs
```

Both scripts are resumable (`build/d1-docs/.applied`) and every statement is an idempotent `INSERT OR REPLACE`.

### 3. Bind `DOCS_DB` to the Worker

Uncomment the `[[d1_databases]]` block for `DOCS_DB` in [workers/search/wrangler.toml](../workers/search/wrangler.toml) with your new `database_id` (or add the D1 binding `DOCS_DB` → `jimbocho-docs` in Cloudflare Dashboard → Workers → `jimbocho-search` → Settings → Bindings), then redeploy.

Verify full `doc` inflation:

```sh
curl -s "https://jimbocho-search.likerland.workers.dev/api/book?id=3ook:9789887018933" | jq '{hasDoc, title: .row.title, hasDocPayload: (.doc != null)}'
```

### 4. Enable automatic CI sync for `jimbocho-docs`

In GitHub → **Settings → Secrets and variables → Actions → Variables**, add:

- `D1_DOCS_DB` = `jimbocho-docs`

`.github/workflows/rebuild.yml` will then plan and (when `sync_d1` is enabled / scheduled) incrementally sync `jimbocho-docs` right after `jimbocho-search` using `tools/d1/sync-docs.js` and `tools/d1/sync-docs.sh`.

### 5. Optional: custom domain for guaranteed edge caching & `/book/` previews

Uncomment the `routes` block in [workers/search/wrangler.toml](../workers/search/wrangler.toml) (`api.jimbocho.app`) to make edge caching supported rather than opportunistic on `workers.dev`, and share links like `https://api.jimbocho.app/book/<id>` (or route `jimbocho.app/book/*` to the Worker) for rich Open Graph previews in WhatsApp, Threads, Telegram, and Google Search.

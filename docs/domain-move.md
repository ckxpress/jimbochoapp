# Moving from jimbocho.app to justbooks.store (Dec 2026)

The site now lives at **https://justbooks.store**. What changed in the repo:

- `site/CNAME` is `justbooks.store`, so the next Pages deploy serves there.
- The API Worker accepts both origins for the marketplace (sign-in, trades)
  and answers search to any origin (`*`), since search is public and cached
  by URL alone.
- Titles, `og:` tags, robots/sitemap, the static browse pages and tooling
  say justbooks.store.
- `workers/move/index.js` is the page that stays at jimbocho.app: it hands a
  reader's 我的書架 over to the new address in the URL fragment and forwards
  them to the same page there. `site/app.js` (`carryOver`) merges it.

Unchanged: the catalogue database stays at `db.jimbocho.app`, and the API
stays at `jimbocho-search.likerland.workers.dev`, so the Airwallex webhook URL
does not change. Keep the jimbocho.app domain registered while either is
in use.

## By hand, in this order

1. **DNS for justbooks.store** (at whoever holds the domain, or Cloudflare if
   you move it there — then set these records to *DNS only*, grey cloud):
   - `A` records for `justbooks.store`: 185.199.108.153, 185.199.109.153,
     185.199.110.153, 185.199.111.153
   - `AAAA`: 2606:50c0:8000::153, 2606:50c0:8001::153, 2606:50c0:8002::153,
     2606:50c0:8003::153
   - `CNAME` `www` → `ckxpress.github.io`
2. **R2 CORS**: Cloudflare → R2 → the catalogue bucket → Settings → CORS
   policy → add `https://justbooks.store` to `AllowedOrigins` (keep
   jimbocho.app). Without it the new site cannot read the database.
3. **Firebase**: Authentication → Settings → Authorized domains → add
   `justbooks.store`. Without it the sign-in email cannot be sent from there.
4. **Merge** the PR. Pages deploys with the new CNAME; GitHub → Settings →
   Pages should then show justbooks.store. Tick *Enforce HTTPS* once the
   certificate is issued (minutes to an hour).
5. **jimbocho.app**: once justbooks.store loads, deploy `workers/move` as a
   Worker on the custom domain `jimbocho.app` (steps in the file's header).
   Cloudflare will ask you to remove the existing `A`/`AAAA`/`CNAME` records
   for `jimbocho.app` (and `www`) that point at GitHub; let it. Do not touch
   `db.jimbocho.app`. GitHub Pages stops answering for jimbocho.app as soon
   as the CNAME changes, so do this straight after the merge.

Readers who were signed in on jimbocho.app sign in again at the new address;
browser storage does not move between domains, and the shelf is the only part
carried over.

## Replacing the Firebase project

Firebase uids belong to a project, so a new project (for a justbooks project
id) gives every reader a new uid. The Worker handles that: when an unknown uid
signs in with a verified email it already knows, it moves that account —
copies, trades, messages, payout details, suspension — to the new uid
(`adoptByEmail` in `workers/search/market.js`). Nobody loses anything; they
just sign in again.

1. Create the project, switch it to **Blaze** (Spark sends only 5 sign-in
   emails a day), set a budget alert.
2. Authentication → Sign-in method → Email/Password → enable **Email link**.
   Settings → Authorized domains → add `justbooks.store`.
3. Project settings → General → add a Web app; copy its `apiKey` and
   `projectId` into `site/auth-config.js`.
4. GitHub → Actions variables: `FIREBASE_PROJECT_ID` = the new id. Merge the
   auth-config change, which redeploys the site; re-run *Deploy API Worker*
   so it checks tokens against the new project.
5. Sign in on justbooks.store, copy your new uid from Firebase →
   Authentication → Users into `ADMIN_UIDS`, and re-run the Worker deploy.

Do steps 3 and 4 together: in between, the site and the Worker disagree on
the project and sign-in fails.

# Top 5 Disagreement Hunter, Step 1 deploy steps (no LLM)

This adds history plus a hunter ranking to the live sports monitor, still 100 percent free. The page stays at https://kalshi-polymarket-monitor.pages.dev and the Worker stays at https://morning-truth-dd47.ronitnpatel.workers.dev. Do the steps in order. Do not skip step (a) or (b), or the hunter will fall back to live mode with no history.

## What Step 1 adds

- A Worker cron every 15 minutes that fetches the same 4 categories the page already fetches (NFL games, NBA games, NBA champion, Champions League), matches them the same way, and writes one snapshot row per pair to D1.
- A deterministic Top 5 hunter ranking, in code, never in an LLM. Rank by absolute gap desc, then total volume desc. Tradable means the gap is at least 3 pts and volume is above that pair's recent median. When the top gap is under 3 pts, the page says so plainly and shows the top 5 as watch only, never an empty list.
- New Worker endpoints: GET /api/top-gaps, GET /api/history?pair_key=...&hours=24, GET /api/health.
- A "Top 5 disagreement hunter" section on the page, directly under the hero stats, showing generated time, pair count, rank, market, category, Poly percent, Kalshi percent, gap in points, 1h move, 24h move, and a Tradable, Watch, or Aligned badge.

## Deploy steps Ronit does in the dashboard

### (a) Create the D1 database named kalshi-history

1. Go to https://dash.cloudflare.com, sign in to the same free account as the Worker.
2. Left menu: Workers and Pages, then D1 (under Storage, or search D1 in the dashboard).
3. Choose Create, name it exactly `kalshi-history`, choose Create.
4. Open the new database, go to its Console tab, paste the full contents of `../worker/schema.sql` (no comment lines, SQL only), and click Execute. It creates two tables, `snapshots` and `hunter_runs`, plus indexes on (pair_key, ts) and (ts). Do not paste `schema.sql` here: its leading `--` comment lines make the D1 Console report "No SQL statements detected" even though the SQL is valid.
5. If the whole file still reports "No SQL statements detected", clear the console with `/clear`, then paste and run one statement at a time, in this order: first the `CREATE TABLE snapshots` statement, then `CREATE TABLE hunter_runs`, then each `CREATE INDEX` statement, clicking Execute after each one.
6. Confirm the tables appear in the database view before moving on. You should see `snapshots` and `hunter_runs` listed.

### (b) Bind D1 and add the cron trigger to the existing Worker

1. Open Workers and Pages, then open the existing Worker `morning-truth`.
2. Go to Settings, then Bindings, then Add binding, then D1 Database.
3. Variable name: exactly `DB` (capital letters). Database: choose `kalshi-history`. Save.
4. Still in Settings, go to Triggers, then Add Cron Trigger. Enter `*/15 * * * *` (every 15 minutes). Save. The free plan allows 5 cron triggers per account, and this uses 1.
5. Do not add an AI binding in Step 1. Workers AI is not used yet.

### (c) Replace the Worker code and deploy

1. In the `morning-truth` Worker, choose Edit code.
2. Delete the old code completely, paste the full contents of `../worker/worker.js`, and choose Deploy.
3. Keep the original file `../worker/worker.js` untouched in the workspace as the fallback. If anything goes wrong, paste that file back and deploy again to restore the proxy only version.
4. The proxy routes are unchanged in the new file: /trade-api/v2/ to Kalshi, /gamma/ to Polymarket Gamma, CORS *, 60 second edge cache, 404 at root.

### (d) Test the new endpoints in a browser

Open these two URLs (replace nothing, they use the live Worker URL):

- https://morning-truth-dd47.ronitnpatel.workers.dev/api/health
  - Expected before the first cron run: `{"ok":true,"db":true,"pairs_last_run":null,"last_run_ts":null}`
  - Expected after the first cron run (within 15 minutes): `pairs_last_run` is a number near 90, and `last_run_ts` is a recent time.
  - If `db` is false, the D1 binding in step (b) is missing or misnamed. Check the variable name is exactly `DB`.
- https://morning-truth-dd47.ronitnpatel.workers.dev/api/top-gaps
  - Expected: a JSON object with `generated_at`, `pair_count`, `top_gap_pts`, `state`, `message`, `source`, and a `top5` list of 5 entries.
  - `source` is `d1` after a cron run has stored a result, or `live` before the first run. Both are normal. `live` means the Worker computed the Top 5 on demand from the live APIs, with 1h and 24h moves set to null.
  - `state` is `no_tradable_gap` when the top gap is under 3 pts, or `tradable_found` when at least one pair clears the threshold with volume above its median.

### (e) Redeploy Pages

1. Open Workers and Pages, then the `kalshi-polymarket-monitor` Pages project, then Deployments.
2. Drag the whole `site` folder in again (same project, same URL). This creates a new deployment at the same URL: https://kalshi-polymarket-monitor.pages.dev
3. Open the live page and check the "Top 5 disagreement hunter" section under the hero stats. It should show a generated time, a pair count, and 5 ranked rows. The existing live table below it should still work, with the same filters, sorting, and 60 second auto-refresh.

## Free tier math

- Workers: 100,000 requests per day. The cron adds 96 runs per day. The page uses about 8 requests per refresh, plus 1 for /api/top-gaps.
- D1: 5 million rows read per day, 100,000 rows written per day, 5 GB storage, 500 MB per database.
- Snapshots: 91 pairs x 96 runs per day is about 8,736 rows written per day, well under the 100,000 per day limit. At roughly 200 bytes per row, that is about 1.7 MB per day. The Worker deletes snapshots older than 30 days on every cron run, so storage stays well under 500 MB.
- Workers AI: not used in Step 1, so 0 neurons used.

## If D1 is not yet bound

This is expected before step (b) is done, and the page is built to handle it.

- The proxy routes still work. The live table still loads.
- GET /api/top-gaps still returns a Top 5, computed live on demand, with `source` set to `live` and 1h and 24h moves set to null.
- GET /api/history returns HTTP 503 with a JSON error saying the D1 database is not bound yet, and telling you to add a D1 binding named DB.
- GET /api/health returns `db: false`, with `pairs_last_run` and `last_run_ts` set to null.
- The Hunter section on the page shows a setup note, not an error banner, saying history is not stored yet and pointing to this README.

## Test results, Nov 29, 2026 (Node run, before deploy)

- `node --check` on worker-with-history.js: passed.
- D1 schema applied to a local sqlite3 database: passed, tables and indexes created, synthetic rows inserted and read back.
- Live matching through the shipped Worker code against the live APIs: 94 matched pairs (NFL Games 11, NBA Games 17, NBA Champion 30, Champions League 36), 0 gaps at 5+ pts, 1 gap at 3+ pts. Top gap 3.0 pts (Arsenal, Champions League, Polymarket 15.5 percent, Kalshi 12.5 percent). This matches the known live state from Nov 28 (91 pairs, top gap 2.5 pts, 0 gaps at 5+ pts), with the slate having rolled forward by one day.
- Hunter ranking on that live run: state `tradable_found` (Arsenal clears 3 pts with volume above 0, no history yet), Top 5 in order Arsenal, Barcelona, Washington Wizards vs Charlotte Hornets, Oklahoma City Thunder, New York Knicks.
- Synthetic fixture test for moves and median: a pair with gap 4.0 pts, a snapshot 2 hours ago at 1.5 pts, and a snapshot 25 hours ago at 1.0 pts correctly produced move_1h_pts 2.5, move_24h_pts 3.0, and tradable true.
- Worker HTTP test with no DB bound: /api/health returned 200 with db false, /api/history returned 503 with a clear JSON error, / returned 404, /api/top-gaps returned 200 with source live and top_gap_pts 3.
- Page check: HTML tags balanced, no duplicate IDs, all existing IDs unchanged, all 3 script blocks pass `node --check`, Hunter fetch code present.

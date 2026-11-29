# Gap Explainer v2, Step 2 deploy steps (on click only, Workers AI)

This adds an "Explain this gap" button to the Top 5 hunter rows only, still 100 percent free. The page stays at https://kalshi-polymarket-monitor.pages.dev and the Worker stays at https://morning-truth-dd47.ronitnpatel.workers.dev. Do the steps in order. Nothing here runs the LLM on page load, and nothing here predicts a winner.

## What Step 2 adds

- A Worker endpoint: POST /api/explain. It calls Workers AI with the `AI` binding, model `@cf/meta/llama-3.1-8b-instruct-fast`, temperature 0.4, max tokens 250 (v2, was 0.2 and 150 in v1).
- The endpoint is sent only the numbers for the one row you clicked, plus deterministic features computed in code, never by the LLM: market, category, market type (live game or future), both prices, gap in points, which venue is higher, both volumes, volume ratio (Kalshi divided by Polymarket), liquidity verdict (thin, moderate, or deep) and tradability, gap direction (widening, narrowing, unchanged, or unknown), which venue moved in the last hour and by how much (from the D1 snapshot at or before 1 hour ago, or not available when there is no history yet), and the 1h and 24h gap moves (null when there is no history yet). The system prompt is few-shot, with 3 examples showing different patterns (Polymarket moved and the gap narrowed, Kalshi moved and the gap widened, thin volume on a future and not tradable). Sentence 1 must state both prices, sentence 2 must pick the 1 or 2 most relevant distinctive features, sentence 3 only if history exists. It must use only those numbers, and never invent odds, prices, news, injuries, or reasons.
- If a required number is missing or invalid, the endpoint returns `{abstained: true, explanation: "Not enough data to explain this gap."}` without calling the LLM at all.
- Numbers are rounded before they go into the LLM prompt only: volumes to whole numbers, prices to 1 decimal place, gap and moves to 1 decimal place. This is the Nov 29, 2026 fix for the live bug where the LLM copied a raw float, 109465.39341999996, verbatim. The API input and output shapes are unchanged.
- An "Explain this gap" button on each of the 5 hunter rows only, not on the 94 main table rows. Clicking it shows a loading state, disables the button while loading, then shows the explanation inline under that row with the model name and "Prices are informational only." A shown explanation is kept if the page refreshes, so the 60 second auto-refresh does not wipe it.
- A simple guard against spam burning the free allowance: 10 explanation requests per minute per visitor. The 11th rapid request returns HTTP 429 with a message to wait a minute.

## Deploy steps Ronit does in the dashboard

### (a) Add the AI binding to the existing Worker

1. Go to https://dash.cloudflare.com, sign in to the same free account as the Worker.
2. Left menu: Workers and Pages, then open the existing Worker `morning-truth`.
3. Go to Settings, then Bindings, then Add binding, then AI.
4. Variable name: exactly `AI` (capital letters). Save.
5. Do not change the existing `DB` binding or the `*/15 * * * *` cron trigger. Step 2 keeps both.

### (b) Replace the Worker code and deploy

1. In the `morning-truth` Worker, choose Edit code.
2. Delete the old code completely, paste the full contents of `../worker/worker.js`, and choose Deploy.
3. Keep the file `../worker/worker.js` untouched in the workspace as the fallback. If anything goes wrong, paste that file back and deploy again to restore the Step 1 Worker (proxy, D1, hunter, no explainer).
4. The proxy routes, D1 cron, and hunter endpoints are unchanged in the new file: /trade-api/v2/ to Kalshi, /gamma/ to Polymarket Gamma, GET /api/top-gaps, GET /api/history, GET /api/health, CORS *, 60 second edge cache, 404 at root.

### (c) Redeploy Pages

1. Open Workers and Pages, then the `kalshi-polymarket-monitor` Pages project, then Deployments.
2. Drag the whole `site` folder in again (same project, same URL). This creates a new deployment at the same URL: https://kalshi-polymarket-monitor.pages.dev
3. Open the live page and check the "Top 5 disagreement hunter" section under the hero stats. Each of the 5 rows should now have an "Explain this gap" button. The existing live table below it should still work, with the same filters, sorting, and 60 second auto-refresh.

### (d) Test the explain endpoint with curl

Run this in a terminal, using a real row from the live Top 5 (Baltimore Ravens vs Houston Texans, Polymarket 56.5 percent, Kalshi 61.5 percent, gap 5.0 pts):

```bash
curl -s -X POST https://morning-truth-dd47.ronitnpatel.workers.dev/api/explain \
  -H "Content-Type: application/json" \
  -d '{"pair_key":"NFL Games|2026-11-29|BAL-HOU","market":"Baltimore Ravens vs Houston Texans","category":"NFL Games","poly_pct":0.565,"kalshi_pct":0.615,"gap_pts":5.0,"poly_vol":828069,"kalshi_vol":2534702,"move_1h_pts":null,"move_24h_pts":null}'
```

A good response looks like this (the exact wording varies, the shape does not):

```json
{"explanation":"Kalshi prices the Ravens 5.0 points higher than Polymarket, at 61.5 percent versus 56.5 percent. The gap is unexplained by the data given.","model":"@cf/meta/llama-3.1-8b-instruct-fast","abstained":false}
```

What each field means: `explanation` is 2 to 3 sentences using only the numbers you sent, `model` is the Workers AI model that wrote it, `abstained` is false when the model answered.

Other responses you may see, all normal:

- Missing numbers, for example no `poly_pct`: HTTP 200 with `{"explanation":"Not enough data to explain this gap.","model":"@cf/meta/llama-3.1-8b-instruct-fast","abstained":true}`. The LLM is not called.
- Bad body, for example invalid JSON or a missing `market`: HTTP 400 with a JSON error naming the problem.
- AI binding not added yet (step (a) skipped): HTTP 503 with a JSON error saying Workers AI is not bound yet. The proxy, D1, and hunter routes still work.
- More than 10 clicks in a minute from one visitor: HTTP 429 with a message to wait a minute.

Then test it in the browser: open the live page, click "Explain this gap" on the Baltimore row, and confirm the explanation appears under that row with the model name and "Prices are informational only."

## Free tier math

- Workers AI free is 10,000 neurons per day. On-click only, with a 250 token cap and temperature 0.4, that is roughly several hundred short explanations per day on Llama 3.1 8B, about 15 to 25 neurons per explanation.
- The LLM never runs on page load and never runs for the 94 main table rows, only for a hunter row you click. Each click is one Workers AI call.
- Workers: 100,000 requests per day. Each explanation is 1 request, on top of the Step 1 usage (cron 96 per day, page about 8 requests per refresh, plus 1 for /api/top-gaps).
- D1: unchanged from Step 1.

## If AI is not yet bound

This is expected before step (a) is done, and the page is built to handle it.

- The proxy routes still work. The live table still loads. The hunter Top 5 still loads.
- POST /api/explain returns HTTP 503 with a JSON error saying Workers AI is not bound yet.
- Clicking "Explain this gap" on the page shows a setup note under that row, not an error banner, saying to add the Workers AI binding named AI. The live table still works.

## Test results, Nov 29, 2026 (Node run, before deploy)

- `node --check` on worker-with-explain.js: passed, for v1 and again for v2.
- `node --check` on all 3 page script blocks in the edited index.html: passed.
- Explain endpoint test in Node with a mocked AI binding, 30 checks, 0 failed: prompt contains the exact numbers (56.5 percent, 61.5 percent, +5.0 points, market name), system prompt forbids inventing and caps at 2 to 3 sentences, valid Baltimore row returns 200 with abstained false and the model name, AI called once with temperature 0.2 and max_tokens 150, missing kalshi_pct abstains with the exact text and does not call the AI, invalid JSON and missing market return 400, no AI binding returns 503, GET /api/explain returns 405, /api/health still works and root still returns 404, 11th rapid request from one IP returns 429.
- Diff against worker-with-history.js: only 6 lines removed (header, CORS methods, method gate, named exports) and 175 lines added, all explain code. Proxy, D1, cron, and hunter endpoints are unchanged.
- Page check: HTML tags balanced, no duplicate IDs (37 IDs, all existing IDs unchanged), Explain button present in the hunter rows only and not in the main table render, no em dashes in the new files.

## Explainer v2, Nov 29, 2026, what changed and why

V1 explanations all sounded the same, because the LLM was only given 6 numbers and the moves were usually null. V2 gives it distinctive features, all computed in code.

Before, Saints vs Bengals, v1 live: "The gap between Kalshi and Polymarket prices is +3.0 points, with Kalshi being higher. This gap is present despite Polymarket having significantly lower volume, with 109465.39341999996 compared to Kalshi's 2732237.8." No prices stated, raw float volume, generic reasoning.

After, Saints vs Bengals, v2 prompt (mocked AI test, Nov 29, 2026): the prompt now contains "Kalshi 85.5 percent, Polymarket 82.5 percent, gap +3.0 points, volume ratio 25 times, liquidity deep, tradable, gap widening, Polymarket move +0.0 points, Kalshi move +2.0 points". A v2 answer should read: "Kalshi prices the Saints at 85.5 percent vs Polymarket at 82.5 percent, a +3.0 point gap. Kalshi moved up 2.0 points in the last hour while Polymarket did not move, so Kalshi is driving the gap wider. Kalshi volume is about 25 times Polymarket volume, so the Kalshi price is the deeper market here."

Baltimore vs Texans, v2 prompt, no history yet: "Kalshi 61.5 percent, Polymarket 56.5 percent, gap +5.0 points, volume ratio 3.1 times, liquidity deep, gap direction unknown, history not available". A v2 answer should state both prices first, then the volume ratio and liquidity, and must not invent a move.

Test results, v2, Nov 29, 2026, Node with a mocked AI: 37 checks, 0 failed, including Saints features (volume ratio about 25, Kalshi move +2.0, widening, live game, deep), Baltimore features (live game, deep, history not available), Arsenal features (future, thin, Polymarket higher, not tradable), missing kalshi_pct still abstains without calling the AI, and the AI is called with temperature 0.4 and max_tokens 250. The live LLM wording will vary, the prompt and features do not.

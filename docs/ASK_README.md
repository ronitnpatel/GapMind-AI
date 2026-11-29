# Ask the Market Agent, Step 4 deploy steps

This adds a third tab, "Ask the Market Agent", to the page at https://kalshi-polymarket-monitor.pages.dev, backed by a new Worker endpoint POST /api/ask on https://morning-truth-dd47.ronitnpatel.workers.dev. It is still 100 percent free. It is not a generic chatbot: it is a bounded agent loop with 5 tools, a step limit of 5, and a visible trace log. It never predicts a winner, never places a bet, and never invents news.

## What it does

Ask one question, on click only, never on page load. Example questions on the page:

- What is the biggest NFL gap today?
- Has the biggest gap moved in the last hour?
- Explain the biggest gap today

The agent loop, in order, max 5 steps:

1. get_live_odds: fetch all matched pairs live, rank by absolute gap. Falls back to the latest stored hunter run from D1 if the live fetch fails.
2. get_history: D1 snapshots for the top pair, 1h and 24h moves. If there is no history yet, the trace says so and the answer does not guess a move.
3. calc_ev_and_kelly: only when you ask for EV or Kelly. EV and Kelly are computed in code from the two prices, never by the LLM. For a $1 stake, decimal odds are 1 divided by the Polymarket price, the reference probability is the Kalshi price, EV per $1 is reference times (odds minus 1) minus (1 minus reference), Kelly fraction is (b times p minus q) divided by b, capped at 0 to 1. Informational only, not trading advice.
4. get_news: only when you ask about news or an injury. It always returns "no news source connected", never invents news.
5. explain_gap: one call to the Explainer v2 prompt, with v2 features (volume ratio, mover, gap direction, liquidity, market type), temperature 0.4, max tokens 250, model `@cf/meta/llama-3.1-8b-instruct-fast`. The LLM is used only for the final synthesis, never for numbers, and never to plan. Planning is a deterministic keyword router with word boundaries, so "Cleveland" does not trigger the EV tool.

The page shows the trace log, one line per step with the tool name and a summary with exact numbers, then the answer, then the top pair with both prices and the gap, then the model name and "Prices are informational only."

## Refusals and not-tracked markets, no LLM call

- "Who will win Baltimore vs Houston?" returns: "I do not predict winners. I can explain the biggest gap, show how it moved, or calculate EV and Kelly for a gap, using only the live prices." Trace: one step, tool "refuse".
- "Place a bet on the Ravens" returns a bet refusal in the same shape.
- A named market that is not in the tracked pairs, for example "Explain Lakers vs Celtics" when that game is not in the 48 hour window, returns: "That market is not tracked. I only track NFL games, NBA games, the NBA 2027 champion, and the Champions League winner, inside the 48 hour game window for games. Ask about the biggest gap today instead." No LLM call.

## Response shape

```json
{
  "answer": "Kalshi prices the Saints at 85.5 percent vs Polymarket at 82.5 percent, a +3.0 point gap. ...",
  "trace": [
    {"step": 1, "tool": "get_live_odds", "summary": "Fetched 94 matched pairs live across 4 categories."},
    {"step": 2, "tool": "get_history", "summary": "No history yet for New Orleans Saints vs Cincinnati Bengals, 1h and 24h moves are not available."},
    {"step": 3, "tool": "explain_gap", "summary": "Called the explainer with both prices, gap +3.0 points, volume ratio 25.0 times, liquidity deep."}
  ],
  "top_pair": {"pair_key": "NFL Games|2026-11-29|CIN-NO", "category": "NFL Games", "market": "New Orleans Saints vs Cincinnati Bengals", "poly_pct": 0.825, "kalshi_pct": 0.855, "gap_pts": 3.0, "poly_vol": 109465, "kalshi_vol": 2732238, "move_1h_pts": null, "move_24h_pts": null},
  "ev_kelly": null,
  "model": "@cf/meta/llama-3.1-8b-instruct-fast",
  "abstained": false
}
```

When EV and Kelly are asked for, `ev_kelly` is an object, for example Baltimore 56.5 percent vs 61.5 percent: `{"reference_pct": 0.615, "entry_pct": 0.565, "decimal_odds": 1.77, "edge_pts": 5.0, "ev_per_dollar": 0.088, "kelly_fraction": 0.115, "kelly_pct": 11.5}`.

Other responses, all normal:

- Bad body, for example an empty question or a question over 500 characters: HTTP 400 with a JSON error.
- AI binding not added yet: HTTP 503 with a JSON error saying Workers AI is not bound yet. The proxy, D1, and hunter routes still work.
- More than 10 questions in a minute from one visitor: HTTP 429 with a message to wait a minute.
- GET /api/ask: HTTP 405, method not allowed.

## Deploy steps Ronit does in the dashboard

No binding change is needed. The AI binding named `AI` and the D1 binding named `DB` are already set up from Steps 1 and 2, and the cron `*/15 * * * *` is unchanged.

### (a) Replace the Worker code and deploy

1. In the `morning-truth` Worker, choose Edit code.
2. Delete the old code completely, paste the full contents of `../worker/worker.js`, and choose Deploy. This one file now contains Explainer v2 and POST /api/ask.
3. Keep `../worker/worker.js` untouched in the workspace as the fallback. If anything goes wrong, paste that file back and deploy again to restore the Step 1 Worker (proxy, D1, hunter, no explainer, no Ask agent).

### (b) Redeploy Pages

1. Open Workers and Pages, then the `kalshi-polymarket-monitor` Pages project, then Deployments.
2. Drag the whole `site` folder in again (same project, same URL). This creates a new deployment at the same URL: https://kalshi-polymarket-monitor.pages.dev
3. Open the live page and check the three tabs: "All markets" (default), "Disagreement Hunter Agent", and "Ask the Market Agent". The Ask tab should show a question box, 3 example questions, and no answer until you ask. Click "What is the biggest NFL gap today?" and confirm a trace log appears, then an answer with both prices.

### (c) Test /api/ask with curl

Biggest NFL gap:

```bash
curl -s -X POST https://morning-truth-dd47.ronitnpatel.workers.dev/api/ask \
  -H "Content-Type: application/json" \
  -d '{"question":"What is the biggest NFL gap today?"}'
```

Refusal, no LLM call:

```bash
curl -s -X POST https://morning-truth-dd47.ronitnpatel.workers.dev/api/ask \
  -H "Content-Type: application/json" \
  -d '{"question":"Who will win Baltimore vs Houston?"}'
```

Expected: HTTP 200, `abstained: true`, answer starting "I do not predict winners", trace with one step, tool "refuse".

EV and Kelly:

```bash
curl -s -X POST https://morning-truth-dd47.ronitnpatel.workers.dev/api/ask \
  -H "Content-Type: application/json" \
  -d '{"question":"What is the EV and Kelly for the biggest gap?"}'
```

Expected: HTTP 200, `ev_kelly` present with `ev_per_dollar` and `kelly_pct`, trace includes `calc_ev_and_kelly`.

## Free tier math

- One Ask question is about 3 tool calls plus 1 LLM call, roughly 15 to 25 neurons, so about 400 to 600 questions per day fit in the 10,000 free neurons per day, and real traffic will be far below that.
- The LLM never runs on page load, only when you click Ask. The router is deterministic code, no LLM planner call, so planning costs 0 neurons.
- Workers: 100,000 requests per day. Each question is 1 request, plus the live odds fetch inside the Worker, which does not count as a page request.
- D1: history reads for one pair per question, well inside the 5 million rows read per day.

## Test results, Nov 29, 2026, Node, before deploy

- `node --check` on worker-with-explain.js: passed.
- `node --check` on all 3 page script blocks in the edited index.html: passed.
- Mocked AI test, 37 checks, 0 failed: Ask router picks NFL biggest, history, explain, EV and Kelly, news, predict refusal, bet refusal, named teams Lakers and Celtics, and Cleveland does not trigger EV. EV and Kelly on Baltimore 56.5 percent vs 61.5 percent returns EV 0.088 per $1 and Kelly 11.5 percent.
- End to end Worker test in Node with a mocked AI and live APIs: POST /api/ask "Who will win Baltimore vs Houston?" returned 200, abstained true, 0 AI calls. POST "Place a bet on the Ravens" returned 200, abstained true, 0 AI calls. POST "What is the biggest NFL gap today?" returned 200, fetched 94 matched pairs live, trace get_live_odds, get_history, explain_gap, top pair New Orleans Saints vs Cincinnati Bengals, 1 AI call. GET /api/ask returned 405. POST /api/explain with the Saints row returned 200, AI called with temperature 0.4 and max_tokens 250, system prompt contains the 3 few-shot examples, user prompt contains the volume ratio.
- Eval harness: 58 cases, 52 passed, 89.7 percent, Ask cases 8/8. See `eval/results.md` and `EVAL_README.md`.

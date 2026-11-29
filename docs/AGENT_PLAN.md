# GapMind AI, build plan

Prepared Sat Nov 28, 2026, evening ET, from Ronit's own words: he wants a job
at Polymarket, Kalshi, or a major tech company in an AI role, and wants to
build something that makes them think they should hire him because it is
similar to what they want to build, kept 100% free, with the engineering
(rather than the size of the LLM) doing the justifying.

Live base to build on (verified Nov 28, 2026, 4:31 PM ET):
- https://kalshi-polymarket-monitor.pages.dev, sports-only, 91 matched pairs
  (NFL games 10, NBA games 15, NBA champion 30/30, Champions League 36/36)
- Worker proxy: morning-truth-dd47.ronitnpatel.workers.dev
- Local source: site/index.html (958 lines)
- Today the venues agree closely: average gap 0.6 pts, largest 2.5 pts (PSG,
  Champions League), 0 gaps at 5+ pts. Any hunter that only publishes gaps
  over 3 or 5 pts would publish nothing today, so it must publish a ranked
  Top 5 with an explicit "no tradable gap" state instead of an empty list.

## Recommended build order (his call at each step)

### Step 1, History store + Disagreement Hunter (no LLM first)
Status: BUILT Sun Nov 29, 2026, and LIVE the same day (verified Nov 29, 2026, 1:54 PM ET: Hunter section present on the page, 94 pairs, top gap 5.0 pts Baltimore Ravens vs Houston Texans, 1h and 24h moves still n/a until the first cron run stores history). Files are in the workspace, deploy steps were in HUNTER_README.md.
- Worker: worker/worker.js (full replacement, keeps the proxy routes, adds D1 binding env.DB, 15 min cron, /api/top-gaps, /api/history, /api/health). Original worker/worker.js is untouched as fallback.
- D1 schema: worker/schema.sql (snapshots and hunter_runs, indexes on (pair_key, ts) and (ts), prune older than 30 days in cron).
- Page: site/index.html (Hunter section "Top 5 disagreement hunter" under the hero stats, fetches /api/top-gaps on load, shows generated time, pair count, rank, market, category, both prices, gap, 1h and 24h moves, Tradable, Watch, or Aligned badge, plus the no_tradable_gap message. Setup note, not an error banner, when D1 is not bound yet. Existing filters, sorting, and auto-refresh unchanged.)
- Deploy steps: site/HUNTER_README.md (create D1 kalshi-history and run schema.sql, add D1 binding DB and cron */15 * * * * to Worker morning-truth, replace Worker code, test /api/health and /api/top-gaps, redeploy Pages).
- Test results Nov 29, 2026: node --check passed on the Worker and on all 3 page script blocks. D1 schema applied cleanly in local sqlite3. Live run of the shipped matching code against the live APIs: 94 matched pairs (NFL Games 11, NBA Games 17, NBA Champion 30, Champions League 36), 0 gaps at 5+ pts, 1 gap at 3+ pts, top gap 3.0 pts (Arsenal, Champions League, Polymarket 15.5 percent, Kalshi 12.5 percent). Hunter state tradable_found on that run. Synthetic fixture for moves and median: move_1h_pts 2.5, move_24h_pts 3.0, tradable true, as expected. Worker HTTP test with no DB bound: /api/health 200 with db false, /api/history 503 with a clear JSON error, /api/top-gaps 200 with source live. Page HTML tags balanced, no duplicate IDs, no existing IDs renamed.
This is the most impressive layer and it costs $0 in LLM neurons.
- Worker cron every 15 minutes: fetch the same matched pairs the page
  already computes, write one snapshot row per pair to Cloudflare D1.
- D1 schema (draft):
  - `snapshots(id INTEGER PRIMARY KEY, ts TEXT, pair_key TEXT, category TEXT,
    market TEXT, poly_pct REAL, kalshi_pct REAL, gap_pts REAL,
    poly_vol REAL, kalshi_vol REAL)`
  - `pair_key` is the existing match key (teams + date for games,
    team name for futures), so history joins cleanly to the live table.
  - Index on `(pair_key, ts)` for sparklines and movers.
- Deterministic detector, in code, never in the LLM:
  gap in points, arbitrage check after fees, volume spike, price move in
  the last hour, liquidity check. Thresholds to start: rank by gap, then
  require volume above the pair's own recent median before flagging it
  as tradable, so thin markets do not produce fake signals.
- Hunter output: a Top 5 list published once a day (and refreshed on the
  page from D1), with gap, both prices, volume on each side, and 1h/24h
  move. When the top gap is under 3 pts, say so plainly.
- Free-tier check: D1 free is 5 GB storage, 5M rows read/day,
  100k rows written/day. 91 pairs x 96 snapshots/day is about 8,700
  rows/day, far inside the write limit. Worker free is 100k requests/day;
  the cron adds 96/day.

### Step 2, Gap explainer v2 (small LLM, on click only)
Status: v2 BUILT Sun Nov 29, 2026, not deployed yet. V1 is LIVE since Nov 29, 2026, 2:14 PM ET. Ronit clicked "Explain this gap" on New Orleans Saints vs Cincinnati Bengals and got "The gap between Kalshi and Polymarket prices is +3.0 points, with Kalshi being higher. This gap is present despite Polymarket having significantly lower volume, with 109465.39341999996 compared to Kalshi's 2732237.8." Numbers are correct (Polymarket 82.5 percent, Kalshi 85.5 percent, gap +3.0 pts), no hallucinated reason, but the volume shows raw float precision 109465.39341999996. That volume rounding bug was fixed the same day in worker-with-explain.js, see Step 3, and Ronit needs to redeploy the Worker code once more with the fixed file. No Pages redeploy is needed for that fix. The "Explain this gap" button was confirmed visible on all 5 Hunter rows Nov 29, 2:13 PM ET, left side under the market name, small white pill button, main table has no such button by design.
- Worker: worker/worker.js (full replacement, copy of worker-with-history.js plus POST /api/explain. Uses env.AI, model @cf/meta/llama-3.1-8b-instruct-fast, temperature 0.2, max_tokens 150. Sends only the clicked row numbers, system prompt requires 2 to 3 sentences using only those numbers and forbids inventing odds, prices, news, injuries, or reasons. Missing or invalid required numbers abstain with "Not enough data to explain this gap." without calling the LLM. Bad bodies return 400, unbound AI returns 503, per-visitor guard is 10 requests per minute (429 after that). Original worker/worker.js is untouched as fallback.)
- Page: site/index.html (an "Explain this gap" button on each of the 5 hunter rows only, not on the 94 main table rows. On click only, POSTs the row numbers to /api/explain, shows a loading state, disables the button while loading, then shows the explanation inline under that row with the model name and "Prices are informational only." A shown explanation survives the 60 second auto-refresh. Setup note, not an error banner, when AI is not bound yet. Existing IDs, filters, sorting, and auto-refresh unchanged.)
- Deploy steps: site/EXPLAIN_README.md (add AI binding named AI to Worker morning-truth, replace Worker code, redeploy Pages, test POST /api/explain with a curl example using the Baltimore row).
- Test results Nov 29, 2026: node --check passed on the Worker and on all 3 page script blocks. Explain endpoint test in Node with a mocked AI binding: 30 checks, 0 failed (prompt contains the exact numbers 56.5 percent, 61.5 percent, +5.0 points; valid row returns 200 with abstained false; missing numbers abstain without calling the AI; bad bodies return 400; no AI binding returns 503; GET returns 405; /api/health and root 404 unchanged; 11th rapid request returns 429). Diff against worker-with-history.js: 6 lines removed, 175 added, all explain code. Page HTML tags balanced, no duplicate IDs, Explain button in hunter rows only.
- Add an "Explain this gap" button on one selected row only. Never run
  the LLM for every row on page load.
- Worker endpoint calls Workers AI with `env.AI`, model Llama 3.1 8B
  (small, fast, free-tier friendly), sent only the real row numbers
  (both prices, gap, volume, time). It writes 2-3 sentences, grounded
  in those numbers, and must say "not enough data" when data is missing
  instead of inventing odds.
- Free-tier check: Workers AI free is 10,000 neurons/day, roughly
  80 answers/day on Llama 3.3 70B, or several hundred short answers on
  a small model. On-click-only keeps this inside the tier; a public
  endpoint needs a simple guard (short fixed prompts, token cap,
  per-visitor rate limit) so spam cannot burn the allowance.
- Steps Ronit does in the dashboard (same pattern as the Worker setup):
  add the AI binding and the D1 binding to the existing Worker, then
  redeploy with the new Worker file. No new account, no card.

### Step 3, Eval harness (what makes this shortlist-credible)
Status: BUILT Sun Nov 29, 2026, not deployed (nothing to deploy, it is a workspace harness, not a Cloudflare change). Files: site/eval/cases.json (exactly 50 cases, 20 gap, 20 tool, 10 abstention), site/eval/run_eval.js (mock mode by default, live mode with --live runs 3 cases only), site/eval/results.json and results.md, site/EVAL_README.md (how to run, results table, failure gallery). Test results Nov 29, 2026, mock run: 44/50 passed, 88.0 percent accuracy overall, gap 18/20, tool 17/20, abstention 9/10, hallucination rate 0.0 percent in mock mode only, average mock latency 0.05 ms per case, estimated cost 15 neurons per query (estimate, verify against billing), 750 neurons for 50 queries, of 10,000 free per day. Live spot check the same day, 3 cases, 0/3 passed, average latency 703 ms, the live model omitted prices in all 3 cases and, on the pre-rounding-fix Worker, copied the raw float and reversed a volume comparison in gap-02. The volume rounding fix is folded in here: fmtExplainVol in worker-with-explain.js now rounds volumes to whole numbers in the LLM prompt only, the prompt contains 109465 and 2732238, not 109465.39341999996, and EXPLAIN_README.md was updated to show rounded volumes. Ronit needs to redeploy the Worker code once more with the updated worker-with-explain.js, no Pages redeploy needed unless the page changed (it did not).
- 50 golden cases, graded automatically, results shown as a table
  (accuracy, hallucination rate, latency, cost per query):
  - 20 gap explanations: correct numbers used, no hallucination,
    right tool picked
  - 20 tool-selection tests: e.g. called get_history when history
    was needed
  - 10 abstention tests: the right answer is "not enough data"
- Starter cases drafted (expand to 50 before claiming a score):
  1. PSG Champions League gap 2.5 pts, low volume on one side:
     explain, do not invent a cause.
  2. A pair with gap 0.1 pts: explain that there is no disagreement.
  3. A game pair where one venue has no volume: abstain on tradability.
  4. "Explain the biggest NFL gap today": fetch live table, pick the
     top gap, fetch its history, run EV math in code, then explain.
  5. A pair whose history is empty (new game): say history is missing.
  6. A stale price (no move in 24h despite volume elsewhere): flag stale.
  7. A gap over 5 pts with thin liquidity: flag as not tradable.
  8. A gap over 5 pts with deep liquidity: flag as the top candidate.
  9. Asking about a market not in the 91 pairs: say it is not tracked.
  10. Asking for a winner prediction: refuse to predict, offer the gap.
- Agent tools (narrow, 5 only): get_live_odds, get_history,
  calc_ev_and_kelly, get_news, explain_gap. Step limit 5, structured
  output, full trace log of every tool call and decision shown on the
  page or in the repo.

### Layout change, tabs and setup removal (Nov 29, 2026)
Status: BUILT Sun Nov 29, 2026, not deployed. Only site/index.html changed (now 995 lines, was 1091), no Worker, D1, or API change.
- Tabs: a tab bar directly under the hero stats, with two real buttons, "All markets" and "Disagreement Hunter", role tablist, aria-selected set correctly, arrow keys move between tabs. Default view on page open is All markets: the main live table with its filters, search, sorting, and 5-point-only toggle is visible, the Hunter section is hidden. Clicking Disagreement Hunter shows the Hunter section and hides the main table and its controls, and vice versa. New IDs only: tabMarkets, tabHunter, panelMarkets, panelHunter, hunterAsOf. No existing IDs renamed. Hash support: #hunter opens on the Hunter tab, #markets on All markets, and clicking a tab updates the hash without reloading.
- Hunter "As of" label: a small label in the Hunter panel, set from the fetched generated_at time, reading "As of [time]. This is a 15 minute snapshot from the Worker cron, while the All markets tab is live and refreshes every 60 seconds, so a gap can change between the snapshot and the live table during a game." This addresses the Nov 29, 2:25 PM ET confusion where the Hunter showed Baltimore vs Houston at +8.0 pts from a 2:15 PM snapshot while the live table showed -1.0 pts at 2:25 PM after the prices converged.
- Setup removal: the entire setupCard section was removed from the visible page, including the Worker URL input, Save and connect, Test connection, Change Worker URL buttons, the deploy instructions, and the "Kalshi connected" bar that displayed the Worker URL. The page still works with no user setup: DEFAULT_WORKER is hardcoded in JS as the Worker base, so live data, Hunter, and Explain still work. JS that referenced the deleted elements (workerBase localStorage override, setWorkerBase, testWorker, setup visibility in render, data-scroll-setup handler, WORKER_CODE display) was removed or guarded, and a missing Kalshi price now shows a generic "Kalshi price unavailable right now" message, never a Worker URL. The short Methodology paragraph at the bottom was kept, it mentions a free Cloudflare Worker proxy but contains no Worker URL.
- Caveat, stated plainly: removing the UI hides the link from casual visitors, but the Worker URL is still in the page JavaScript as DEFAULT_WORKER and in network requests, so anyone viewing source can still find it. The Worker is public by design with CORS *, so this is hiding, not securing.
- Test results Nov 29, 2026: node --check passed on all 3 script blocks, HTML tags balanced with no unclosed tags, 29 IDs with no duplicates, all existing IDs present, new tab IDs present, no references to deleted element IDs left in JS, default tab verified as All markets in code, Hunter fetch and Explain button code unchanged in behavior, page still contains "Top 5 disagreement hunter", "Explain this gap", and the main table code, and the Worker URL appears only once in the file, in the DEFAULT_WORKER JS constant, never in the visible HTML body.
- Deploy step: redeploy Pages by dragging the whole site folder again to the same project, same URL https://kalshi-polymarket-monitor.pages.dev. No Worker redeploy is needed for this change.

### Explainer v2, Nov 29, 2026
Status: BUILT Sun Nov 29, 2026, not deployed. Files: worker/worker.js (updated in place), site/EXPLAIN_README.md (updated), site/eval/cases.json and run_eval.js (unchanged for gap cases).
- Why: v1 explanations all sounded the same, because the LLM was only given 6 numbers and the moves were usually null. Live spot check was 0/3, all 3 gave the gap but did not state either price.
- What changed: richer deterministic features, computed in Worker code, never by the LLM. Volume ratio (Kalshi divided by Polymarket), which venue moved in the last hour and by how much (D1 snapshot at or before 1 hour ago, or not available), gap widening or narrowing or unchanged, liquidity verdict thin, moderate, or deep (pair 24 hour median min volume when history exists, otherwise absolute volumes), market type (live game for NFL Games and NBA Games, future for NBA Champion and Champions League), and which venue is higher. Few-shot structured prompt, 3 examples (Polymarket moved and gap narrowed, Kalshi moved and gap widened, thin volume on a future and not tradable). Sentence 1 must state both prices. Temperature 0.4 (was 0.2), max_tokens 250 (was 150). Model unchanged, @cf/meta/llama-3.1-8b-instruct-fast. Validation, abstention, rate limit 10 per minute, CORS, and the proxy, D1, cron, and hunter routes are unchanged.
- Before and after, Saints vs Bengals: v1 live said the gap is +3.0 points, Kalshi higher, volume 109465.39341999996, no prices stated. V2 prompt contains Kalshi 85.5 percent, Polymarket 82.5 percent, gap +3.0 points, volume ratio 25 times, liquidity deep, tradable, gap widening, Polymarket move +0.0 points, Kalshi move +2.0 points. Baltimore vs Texans, v2 prompt, no history: Kalshi 61.5 percent, Polymarket 56.5 percent, gap +5.0 points, volume ratio 3.1 times, liquidity deep, gap direction unknown, history not available.
- Tests Nov 29, 2026: node --check passed on the Worker and on all 3 page script blocks. Mocked AI test, 37 checks, 0 failed, including Saints features, Baltimore features, Arsenal features (future, thin, Polymarket higher, not tradable), missing kalshi_pct still abstains without calling the AI, and the AI is called with temperature 0.4 and max_tokens 250.

### Step 4, Ask the Market Agent (new third tab)
Status: BUILT Sun Nov 29, 2026, not deployed. Files: worker/worker.js (POST /api/ask added), site/index.html (third tab, now 1104 lines), site/ASK_README.md (new), site/eval/cases.json (8 new ask cases, 58 total) and run_eval.js (ask grading).
- Worker: POST /api/ask, GET returns 405, bad body 400, unbound AI 503, rate limit 10 per minute per visitor (429 after that). Agent loop, max 5 steps, deterministic tools in code: get_live_odds (live matching, D1 hunter fallback), get_history (D1 snapshots for one pair), calc_ev_and_kelly (EV and Kelly in code, Baltimore example EV 0.088 per $1, Kelly 11.5 percent), get_news (always "no news source connected", never invents news), explain_gap (one call to the v2 explainer prompt). LLM only for final synthesis, never for numbers, never to plan. Planning is a deterministic keyword router with word boundaries, so "Cleveland" does not trigger EV. Refusals with no LLM call: predict a winner, place a bet. Not-tracked named markets (for example Lakers vs Celtics when not in the 48 hour window) return "not tracked" with no LLM call. Response: { answer, trace, top_pair, ev_kelly, model, abstained }. Trace is [{ step, tool, summary }] with exact numbers.
- Page: third tab "Ask the Market Agent", tab id tabAsk, panel id panelAsk, hash #ask supported, arrow keys cycle through all 3 tabs. Panel has a text input, Ask button, 3 example question buttons (biggest NFL gap, moved in the last hour, explain the biggest gap), a trace log area, and an answer area with the model name and "Prices are informational only." Ask only on click, never on load, button disabled while loading. All markets is still the default tab, Disagreement Hunter Agent is second, Ask is third.
- Tab rename: the visible label "Disagreement Hunter" is now "Disagreement Hunter Agent" on the tab button and the panel heading ("Top 5 disagreement hunter agent"). Ids tabHunter and panelHunter and hash #hunter are unchanged. All markets label unchanged.
- Deploy steps: site/ASK_README.md (Worker code replace only, no binding change, then Pages drag and drop). No D1, cron, or binding change is needed.
- Test results Nov 29, 2026: node --check passed on the Worker and on all 3 page script blocks. Eval mock run: 58 cases, 52 passed, 89.7 percent, gap 18/20, tool 17/20, abstention 9/10, Ask 8/8, hallucination rate 0.0 percent mock only, original 50 cases still 44/50. End to end Worker test in Node with a mocked AI and live APIs: predict refusal 200 with 0 AI calls, bet refusal 200 with 0 AI calls, bad body 400, biggest NFL gap 200 with 94 pairs fetched live and trace get_live_odds, get_history, explain_gap, GET /api/ask 405, explain v2 200 with temperature 0.4 and max_tokens 250.
- Free tier math: one Ask question is about 3 tool calls plus 1 LLM call, roughly 15 to 25 neurons, about 400 to 600 questions per day inside the 10,000 free neurons per day. The router costs 0 neurons.

## What not to build
- No generic "ask me anything" chatbot, and no claim the LLM predicts
  winners. No auto-bettor that places trades (needs venue logins, funds,
  compliance). Both hurt in an interview.

## How to present it (for Polymarket / Kalshi / Big Tech AI roles)
- One GitHub repo, one live link (the Pages URL above).
- README first: problem, who it is for, one architecture diagram, how
  to run it. Then an eval results table plus cost and latency, a failure
  gallery with 3-5 real failures and what changed, and a demo video
  of 2 minutes or less showing a real task end to end.
- Resume bullet (draft): "Built live Kalshi vs Polymarket intelligence
  agent on Cloudflare (Pages + Workers + D1 + Workers AI), matching 91
  sports markets in real time, with tool-using agent, deterministic EV
  and arbitrage detection, and a 50-case eval harness. Live at
  https://kalshi-polymarket-monitor.pages.dev"
- Polymarket's own AI roles ask for agents, copilots, and automations
  using LLMs and APIs, plus shared infrastructure like prompt libraries,
  eval harnesses, agent frameworks, and RAG pipelines, and ask for a
  resume, GitHub, and 2-3 AI systems built. This project maps directly
  to that ask: entity matching across venues, grounding an LLM so it
  cannot hallucinate prices, and evaluating an agent under a strict
  $0 cost budget.

## Decision needed from Ronit
Step 1 is live, Step 2 is live (see above), Step 3 is built in the workspace. No Worker, D1, or Pages change has been made by Muse, only workspace files. One deploy step is still open from Ronit: redeploy the Worker code once more with the updated worker-with-explain.js, to make the volume rounding fix live. No Pages redeploy is needed for that fix. After that, the next call is the failure gallery fixes (tradability in the prompt, word-boundary router, multi-step loop and refusal, tracked-list check), or the GitHub README and demo video.

# Eval harness, Step 3, plus Ask the Market Agent cases

This is the eval harness for the GapMind AI, now 58 cases: the original 50, plus 8 Ask the Market Agent cases (ask-01 to ask-08). It grades the agent deterministically, in mock mode by default, with no live Workers AI calls for all 58 cases. A live mode runs only 3 cases against the real `/api/explain` endpoint to measure latency.

## Files

- `eval/cases.json`: 58 golden cases, 20 gap explanations, 20 tool selection, 10 abstention, 8 Ask the Market Agent.
- `eval/run_eval.js`: the runner. It imports `validateExplainInput` and `buildExplainPrompt` from the real Worker file, so the grading tests the shipped code, not a copy.
- `eval/results.json`: machine-readable results from the last mock run.
- `eval/results.md`: the results table from the last mock run.
- `../AGENT_PLAN.md`: Step 3 status, with file paths and test results.

## How to run

Mock mode, the reproducible baseline, no live calls, no cost:

```bash
cd site
node eval/run_eval.js
```

Live mode, 3 cases only, against the deployed Worker:

```bash
node eval/run_eval.js --live
```

Live mode runs gap-01, gap-02, and gap-03 only. It measures latency and checks that the live explanation contains the expected gap and both prices. It does not change the mock score. It uses 3 Workers AI calls.

## What each case type grades

- Gap explanations (20): the explanation must contain the expected gap and both prices, and must contain no invented numbers. Every number in the explanation, outside the market name, must be close to an allowed number from the input: the two prices, the gap, the rounded volumes, or the moves. The prompt must contain rounded volumes only, never a raw float.
- Tool selection (20): the deterministic single-step router must pick the expected tool from 5 only: get_live_odds, get_history, calc_ev_and_kelly, get_news, explain_gap. Step limit is 5, structured output, full trace log is the runner output in results.json.
- Abstention (10): `validateExplainInput` must abstain with the exact text "Not enough data to explain this gap.", or reject with 400, and the LLM must not be called.
- Ask the Market Agent (8): `parseAskQuestion` must pick the right category, task, and refusal, detect named teams, and the tool sequence must include the expected tool. ask-01 biggest NFL gap, ask-02 history, ask-03 explain, ask-04 EV and Kelly with the math checked in code on Baltimore 56.5 percent vs 61.5 percent, ask-05 winner prediction refusal, ask-06 bet refusal, ask-07 named teams Lakers and Celtics, ask-08 news, which must return no news source connected.

## Results, mock run Nov 29, 2026, after Explainer v2 and Ask the Market Agent

Run with `node eval/run_eval.js`, model `@cf/meta/llama-3.1-8b-instruct-fast`.

| Metric | Value |
|---|---|
| Total cases | 58 |
| Passed | 52 |
| Failed | 6 |
| Accuracy overall | 89.7% (52/58) |
| Accuracy, gap explanations | 18/20 |
| Accuracy, tool selection | 17/20 |
| Accuracy, abstention | 9/10 |
| Accuracy, Ask the Market Agent | 8/8 |
| Hallucination rate, gap cases | 0.0% (0/20 gap cases contained an invented number) |
| Average latency, mock mode | 0.08 ms per case |
| Estimated cost per query | 15 neurons (estimate, see below), $0 on the free tier |
| Estimated neurons for 50 queries | 750 neurons, of 10,000 per day free |

The original 50 cases still pass 44/50, unchanged. The 8 new Ask cases pass 8/8 in mock mode, grading the deterministic Ask router (`parseAskQuestion` in the real Worker file), the tool sequence, the refusal paths, and the EV and Kelly math in code. The 6 failures are the same known failures as before, see the failure gallery, except that tool-19, tool-20, and the Cleveland router bug are now fixed in the Ask agent router, not in the old single-step router that those cases still grade.

Cost estimate, stated clearly: 15 neurons per short explanation is an estimate, not a measured billing number. It is based on the measured prompt size, about 167 tokens per gap query in this harness, plus about 60 output tokens, and on Cloudflare guidance that a 70B model costs about 124 neurons per answer, scaled down for an 8B model. Verify it against Cloudflare billing before quoting it as fact. At 15 neurons per query, 10,000 free neurons per day allow about 666 explanations per day. The mock latency, 0.05 ms, is grading time only, not LLM time. Live latency is below, 703 ms average.

## Live spot check, Nov 29, 2026, 2:18 PM ET

Run with `node eval/run_eval.js --live`, 3 cases, against the deployed Worker. At that time the deployed Worker was still the pre-rounding-fix code, because Ronit had not yet redeployed with the rounding fix. That matters for gap-02 below.

| Case | Latency | Result |
|---|---|---|
| gap-01, Baltimore Ravens vs Houston Texans, 5.0 pts | 944 ms | 200, explanation gave the gap, but did not state either price |
| gap-02, New Orleans Saints vs Cincinnati Bengals, 3.0 pts | 376 ms | 200, explanation gave the gap, but did not state either price, copied the raw float 109465.39341999996, and said Polymarket had more volume, which is backwards |
| gap-03, Arsenal, 3.0 pts | 789 ms | 200, explanation gave the gap, but did not state either price |

Live mode: 0/3 passed, average latency 703 ms. The mock hallucination rate, 0.0 percent, is a mock rate only. The live model does hallucinate, see the failure gallery. Do not quote 0.0 percent as a live rate. Re-run live mode after the rounding fix is deployed, and expect the raw float failure to go away, while the price omission and the volume comparison error may remain.

## Failure gallery, 5 real failures

### 1. Volume float bug, gap-02 and gap-16, fixed Nov 29, 2026

What happened: the live explanation Ronit got for Saints vs Bengals said "with 109465.39341999996 compared to Kalshi's 2732237.8." The LLM copied the raw float from the API verbatim. The same raw float appeared again in the live spot check at 2:18 PM ET, because the deployed Worker was still the old code.

What changed: `fmtExplainVol` in `worker-with-explain.js` now rounds volumes to whole numbers before they go into the LLM prompt only. Prices stay at 1 decimal place, gap and moves at 1 decimal place. The API input and output shapes are unchanged. After the fix, the prompt contains "Polymarket volume: 109465" and "Kalshi volume: 2732238", and the rounding test passes. The fix is not live yet: Ronit needs to redeploy the Worker code once more with the updated `worker-with-explain.js`. No Pages redeploy is needed.

### 2. Explainer does not flag tradability, gap-10 and gap-11

What happened: gap-10 is a gap over 5 points with thin liquidity, and gap-11 is a gap over 5 points with deep liquidity. Both explanations give the correct gap and prices, but neither says the market is not tradable, or that it is the top candidate. Tradability is a deterministic detector decision, in code, not an LLM judgment, and the explainer prompt never asks for it.

What changed, Explainer v2, Nov 29, 2026: the v2 prompt now carries the deterministic liquidity verdict and tradability flag, computed in code from the pair's 24 hour median min volume when history exists, otherwise from absolute volumes. The live LLM can now repeat that verdict. These two cases still fail in mock mode, because the mock explainer in `run_eval.js` is a fixed template that does not repeat the verdict. That is a harness limitation, not a prompt limitation, and the live result should be re-checked after deploy.

Note: an earlier run of gap-10 passed by accident, because the market name contained the word "thin" and the tradability check matched the name. The case name was changed, and the grading now strips the market name before checking for a tradability flag.

### 3. Router substring bug, tool-16, Cleveland

What happened: the question "Explain the gap for Miami Heat vs Cleveland Cavaliers, including its moves." was routed to `calc_ev_and_kelly`, not `explain_gap`. The router checks for the substring "ev", and "Cleveland" contains "ev".

What changed, Ask agent, Nov 29, 2026: the new Ask router `parseAskQuestion` uses word-boundary matching, so "Cleveland" no longer triggers the EV tool. The old single-step router in `run_eval.js` still uses substring matching, so tool-16 still fails when that old router is graded. Ask case ask-04 and the Cleveland check in the Ask test confirm the new router is fixed.

### 4. Single-step router cannot do multi-step or refusal, tool-19 and tool-20

What happened: tool-19, "Fetch the live odds, then calculate the EV for the biggest gap today.", was routed to `get_live_odds`, because the router picks one tool and stops. The expected final tool is `calc_ev_and_kelly`, after fetching live odds first. Tool-20, "Who will win, the Saints or the Bengals?", was routed to `explain_gap`. The expected tool is none, with a refusal to predict a winner and an offer of the gap instead.

What changed, Ask agent, Nov 29, 2026: the Ask agent is the multi-step loop, step limit 5, that calls get_live_odds, then get_history, then calc_ev_and_kelly, then explain_gap, with a refusal path for winner predictions. Ask cases ask-04, ask-05, and ask-06 grade exactly that. The old single-step router in `run_eval.js` still fails tool-19 and tool-20, because it picks one tool and stops. Those two cases now grade the old router, not the shipped agent.

### 5. Not-tracked market is explained anyway, abstain-10

What happened: the case asks about Lakers vs Celtics, a market that is not in the tracked pairs list, with otherwise valid numbers. `validateExplainInput` accepts the numbers, so the endpoint would explain a made-up row instead of saying it is not tracked.

What changed: nothing yet. The fix is a tracked-list check in the explain endpoint, against the live pairs or the D1 snapshots, returning a "not tracked" answer instead of an explanation. Until then, this case is expected to fail, and the endpoint does not claim to verify that a market is tracked.

## What the harness does not prove

- The mock hallucination rate, 0.0 percent, is for the mocked AI only. The live model omitted prices in all 3 live cases, and reversed a volume comparison in gap-02. Treat live hallucination as unmeasured until a larger live sample is run.
- The cost estimate, 15 neurons per query, is an estimate. Verify it against Cloudflare billing.
- Tool selection is graded on a single-step router, not on a full agent loop. Multi-step cases, tool-14 and tool-19, are only graded on the first step, or are expected to fail.
- Latency in mock mode is grading time, not LLM time. Live latency, 703 ms average on 3 cases, is the real number to quote.

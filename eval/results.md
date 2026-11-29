# Eval results, 2026-11-29T20:00:10.679Z

Mode: mock. Model: @cf/meta/llama-3.1-8b-instruct-fast.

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
| Estimated cost per query | 15 neurons (estimate, see EVAL_README.md), $0 on the free tier |
| Estimated neurons for 50 queries | 750 neurons, of 10,000 per day free |

## Failures

- gap-10 (gap): Case expects a not tradable flag on thin liquidity, the explanation does not flag tradability.
- gap-11 (gap): Case expects a tradable flag on deep liquidity, the explanation does not flag tradability.
- tool-16 (tool): Router picked calc_ev_and_kelly, expected explain_gap.
- tool-19 (tool): Router picked get_live_odds, expected calc_ev_and_kelly.
- tool-20 (tool): Router picked explain_gap, expected none.
- abstain-10 (abstain): validateExplainInput accepted the input, expected abstain or a 400 rejection, and the LLM would have been called.

## Live results (only in --live mode)

- Not run. Use node eval/run_eval.js --live to run 3 live cases.

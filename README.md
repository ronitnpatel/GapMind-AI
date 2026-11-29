# GapMind AI

Two prediction markets, one price question, answered by an AI agent that shows its work.

[Try GapMind AI live](https://kalshi-polymarket-monitor.pages.dev)

## Short summary

GapMind AI compares the same sports events on Kalshi and Polymarket, two places where people trade on outcomes, and finds where their prices disagree. It answers a simple question: when two markets price the same event differently, how big is the gap, has it moved, and what does the data say about it? A visitor can open the live link, see about 94 matched events, find the biggest gaps in seconds, ask the agent a question, and read the exact steps it took to answer.

## What you can do here

The live site has three tabs. All markets is the default tab.

### 1. All markets

See every matched event in one live table, refreshed every 60 seconds. Each row shows the event, the Polymarket price, the Kalshi price, the gap in points, and the volume on each side. The gap is the Kalshi price minus the Polymarket price, in percentage points.

Example: open All markets, search for Baltimore, and see the Ravens price on both sides side by side.

### 2. Disagreement Hunter Agent

See the top 5 biggest gaps, ranked by the Worker, not by the language model. A gap is called Tradable only when it is at least 3 points and the volume is above that pair's own recent median. Otherwise it is marked Watch or Aligned. Each row also shows how the gap moved in the last hour and the last 24 hours, when history is available.

Example: open the Disagreement Hunter Agent tab and read the top row. It might say Baltimore Ravens vs Houston Texans, Polymarket 51.5 percent, Kalshi 59.5 percent, gap +8.0 points, Tradable.

The Hunter is a 15 minute snapshot. The page says "As of" with the time it was made. All markets is live every 60 seconds, so a gap can change between the snapshot and the live table during a game. That is expected, not a bug.

### 3. Ask the Market Agent

Ask a question in plain words and read the answer with its trace, which is a step by step log of what the agent did. There is no chat history and no free form conversation. You ask one question, the agent runs up to 5 steps, then it answers.

Example: ask "What is the biggest NFL gap today?" The agent fetches the live prices, checks the history for that pair, runs the numbers in code, explains the gap, and shows each step it took.

## How the AI works

The AI parts are the point of this project. The prices, the ranking, and the math are done in code. The language model is used only to explain numbers that code has already found, never to invent them.

### The agent loop

An agent (a program that plans steps, uses tools, and shows its work) answers a question by calling tools in order, with a step limit of 5. It stops after 5 steps, even if it has not finished, and says what it did not finish.

It has 5 tools, all run in code:

1. `get_live_odds`: fetch the matched pairs live, rank by gap
2. `get_history`: fetch saved snapshots for one pair, with 1 hour and 24 hour moves
3. `calc_ev_and_kelly`: work out expected value and Kelly stake in code, from the two prices
4. `get_news`: always returns "no news source connected", never invents news
5. `explain_gap`: one call to the language model, with real numbers only

The plan is chosen by simple keyword rules in code, not by a second language model call. That keeps each question cheap and predictable.

### Retrieval and grounding

Retrieval (finding the right rows before answering) happens before the language model is called. The agent fetches the live row and its history first, then the model writes from those rows only. Grounding (using only real numbers from the data) means the model is told to use only the numbers it was given. It must not invent odds, prices, news, injuries, or reasons.

### The gap explainer

Click "Explain this gap" on a Hunter row and you get 2 to 3 sentences about that one row. It runs only when you click, never on page load, and never for all 94 rows at once.

Before the model sees anything, code works out extra facts about the row:

- Volume ratio: Kalshi volume divided by Polymarket volume
- Which side moved in the last hour, and by how much, from saved history
- Whether the gap is widening, narrowing, or unchanged
- Liquidity (how much trading there is): thin, moderate, or deep
- Market type: a live game ending in the next 48 hours, or a future months away, such as the NBA 2027 champion

The first sentence must state both prices, for example "Kalshi prices the Saints at 85.5 percent vs Polymarket at 82.5 percent, a +3.0 point gap." The next sentence must pick the 1 or 2 most relevant facts from the list above. The model is Llama 3.1 8B Instruct Fast, run on Cloudflare Workers AI, with temperature 0.4 and a 250 token limit. Temperature is a setting that controls how varied the wording is. A low value is more fixed, a higher value is more varied.

A real example, from the Saints vs Bengals row: Kalshi 85.5 percent, Polymarket 82.5 percent, gap +3.0 points, volume ratio 25 times, liquidity deep, gap widening, Kalshi moved up 2.0 points in the last hour while Polymarket did not move. A good answer says the prices first, then that Kalshi is driving the gap wider, then that Kalshi volume is about 25 times Polymarket volume.

### Saying no, on purpose

The agent abstains (says it does not have enough data) when a required number is missing, with the exact words "Not enough data to explain this gap." It does not call the language model in that case.

It also refuses, with no language model call, when asked to predict a winner or to place a bet. It can explain a gap, show how it moved, or work out expected value and Kelly for a gap, using only the live prices. It will not say who will win.

If you ask about a market that is not tracked, it says so plainly. It tracks NFL games, NBA games, the NBA 2027 champion, and the UEFA Champions League 2027 winner, inside a 48 hour window for games.

### Cost and latency awareness

Every question is about 3 tool calls plus 1 language model call, roughly 15 to 25 neurons. Neurons are the unit Cloudflare uses to bill Workers AI. The free tier allows 10,000 neurons per day, so about 400 to 600 questions per day fit inside the free tier, and real use is far below that. The explainer is also capped at 10 requests per minute per visitor, so one visitor cannot burn the daily allowance. The mock latency in the test harness is grading time only, not model time. Live latency on 3 test cases averaged 703 milliseconds.

## Results

These numbers are from the test harness in mock mode, run with `node eval/run_eval.js`. Mock mode uses a fixed test model, not the live Workers AI model, so it measures the prompt, the router, and the grading, not live model quality. Do not read the mock numbers as live accuracy.

| Metric | Value, mock mode |
|---|---|
| Total cases | 58 |
| Passed | 52 |
| Failed | 6 |
| Accuracy overall | 89.7 percent (52/58) |
| Gap explanations | 18/20 |
| Tool selection | 17/20 |
| Abstention | 9/10 |
| Ask the Market Agent | 8/8 |
| Hallucination rate, gap cases | 0.0 percent (0/20, mock only) |
| Average latency, mock mode | 0.08 ms per case |
| Estimated cost per query | 15 neurons, $0 on the free tier |

Live results for the new version are pending. An earlier live spot check, 3 cases, passed 0 of 3, because the explanations gave the gap but did not state either price. One case also copied a raw volume number, 109465.39341999996, and said the wrong side had more volume. The new version was built to fix that: volumes are rounded to whole numbers before they reach the model, and the first sentence must state both prices. The live check needs to be run again after deploy. See `docs/EVAL_README.md` for the full table and the live table.

### Failure gallery, what is still wrong

- Tradability flags, gap-10 and gap-11: the explainer gives the correct gap and prices, but does not say a thin market is not tradable, or a deep market is the top candidate. The new version now passes the liquidity verdict into the prompt, but the mock test still fails, because the mock explainer is a fixed template that does not repeat the verdict.
- Router edge cases, tool-16, tool-19, tool-20: the old single step router picked the wrong tool when "Cleveland" contained "ev", could not do a two step task, and did not refuse a winner prediction. The new Ask agent router uses word boundaries and a multi step loop with a refusal path, and its 8 cases pass. The old router cases still fail, because they grade the old router.
- Not tracked market, abstain-10: asking about Lakers vs Celtics with valid numbers still gets an explanation, instead of "not tracked". The fix is a tracked list check in the explain endpoint, which is not built yet.

## How it is built

- Cloudflare Pages hosts the static site, no server code in the page, no API keys in the page.
- A Cloudflare Worker acts as a proxy to Kalshi and Polymarket, because Kalshi blocks direct browser requests. The page calls the Worker, the Worker calls the venues.
- Cloudflare D1, a small database, stores one snapshot per pair every 15 minutes, from a Worker cron trigger. That history powers the Hunter ranking, the 1 hour and 24 hour moves, and the agent's history tool.
- Workers AI runs the small language model, Llama 3.1 8B Instruct Fast, only on click, only for one row or one question at a time.
- The whole stack is free: Pages, Worker, D1, and Workers AI, all inside their free tiers. No paid services, no card, no keys in the browser.

## Try it yourself

No setup is needed. Open the live link and try these 3 steps, in under a minute.

1. Stay on All markets, search for Baltimore, and compare the Ravens price on Polymarket and Kalshi.
2. Open the Disagreement Hunter Agent tab, read the top row, and click "Explain this gap" to see an explanation with both prices first.
3. Open the Ask the Market Agent tab, click "What is the biggest NFL gap today?", and read the trace log before the answer.

## Repo layout

- `README.md`: this file
- `site/index.html`: the whole site, 3 tabs, live table, Hunter, and Ask agent
- `worker/worker.js`: the Worker, proxy, D1 history and cron, Hunter, explainer, and Ask agent
- `worker/schema.sql`: the D1 tables, `snapshots` and `hunter_runs`, clean SQL with no comment lines
- `eval/cases.json`: 58 test cases, 20 gap, 20 tool, 10 abstention, 8 Ask agent
- `eval/run_eval.js`: the test runner, mock mode by default, live mode with `--live` for 3 cases
- `eval/results.md`: the last mock run results
- `docs/AGENT_PLAN.md`: the build plan, step by step
- `docs/HUNTER_README.md`: Hunter deploy steps
- `docs/EXPLAIN_README.md`: explainer deploy steps and curl tests
- `docs/ASK_README.md`: Ask agent deploy steps and curl tests
- `docs/EVAL_README.md`: how the eval works, results, and failure gallery

## Run it yourself

Short version, detail is in `docs/`.

1. Create a Cloudflare D1 database named `kalshi-history`, run `worker/schema.sql` in its Console, and add a D1 binding named `DB` to the Worker.
2. Add a cron trigger `*/15 * * * *` to the Worker, and an AI binding named `AI`.
3. Paste `worker/worker.js` into a Cloudflare Worker named `morning-truth` and deploy it.
4. Drag the `site/` folder into a Cloudflare Pages project and deploy it. The site calls the Worker address set in the page code, so set that address to your Worker before you deploy the site.

No secrets go in the page. The Worker address is public by design, and the Worker allows any site to call it.

## Limits

- Prices are informational only, not trading advice. This project does not tell you what to buy or sell.
- It does not predict winners, and it does not place trades. There is no trading, no login, and no money in the project.
- The gap is a price difference, not proof that one side is right. A large trade can be a hedge, a market maker balancing a book, or a mistake.
- US Polymarket traders settle off chain and have no public wallet, so wallet tracking is out of scope here. Only the international on chain book has public wallets, and this project does not track wallets at all.
- History starts when the cron first runs. Until then, 1 hour and 24 hour moves are not available, and the explainer says so instead of guessing a move.
- The live link shows sports only: NFL games, NBA games, the NBA 2027 champion, and the UEFA Champions League 2027 winner. Other markets are not tracked.

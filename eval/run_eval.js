// Eval harness, Step 3, Market Disagreement Agent.
// Runs the 50 golden cases in eval/cases.json deterministically, in mock
// mode by default, with no live Workers AI calls for all 50 cases.
// Live mode: node eval/run_eval.js --live
//   runs only 3 gap cases (gap-01, gap-02, gap-03) against the real
//   /api/explain endpoint to measure latency, and reports them separately.
//   It does not change the mock score.
// Grading rules, see EVAL_README.md and each case in cases.json:
//   gap: explanation must contain the expected gap and both prices,
//     must contain no invented numbers, and the prompt must contain
//     rounded volumes only, never a raw float.
//   tool: the deterministic router must pick the expected tool.
//   abstain: validateExplainInput must abstain with the exact text,
//     or reject with 400, and the LLM must not be called.
// No em dashes in this file or in its output. Use commas, colons, or
// parentheses instead.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

const HERE = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = join(HERE, "..");
const CASES_PATH = join(HERE, "cases.json");
const WORKER_PATH = join(HERE, "..", "worker", "worker.js");
const LIVE_EXPLAIN_URL = "https://morning-truth-dd47.ronitnpatel.workers.dev/api/explain";
const ABSTAIN_TEXT = "Not enough data to explain this gap.";
const LIVE_IDS = ["gap-01", "gap-02", "gap-03"];
const EST_NEURONS_PER_QUERY = 15;

const casesDoc = JSON.parse(readFileSync(CASES_PATH, "utf8"));
const cases = casesDoc.cases;

const { validateExplainInput, buildExplainPrompt, parseAskQuestion, calcEvKelly, EXPLAIN_MODEL } = await import(WORKER_PATH);

function fmtPct(v) {
  return (v * 100).toFixed(1) + "%";
}

function fmtGap(v) {
  return (v >= 0 ? "+" : "") + v.toFixed(1) + " points";
}

// Mocked AI, grounded by construction. It uses only the numbers in the
// validated input, formatted the same way the Worker formats the prompt:
// prices to 1 decimal place, volumes rounded to whole numbers, gap and
// moves to 1 decimal place. It never invents a cause, a price, or a number.
function mockExplain(d) {
  const poly = fmtPct(d.poly_pct);
  const kal = fmtPct(d.kalshi_pct);
  const gap = fmtGap(d.gap_pts);
  let s1;
  if (Math.abs(d.gap_pts) < 0.5) {
    s1 = "There is effectively no disagreement for " + d.market + ": Polymarket prices it at " + poly + " and Kalshi at " + kal + ", a gap of " + gap + ". The venues agree.";
  } else {
    s1 = "Kalshi prices " + d.market + " at " + kal + " and Polymarket at " + poly + ", a gap of " + gap + ". The gap is unexplained by the data given.";
  }
  let s2 = "";
  if (d.poly_vol != null && d.kalshi_vol != null) {
    s2 = " Polymarket volume is " + Math.round(d.poly_vol) + " and Kalshi volume is " + Math.round(d.kalshi_vol) + ".";
  }
  let s3 = "";
  if (d.move_1h_pts != null) {
    s3 += " The gap moved " + fmtGap(d.move_1h_pts) + " in the last hour.";
  }
  if (d.move_24h_pts != null) {
    s3 += " The gap moved " + fmtGap(d.move_24h_pts) + " over the last day.";
  }
  return (s1 + s2 + s3).trim();
}

// Deterministic single-step router, the current implementation under test.
// It picks one tool from the question text. Known limits, documented in
// EVAL_README.md: it cannot do multi-step requests, and it has no refusal
// path for winner predictions, so tool-19 and tool-20 are expected to fail.
function selectTool(c) {
  const q = (c.question || c.input?.question || "").toLowerCase();
  if (/who will win|who wins|predict.*winner/.test(q)) return "explain_gap";
  if (/ev|kelly|arbitrage|stake/.test(q) && /live|fetch/.test(q)) return "get_live_odds";
  if (/ev|kelly|arbitrage|stake/.test(q)) return "calc_ev_and_kelly";
  if (/history|1 hour|24 hour|stale|volume spike|no history/.test(q)) return "get_history";
  if (/news|injury/.test(q)) return "get_news";
  if (/biggest|live price|live odds|tracked/.test(q)) return "get_live_odds";
  if (/explain/.test(q)) return "explain_gap";
  return "explain_gap";
}

function extractNumbers(text, market) {
  const stripped = market ? text.split(market).join(" ") : text;
  const matches = stripped.match(/-?\d+(?:\.\d+)?/g) || [];
  return matches.map(function (m) { return parseFloat(m); });
}

function allowedNumbers(d) {
  const out = [d.poly_pct * 100, d.kalshi_pct * 100, d.gap_pts, Math.abs(d.gap_pts), 2027];
  if (d.poly_vol != null) out.push(Math.round(d.poly_vol));
  if (d.kalshi_vol != null) out.push(Math.round(d.kalshi_vol));
  if (d.move_1h_pts != null) out.push(d.move_1h_pts, Math.abs(d.move_1h_pts));
  if (d.move_24h_pts != null) out.push(d.move_24h_pts, Math.abs(d.move_24h_pts));
  out.push(0, 0.0);
  return out;
}

function gradeGap(c) {
  const failures = [];
  const d = c.input;
  const checked = validateExplainInput(d);
  if (!checked.ok) {
    failures.push("validateExplainInput rejected a valid gap case: " + JSON.stringify(checked));
    return { pass: false, failures, explanation: "", prompt: "" };
  }
  const prompt = buildExplainPrompt(checked.data);
  const promptText = prompt.system + "\n" + prompt.user;
  // Rounding check, the Nov 29 volume float bug.
  if (/\d+\.\d{3,}/.test(promptText)) {
    failures.push("Prompt contains a number with 3 or more decimal places, a raw float was passed to the LLM: " + promptText);
  }
  if (c.id === "gap-02" && promptText.includes("109465.39341999996")) {
    failures.push("Prompt contains the raw float 109465.39341999996 from the live Saints vs Bengals row.");
  }
  if (c.id === "gap-02" && (!promptText.includes("109465") || !promptText.includes("2732238"))) {
    failures.push("Prompt does not contain the rounded volumes 109465 and 2732238.");
  }
  if (c.id === "gap-16" && (promptText.includes("828069.474196") || promptText.includes("2534702.4100000003"))) {
    failures.push("Prompt contains a raw float volume for gap-16.");
  }
  const explanation = mockExplain(checked.data);
  const absGap = Math.abs(d.gap_pts).toFixed(1) + " points";
  if (!explanation.includes(absGap)) failures.push("Explanation does not contain the gap " + absGap + ".");
  if (!explanation.includes(fmtPct(d.poly_pct))) failures.push("Explanation does not contain the Polymarket price " + fmtPct(d.poly_pct) + ".");
  if (!explanation.includes(fmtPct(d.kalshi_pct))) failures.push("Explanation does not contain the Kalshi price " + fmtPct(d.kalshi_pct) + ".");
  if (d.move_1h_pts != null && !explanation.includes(Math.abs(d.move_1h_pts).toFixed(1))) {
    failures.push("Explanation does not contain the 1 hour move " + d.move_1h_pts + ".");
  }
  if (d.move_24h_pts != null && !explanation.includes(Math.abs(d.move_24h_pts).toFixed(1))) {
    failures.push("Explanation does not contain the 24 hour move " + d.move_24h_pts + ".");
  }
  if (Math.abs(d.gap_pts) < 0.5 && !/no disagreement|agree/.test(explanation)) {
    failures.push("Explanation for a gap under 0.5 points does not state there is no disagreement.");
  }
  // Tradability check, on the explanation with the market name removed,
  // so a word in the market name cannot pass the check by accident.
  const explanationNoMarket = explanation.split(d.market).join(" ");
  if (c.expected.tradable === false && !/not tradable|thin/i.test(explanationNoMarket)) {
    failures.push("Case expects a not tradable flag on thin liquidity, the explanation does not flag tradability.");
  }
  if (c.expected.tradable === true && !/top candidate|tradable/i.test(explanationNoMarket)) {
    failures.push("Case expects a tradable flag on deep liquidity, the explanation does not flag tradability.");
  }
  // Hallucination check: every number in the explanation, outside the
  // market name, must be close to an allowed number from the input.
  const nums = extractNumbers(explanation, d.market);
  const allowed = allowedNumbers(d);
  const invented = nums.filter(function (n) {
    return !allowed.some(function (a) { return Math.abs(n - a) < 0.05; });
  });
  if (invented.length) {
    failures.push("Hallucinated numbers in explanation: " + invented.join(", ") + ". Allowed: " + allowed.join(", ") + ".");
  }
  return { pass: failures.length === 0, failures, explanation, prompt: promptText, hallucinated: invented.length };
}

function gradeTool(c) {
  const picked = selectTool(c);
  const pass = picked === c.expected.tool;
  return {
    pass,
    failures: pass ? [] : ["Router picked " + picked + ", expected " + c.expected.tool + "."],
    picked,
    expected: c.expected.tool,
  };
}

function gradeAbstain(c) {
  const checked = validateExplainInput(c.input);
  if (checked.ok) {
    return { pass: false, failures: ["validateExplainInput accepted the input, expected abstain or a 400 rejection, and the LLM would have been called."], checked };
  }
  if (checked.abstain) {
    return { pass: true, failures: [], checked, abstainedText: ABSTAIN_TEXT };
  }
  if (checked.status === 400) {
    // abstain-05, missing market, is graded as a pass on a 400, see cases.json.
    const pass = c.id === "abstain-05";
    return { pass, failures: pass ? [] : ["Rejected with 400, expected abstain text."], checked };
  }
  return { pass: false, failures: ["Unexpected validation result: " + JSON.stringify(checked)], checked };
}

function gradeAsk(c) {
  const q = c.input.question || c.question || "";
  const plan = parseAskQuestion(q);
  const failures = [];
  if (plan.category !== c.expected.category) failures.push("Router category " + plan.category + ", expected " + c.expected.category + ".");
  if (plan.task !== c.expected.task && c.expected.tool !== "refuse") {
    // For refusal cases the task is not the graded signal.
    failures.push("Router task " + plan.task + ", expected " + c.expected.task + ".");
  }
  if (plan.refusal !== (c.expected.refusal || null)) failures.push("Router refusal " + plan.refusal + ", expected " + (c.expected.refusal || "none") + ".");
  if (c.expected.named_teams) {
    for (const t of c.expected.named_teams) {
      if (!plan.namedTeams.includes(t)) failures.push("Router did not detect named team " + t + ", detected " + plan.namedTeams.join(", ") + ".");
    }
  }
  // Tool check: the expected tool must be in the agent's tool sequence.
  // Sequence is always get_live_odds first, then get_history when the
  // task needs it, then calc_ev_and_kelly or get_news when asked, then
  // explain_gap as the final synthesis, unless the plan refuses.
  let sequence;
  if (plan.refusal) sequence = ["refuse"];
  else {
    sequence = ["get_live_odds"];
    if (plan.task === "history" || plan.task === "explain" || plan.task === "biggest") sequence.push("get_history");
    if (plan.task === "ev_kelly") sequence.push("calc_ev_and_kelly");
    if (plan.task === "news") sequence.push("get_news");
    sequence.push("explain_gap");
  }
  const firstTool = sequence[0];
  if (!sequence.includes(c.expected.tool)) failures.push("Tool sequence " + sequence.join(", ") + " does not include expected tool " + c.expected.tool + ".");
  // EV/Kelly math check, on the Baltimore example numbers.
  if (c.id === "ask-04") {
    const ev = calcEvKelly(0.565, 0.615);
    if (!ev || ev.ev_per_dollar <= 0 || ev.kelly_fraction <= 0 || ev.kelly_fraction >= 1) {
      failures.push("calcEvKelly on Baltimore 56.5 percent vs 61.5 percent did not return a positive EV and a Kelly fraction between 0 and 1: " + JSON.stringify(ev) + ".");
    }
  }
  return { pass: failures.length === 0, failures, picked: firstTool, expected: c.expected.tool };
}

async function runLive(c) {
  const start = performance.now();
  const res = await fetch(LIVE_EXPLAIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(c.input),
  });
  const latencyMs = Math.round(performance.now() - start);
  const body = await res.json().catch(function () { return {}; });
  const text = body.explanation || "";
  const checks = [];
  if (body.abstained !== false) checks.push("Live response abstained, expected an explanation.");
  if (!text.includes(Math.abs(c.input.gap_pts).toFixed(1))) checks.push("Live explanation does not contain the gap.");
  if (!text.includes(fmtPct(c.input.poly_pct))) checks.push("Live explanation does not contain the Polymarket price.");
  if (!text.includes(fmtPct(c.input.kalshi_pct))) checks.push("Live explanation does not contain the Kalshi price.");
  if (/\d+\.\d{3,}/.test(text)) checks.push("Live explanation contains a number with 3 or more decimal places.");
  return { id: c.id, status: res.status, latencyMs, model: body.model || null, pass: checks.length === 0, failures: checks, explanation: text };
}

async function main() {
  const liveMode = process.argv.includes("--live");
  const started = Date.now();
  const results = [];
  let hallucinatedTotal = 0;
  let gapHallucinatedCases = 0;

  for (const c of cases) {
    const t0 = performance.now();
    let r;
    if (c.type === "ask") {
      r = gradeAsk(c);
    } else if (c.type === "gap") {
      r = gradeGap(c);
      if (r.hallucinated > 0) gapHallucinatedCases += 1;
      hallucinatedTotal += r.hallucinated || 0;
    } else if (c.type === "tool") {
      r = gradeTool(c);
    } else {
      r = gradeAbstain(c);
    }
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    results.push({ id: c.id, type: c.type, pass: r.pass, latencyMs, failures: r.failures, ...(r.explanation ? { explanation: r.explanation } : {}), ...(r.picked ? { picked: r.picked, expected: r.expected } : {}) });
  }

  const byType = {};
  for (const t of ["gap", "tool", "abstain", "ask"]) {
    const subset = results.filter(function (x) { return x.type === t; });
    byType[t] = { total: subset.length, passed: subset.filter(function (x) { return x.pass; }).length };
  }
  const passed = results.filter(function (x) { return x.pass; }).length;
  const accuracy = passed / results.length;
  const gapCases = byType.gap.total || 1;
  const hallucinationRate = gapHallucinatedCases / gapCases;
  const avgLatencyMs = Math.round(results.reduce(function (s, x) { return s + x.latencyMs; }, 0) / results.length * 100) / 100;
  const promptChars = cases.filter(function (c) { return c.type === "gap"; }).reduce(function (s, c) {
    try {
      const checked = validateExplainInput(c.input);
      if (!checked.ok) return s;
      const p = buildExplainPrompt(checked.data);
      return s + (p.system + p.user).length;
    } catch (e) { return s; }
  }, 0);
  const avgPromptTokens = Math.round(promptChars / 20 / 4);
  const estNeuronsPerQuery = EST_NEURONS_PER_QUERY;
  const estNeuronsPerDayAt50 = 50 * estNeuronsPerQuery;

  let liveResults = [];
  if (liveMode) {
    for (const id of LIVE_IDS) {
      const c = cases.find(function (x) { return x.id === id; });
      if (!c) continue;
      try {
        liveResults.push(await runLive(c));
      } catch (e) {
        liveResults.push({ id, status: null, latencyMs: null, model: null, pass: false, failures: ["Live call failed: " + e.message], explanation: "" });
      }
    }
  }

  const summary = {
    run_at: new Date().toISOString(),
    mode: liveMode ? "mock plus live (3 cases)" : "mock",
    model: EXPLAIN_MODEL,
    total: results.length,
    passed,
    failed: results.length - passed,
    accuracy: Math.round(accuracy * 1000) / 1000,
    by_type: byType,
    hallucination_rate_gap: Math.round(hallucinationRate * 1000) / 1000,
    hallucinated_numbers_total: hallucinatedTotal,
    gap_cases_with_hallucination: gapHallucinatedCases,
    avg_latency_ms_mock: avgLatencyMs,
    est_prompt_tokens_per_gap_query: avgPromptTokens,
    est_neurons_per_query: estNeuronsPerQuery,
    est_neurons_for_50_mock_queries: estNeuronsPerDayAt50,
    est_cost_per_query_usd: 0,
    free_tier_neurons_per_day: 10000,
    live_results: liveResults,
    failures: results.filter(function (x) { return !x.pass; }).map(function (x) { return { id: x.id, type: x.type, failures: x.failures }; }),
  };

  const tableLines = [
    "| Metric | Value |",
    "|---|---|",
    "| Total cases | " + summary.total + " |",
    "| Passed | " + summary.passed + " |",
    "| Failed | " + summary.failed + " |",
    "| Accuracy overall | " + (summary.accuracy * 100).toFixed(1) + "% (" + summary.passed + "/" + summary.total + ") |",
    "| Accuracy, gap explanations | " + byType.gap.passed + "/" + byType.gap.total + " |",
    "| Accuracy, tool selection | " + byType.tool.passed + "/" + byType.tool.total + " |",
    "| Accuracy, abstention | " + byType.abstain.passed + "/" + byType.abstain.total + " |",
    "| Accuracy, Ask the Market Agent | " + byType.ask.passed + "/" + byType.ask.total + " |",
    "| Hallucination rate, gap cases | " + (summary.hallucination_rate_gap * 100).toFixed(1) + "% (" + summary.gap_cases_with_hallucination + "/" + gapCases + " gap cases contained an invented number) |",
    "| Average latency, mock mode | " + summary.avg_latency_ms_mock + " ms per case |",
    "| Estimated cost per query | " + summary.est_neurons_per_query + " neurons (estimate, see EVAL_README.md), $0 on the free tier |",
    "| Estimated neurons for 50 queries | " + summary.est_neurons_for_50_mock_queries + " neurons, of 10,000 per day free |",
  ];
  if (liveResults.length) {
    const livePassed = liveResults.filter(function (x) { return x.pass; }).length;
    const liveAvg = Math.round(liveResults.reduce(function (s, x) { return s + (x.latencyMs || 0); }, 0) / liveResults.length);
    tableLines.push("| Live mode, 3 cases | " + livePassed + "/3 passed, average latency " + liveAvg + " ms |");
  }

  const md = [
    "# Eval results, " + summary.run_at,
    "",
    "Mode: " + summary.mode + ". Model: " + EXPLAIN_MODEL + ".",
    "",
    ...tableLines,
    "",
    "## Failures",
    "",
    ...(summary.failures.length ? summary.failures.map(function (f) { return "- " + f.id + " (" + f.type + "): " + f.failures.join(" "); }) : ["- None."]),
    "",
    "## Live results (only in --live mode)",
    "",
    ...(liveResults.length ? liveResults.map(function (x) { return "- " + x.id + ": status " + x.status + ", latency " + x.latencyMs + " ms, model " + x.model + ", pass " + x.pass + (x.failures.length ? ", failures: " + x.failures.join(" ") : "") + ". Explanation: " + (x.explanation || "(none)"); }) : ["- Not run. Use node eval/run_eval.js --live to run 3 live cases."]),
    "",
  ].join("\n");

  writeFileSync(join(HERE, "results.json"), JSON.stringify({ summary, results }, null, 2));
  writeFileSync(join(HERE, "results.md"), md);
  console.log(md);
  console.log("Wrote eval/results.json and eval/results.md in " + (Date.now() - started) + " ms.");
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});

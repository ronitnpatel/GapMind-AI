// Market Disagreement Agent, Step 2: Gap Explainer (on click only).
// Step 1 (D1 history store plus Disagreement Hunter) is kept exactly as it was.
// New in Step 2: POST /api/explain calls Workers AI (env.AI, Llama 3.1 8B)
// with only the supplied row numbers, on click only, never on page load.
// No API keys, no paid services, no auto-betting, no winner predictions.
// Prices are informational only.
//
// What this Worker does, in one file:
//   1. Keeps the existing proxy routes exactly working:
//      /trade-api/v2/... -> Kalshi (https://api.elections.kalshi.com)
//      /gamma/...         -> Polymarket Gamma API (https://gamma-api.polymarket.com)
//      CORS *, 60s edge cache, 404 at root.
//   2. Every 15 minutes (Cron Trigger */15 * * * *, set in the dashboard),
//      fetches the same 4 categories the page fetches (NFL games, NBA games,
//      NBA champion, Champions League), ports the matching logic from
//      ~/workspace/kalshi-monitor-site/index.html faithfully, writes one
//      snapshot row per matched pair to D1, computes a Top 5 hunter ranking,
//      stores it, and prunes snapshots older than 30 days.
//   3. Serves three new read endpoints:
//      GET /api/top-gaps   latest hunter run from D1, or live on demand
//      GET /api/history?pair_key=...&hours=24   snapshots for one pair
//      GET /api/health     { ok, db, pairs_last_run, last_run_ts }
//
// D1 binding: variable name DB, pointing at the D1 database kalshi-history.
// If DB is not bound yet, the proxy routes still work, /api/top-gaps falls
// back to a live on-demand computation, /api/history returns 503 with a
// clear JSON error, and the cron run skips the DB work without crashing.
//
// D1 schema (also in schema.sql, run it in the D1 Console):
//   snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT,
//     pair_key TEXT, category TEXT, market TEXT,
//     poly_pct REAL, kalshi_pct REAL, gap_pts REAL,
//     poly_vol REAL, kalshi_vol REAL)
//   hunter_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, run_json TEXT)
//   Indexes on (pair_key, ts) and (ts).
//
// Hunter ranking (deterministic, in code):
//   Rank by absolute gap desc, then total volume desc. For each Top 5 entry:
//   gap_pts is in points (gap fraction x 100, so 2.5 means 2.5 points).
//   Tradable is true only when the gap fraction is at least 0.03
//   (3 points) AND the current min(poly_vol, kalshi_vol) is above that
//   pair's recent median min-volume over the last 24 hours of snapshots.
//   If no 24h history exists yet, tradable needs min volume above 0.
//   Note on units: Polymarket volume is in USD and Kalshi volume is in
//   contracts, so min() across venues is a rough liquidity proxy, not a
//   dollar-for-dollar comparison. It is only ever compared to the same
//   pair's own history, so the scale is pair-specific.
//   move_1h_pts and move_24h_pts are the change in gap_pts versus the
//   snapshot at or before 1 hour ago and 24 hours ago, or null if no
//   such snapshot exists.
//   Top-level state is "no_tradable_gap" when the top absolute gap is
//   under 0.03 (3 points), with a plain message, never an empty list.
//   Otherwise state is "tradable_found".
//
// Free tier math (Cloudflare Workers Free):
//   Workers 100,000 requests per day. The cron adds 96 runs per day.
//   D1 5M rows read per day, 100,000 rows written per day, 5 GB storage,
//   500 MB per database. 91 pairs x 96 runs per day is about 8,736 rows
//   written per day, well under the write limit.

const KALSHI_ORIGIN = "https://api.elections.kalshi.com";
const GAMMA_ORIGIN = "https://gamma-api.polymarket.com";
const KALSHI_PREFIX = "/trade-api/v2/";
const GAMMA_PREFIX = "/gamma";
const CACHE_TTL_SECONDS = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(obj, status, cacheSeconds) {
  const headers = { ...CORS_HEADERS, "Content-Type": "application/json" };
  if (cacheSeconds != null) headers["Cache-Control"] = "public, max-age=" + cacheSeconds;
  else headers["Cache-Control"] = "no-store";
  return new Response(JSON.stringify(obj), { status: status || 200, headers });
}

function dbMissingResponse() {
  return jsonResponse(
    { error: "D1 database is not bound yet", detail: "Add a D1 binding named DB pointing at kalshi-history in Worker Settings, Bindings, then redeploy. The proxy routes still work without it." },
    503
  );
}

// ---------------------------------------------------------------------------
// Team tables, copied from the page so matching is identical on both sides.
// [Kalshi code, city, nickname, full name]. Kalshi quirks honored here:
// Jacksonville is JAC (not JAX), the Rams are LAR, Las Vegas is LV (2 letters),
// New England is NE and Kansas City is KC (2 letters).
// ---------------------------------------------------------------------------
const NFL_TEAMS = [
  ["ARI", "Arizona", "Cardinals", "Arizona Cardinals"], ["ATL", "Atlanta", "Falcons", "Atlanta Falcons"],
  ["BAL", "Baltimore", "Ravens", "Baltimore Ravens"], ["BUF", "Buffalo", "Bills", "Buffalo Bills"],
  ["CAR", "Carolina", "Panthers", "Carolina Panthers"], ["CHI", "Chicago", "Bears", "Chicago Bears"],
  ["CIN", "Cincinnati", "Bengals", "Cincinnati Bengals"], ["CLE", "Cleveland", "Browns", "Cleveland Browns"],
  ["DAL", "Dallas", "Cowboys", "Dallas Cowboys"], ["DEN", "Denver", "Broncos", "Denver Broncos"],
  ["DET", "Detroit", "Lions", "Detroit Lions"], ["GB", "Green Bay", "Packers", "Green Bay Packers"],
  ["HOU", "Houston", "Texans", "Houston Texans"], ["IND", "Indianapolis", "Colts", "Indianapolis Colts"],
  ["JAC", "Jacksonville", "Jaguars", "Jacksonville Jaguars"], ["KC", "Kansas City", "Chiefs", "Kansas City Chiefs"],
  ["LAC", "Los Angeles", "Chargers", "Los Angeles Chargers"], ["LAR", "Los Angeles", "Rams", "Los Angeles Rams"],
  ["LV", "Las Vegas", "Raiders", "Las Vegas Raiders"], ["MIA", "Miami", "Dolphins", "Miami Dolphins"],
  ["MIN", "Minnesota", "Vikings", "Minnesota Vikings"], ["NE", "New England", "Patriots", "New England Patriots"],
  ["NO", "New Orleans", "Saints", "New Orleans Saints"], ["NYG", "New York", "Giants", "New York Giants"],
  ["NYJ", "New York", "Jets", "New York Jets"], ["PHI", "Philadelphia", "Eagles", "Philadelphia Eagles"],
  ["PIT", "Pittsburgh", "Steelers", "Pittsburgh Steelers"], ["SEA", "Seattle", "Seahawks", "Seattle Seahawks"],
  ["SF", "San Francisco", "49ers", "San Francisco 49ers"], ["TB", "Tampa Bay", "Buccaneers", "Tampa Bay Buccaneers"],
  ["TEN", "Tennessee", "Titans", "Tennessee Titans"], ["WAS", "Washington", "Commanders", "Washington Commanders"]
];
const NBA_TEAMS = [
  ["ATL", "Atlanta", "Hawks", "Atlanta Hawks"], ["BOS", "Boston", "Celtics", "Boston Celtics"],
  ["BKN", "Brooklyn", "Nets", "Brooklyn Nets"], ["CHA", "Charlotte", "Hornets", "Charlotte Hornets"],
  ["CHI", "Chicago", "Bulls", "Chicago Bulls"], ["CLE", "Cleveland", "Cavaliers", "Cleveland Cavaliers"],
  ["DAL", "Dallas", "Mavericks", "Dallas Mavericks"], ["DEN", "Denver", "Nuggets", "Denver Nuggets"],
  ["DET", "Detroit", "Pistons", "Detroit Pistons"], ["GSW", "Golden State", "Warriors", "Golden State Warriors"],
  ["HOU", "Houston", "Rockets", "Houston Rockets"], ["IND", "Indiana", "Pacers", "Indiana Pacers"],
  ["LAC", "Los Angeles", "Clippers", "Los Angeles Clippers"], ["LAL", "Los Angeles", "Lakers", "Los Angeles Lakers"],
  ["MEM", "Memphis", "Grizzlies", "Memphis Grizzlies"], ["MIA", "Miami", "Heat", "Miami Heat"],
  ["MIL", "Milwaukee", "Bucks", "Milwaukee Bucks"], ["MIN", "Minnesota", "Timberwolves", "Minnesota Timberwolves"],
  ["NOP", "New Orleans", "Pelicans", "New Orleans Pelicans"], ["NYK", "New York", "Knicks", "New York Knicks"],
  ["OKC", "Oklahoma City", "Thunder", "Oklahoma City Thunder"], ["ORL", "Orlando", "Magic", "Orlando Magic"],
  ["PHI", "Philadelphia", "76ers", "Philadelphia 76ers"], ["PHX", "Phoenix", "Suns", "Phoenix Suns"],
  ["POR", "Portland", "Trail Blazers", "Portland Trail Blazers"], ["SAC", "Sacramento", "Kings", "Sacramento Kings"],
  ["SAS", "San Antonio", "Spurs", "San Antonio Spurs"], ["TOR", "Toronto", "Raptors", "Toronto Raptors"],
  ["UTA", "Utah", "Jazz", "Utah Jazz"], ["WAS", "Washington", "Wizards", "Washington Wizards"]
];

function buildNameMap(teams, extra) {
  const map = {};
  teams.forEach(function (t) {
    [t[1], t[2], t[3]].forEach(function (n) { map[n.toLowerCase()] = t[0]; });
    map[t[0].toLowerCase()] = t[0];
  });
  if (extra) Object.keys(extra).forEach(function (k) { map[k] = extra[k]; });
  return map;
}
const NFL_NAME2CODE = buildNameMap(NFL_TEAMS, { jax: "JAC", las: "LV", "la rams": "LAR" });
const NBA_NAME2CODE = buildNameMap(NBA_TEAMS, { "la clippers": "LAC", sixers: "PHI", blazers: "POR", "portland blazers": "POR" });
const NFL_BY_CODE = {};
const NBA_BY_CODE = {};
NFL_TEAMS.forEach(function (t) { NFL_BY_CODE[t[0]] = t[3]; });
NBA_TEAMS.forEach(function (t) { NBA_BY_CODE[t[0]] = t[3]; });

const MON3 = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const ET_FMT = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
function etIso(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d)) return null;
  let y = "", m = "", dd = "";
  ET_FMT.formatToParts(d).forEach(function (p) {
    if (p.type === "year") y = p.value;
    if (p.type === "month") m = p.value;
    if (p.type === "day") dd = p.value;
  });
  return y + "-" + m + "-" + dd;
}

function parseArr(s) {
  try { const a = JSON.parse(s || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function yesPrice(m) {
  const a = parseArr(m.outcomePrices);
  const p = parseFloat(a[0]);
  return isNaN(p) ? null : p;
}
function kalshiPrice(m) {
  const bid = parseFloat(m.yes_bid_dollars), ask = parseFloat(m.yes_ask_dollars), last = parseFloat(m.last_price_dollars);
  if (!isNaN(bid) && !isNaN(ask) && ask > 0) return (bid + ask) / 2;
  if (!isNaN(last) && last > 0) return last;
  if (!isNaN(ask) && ask > 0) return ask;
  return null;
}
function polyVolOf(m) {
  if (m.volume24hr != null && !isNaN(parseFloat(m.volume24hr))) return { v: parseFloat(m.volume24hr), kind: "24h" };
  const t = parseFloat(m.volumeNum != null ? m.volumeNum : m.volume);
  return { v: isNaN(t) ? null : t, kind: "total" };
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "kalshi-polymarket-monitor/1.0", Accept: "application/json" } });
  if (!res.ok) throw new Error("HTTP " + res.status + " from " + url.split("?")[0]);
  return res.json();
}

function kalshiGameKey(series, ev) {
  // Date is the 7 chars after the series prefix (26NOV29); the two team
  // codes come from the market ticker suffixes because NFL codes are not
  // all three letters (LV, NE, KC), so the event ticker cannot be sliced
  // at a fixed width.
  const rest = ev.event_ticker.slice(series.length + 1);
  const dm = rest.slice(0, 7).match(/^(\d{2})([A-Z]{3})(\d{2})$/);
  if (!dm || MON3[dm[2]] == null) return null;
  const iso = (2000 + parseInt(dm[1], 10)) + "-" + String(MON3[dm[2]] + 1).padStart(2, "0") + "-" + dm[3];
  const codes = (ev.markets || []).map(function (m) { return m.ticker.split("-").pop(); }).filter(Boolean);
  if (codes.length !== 2) return null;
  codes.sort();
  return { key: iso + "|" + codes.join("-"), iso };
}

function polyMoneyline(ev) {
  // The moneyline is the market whose question equals the event title and
  // whose outcomes are the two team names. Draw markets are skipped.
  let ml = null;
  (ev.markets || []).forEach(function (m) { if (m.question === ev.title) ml = m; });
  if (!ml) return null;
  if (/draw/i.test(ml.question || "")) return null;
  const outcomes = parseArr(ml.outcomes);
  const prices = parseArr(ml.outcomePrices).map(function (x) { return parseFloat(x); });
  if (outcomes.length !== 2 || prices.length !== 2 || isNaN(prices[0]) || isNaN(prices[1])) return null;
  if (outcomes.some(function (o) { return /^(yes|no|draw)$/i.test(String(o).trim()); })) return null;
  return { market: ml, outcomes, prices };
}

async function fetchGames(cfg) {
  // Polymarket game time is the event endDate (startDate is the creation
  // date), so the 48-hour window is applied on endDate through Gamma's
  // end_date_min/max filters, with a 6-hour lookback so games in progress
  // stay listed.
  const now = Date.now();
  const minIso = new Date(now - 6 * 3600 * 1000).toISOString();
  const maxIso = new Date(now + 48 * 3600 * 1000).toISOString();
  const [pev, kres] = await Promise.all([
    fetchJson(GAMMA_ORIGIN + "/events?tag_slug=" + cfg.tag + "&limit=100&end_date_min=" + encodeURIComponent(minIso) + "&end_date_max=" + encodeURIComponent(maxIso)).catch(function (e) { return { _error: e.message }; }),
    fetchJson(KALSHI_ORIGIN + "/trade-api/v2/events?series_ticker=" + cfg.series + "&limit=200&status=open&with_nested_markets=true").then(function (d) { return { ok: true, d }; }, function (e) { return { ok: false, err: e.message }; }),
  ]);
  if (pev && pev._error) return { pairs: [], error: pev._error };
  const kal = {};
  if (kres.ok) {
    (kres.d.events || []).forEach(function (ke) {
      const g = kalshiGameKey(cfg.series, ke);
      if (g) kal[g.key] = { ev: ke, g };
    });
  }
  const pairs = [];
  (pev || []).forEach(function (ev) {
    if (!ev || ev.closed) return;
    const title = ev.title || "";
    if (!/ vs\.? /.test(title) || title.indexOf(" - ") >= 0) return;
    const ml = polyMoneyline(ev);
    if (!ml) return;
    const iso = etIso(ev.endDate);
    if (!iso) return;
    const codes = ml.outcomes.map(function (o) { return cfg.name2code[String(o).trim().toLowerCase()]; });
    if (!codes[0] || !codes[1]) return;
    const sorted = codes.slice().sort();
    const key = iso + "|" + sorted.join("-");
    const hit = kal[key];
    if (!hit) return;
    const sides = codes.map(function (code, i) {
      let km = null;
      (hit.ev.markets || []).forEach(function (m) { if (m.ticker.split("-").pop() === code) km = m; });
      if (!km) return null;
      return { name: ml.outcomes[i], code, poly: ml.prices[i], kal: kalshiPrice(km), kalVol: parseFloat(km.volume_24h_fp || 0) };
    });
    if (sides.some(function (s) { return !s || s.kal == null; })) return;
    if (!sides.every(function (s) { return s.poly > 0 && s.poly < 1 && s.kal > 0 && s.kal < 1; })) return;
    const gi = Math.abs(sides[1].kal - sides[1].poly) > Math.abs(sides[0].kal - sides[0].poly) ? 1 : 0;
    const gap = sides[gi].kal - sides[gi].poly;
    const pv = polyVolOf(ml.market);
    const kalVol = sides.reduce(function (s, x) { return s + (x.kalVol || 0); }, 0);
    pairs.push({
      pair_key: cfg.section + "|" + key,
      category: cfg.section,
      market: (cfg.byCode[codes[0]] || ml.outcomes[0]) + " vs " + (cfg.byCode[codes[1]] || ml.outcomes[1]),
      poly_pct: sides[gi].poly,
      kalshi_pct: sides[gi].kal,
      gap,
      gap_pts: gap * 100,
      absGap: Math.abs(gap),
      poly_vol: pv.v,
      kalshi_vol: kalVol,
      total_vol: (pv.v || 0) + kalVol,
    });
  });
  const out = { pairs };
  if (!kres.ok) out.error = kres.err;
  return out;
}

async function fetchNBAChampion() {
  const [pev, kres] = await Promise.all([
    fetchJson(GAMMA_ORIGIN + "/events?slug=nba-2027-champion").catch(function (e) { return { _error: e.message }; }),
    fetchJson(KALSHI_ORIGIN + "/trade-api/v2/events?series_ticker=KXNBA&limit=50&status=open&with_nested_markets=true").then(function (d) { return { ok: true, d }; }, function (e) { return { ok: false, err: e.message }; }),
  ]);
  if (pev && pev._error) return { pairs: [], error: pev._error };
  const ev = (pev && pev[0]) || null;
  if (!ev) return { pairs: [] };
  let kev = null;
  if (kres.ok) (kres.d.events || []).forEach(function (e) { if (e.event_ticker === "KXNBA-27") kev = e; });
  if (!kev && kres.ok && (kres.d.events || []).length) kev = kres.d.events[0];
  const byCode = {};
  if (kev) (kev.markets || []).forEach(function (km) { byCode[km.ticker.split("-").pop()] = km; });
  const pairs = [];
  (ev.markets || []).forEach(function (m) {
    const pp = yesPrice(m);
    if (pp == null || pp <= 0 || pp >= 1) return;
    const name = (m.groupItemTitle || "").trim();
    const code = NBA_NAME2CODE[name.toLowerCase()];
    if (!code) return;
    const km = byCode[code];
    const kp = km ? kalshiPrice(km) : null;
    if (kp == null || kp <= 0 || kp >= 1) return;
    const pv = polyVolOf(m);
    const gap = kp - pp;
    pairs.push({
      pair_key: "NBA Champion|" + code,
      category: "NBA Champion",
      market: name + " to win the 2027 NBA Finals",
      poly_pct: pp,
      kalshi_pct: kp,
      gap,
      gap_pts: gap * 100,
      absGap: Math.abs(gap),
      poly_vol: pv.v,
      kalshi_vol: parseFloat(km.volume_24h_fp || 0),
      total_vol: (pv.v || 0) + parseFloat(km.volume_24h_fp || 0),
    });
  });
  const out = { pairs };
  if (!kres.ok) out.error = kres.err;
  return out;
}

function canonUCL(s) {
  const x = String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ø/g, "o").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  const alias = {
    "paris saint germain": "psg", psg: "psg",
    "borussia dortmund": "dortmund", dortmund: "dortmund",
    "rb leipzig": "leipzig", leipzig: "leipzig",
    "vfb stuttgart": "stuttgart", stuttgart: "stuttgart",
    "inter milan": "inter", inter: "inter", internazionale: "inter",
    "atletico madrid": "atletico", atletico: "atletico",
    "shakhtar donetsk": "shakhtar", shakhtar: "shakhtar",
    "sabah masazir": "sabah", sabah: "sabah",
    "bodo glimt": "bodoglimt", "bodoe glimt": "bodoglimt",
    "manchester city": "manchester city", "man city": "manchester city",
    "manchester united": "manchester united", "man united": "manchester united",
    "bayern munich": "bayern munich", "bayern munchen": "bayern munich",
    "psv eindhoven": "psv eindhoven", psv: "psv eindhoven",
  };
  return alias[x] || x;
}

async function fetchUCL() {
  const [pev, kres] = await Promise.all([
    fetchJson(GAMMA_ORIGIN + "/events?slug=uefa-champions-league-2027-champion-20260701202025549").catch(function (e) { return { _error: e.message }; }),
    fetchJson(KALSHI_ORIGIN + "/trade-api/v2/events?series_ticker=KXUCL&limit=50&status=open&with_nested_markets=true").then(function (d) { return { ok: true, d }; }, function (e) { return { ok: false, err: e.message }; }),
  ]);
  if (pev && pev._error) return { pairs: [], error: pev._error };
  const ev = (pev && pev[0]) || null;
  if (!ev) return { pairs: [] };
  let kev = null;
  if (kres.ok) (kres.d.events || []).forEach(function (e) { if (e.event_ticker === "KXUCL-27") kev = e; });
  if (!kev && kres.ok && (kres.d.events || []).length) kev = kres.d.events[0];
  const byKey = {};
  if (kev) (kev.markets || []).forEach(function (km) {
    const mm = String(km.title || "").match(/^Will (.+?) win the Champions League\?/);
    if (mm) byKey[canonUCL(mm[1])] = km;
  });
  const pairs = [];
  (ev.markets || []).forEach(function (m) {
    const pp = yesPrice(m);
    if (pp == null || pp <= 0 || pp >= 1) return;
    const name = (m.groupItemTitle || "").trim();
    if (!name || /^(other|team [a-z])$/i.test(name)) return;
    const km = byKey[canonUCL(name)];
    const kp = km ? kalshiPrice(km) : null;
    if (kp == null || kp <= 0 || kp >= 1) return;
    const pv = polyVolOf(m);
    const gap = kp - pp;
    pairs.push({
      pair_key: "Champions League|" + canonUCL(name),
      category: "Champions League",
      market: name + " to win the Champions League",
      poly_pct: pp,
      kalshi_pct: kp,
      gap,
      gap_pts: gap * 100,
      absGap: Math.abs(gap),
      poly_vol: pv.v,
      kalshi_vol: parseFloat(km.volume_24h_fp || 0),
      total_vol: (pv.v || 0) + parseFloat(km.volume_24h_fp || 0),
    });
  });
  const out = { pairs };
  if (!kres.ok) out.error = kres.err;
  return out;
}

async function fetchAllPairs() {
  const results = await Promise.all([
    fetchGames({ tag: "nfl", series: "KXNFLGAME", section: "NFL Games", name2code: NFL_NAME2CODE, byCode: NFL_BY_CODE }),
    fetchGames({ tag: "nba", series: "KXNBAGAME", section: "NBA Games", name2code: NBA_NAME2CODE, byCode: NBA_BY_CODE }),
    fetchNBAChampion(),
    fetchUCL(),
  ]);
  const pairs = [];
  const errors = [];
  const byCategory = {};
  results.forEach(function (r) {
    (r.pairs || []).forEach(function (p) {
      pairs.push(p);
      byCategory[p.category] = (byCategory[p.category] || 0) + 1;
    });
    if (r.error) errors.push(r.error);
  });
  return { pairs, byCategory, errors };
}

// ---------------------------------------------------------------------------
// Hunter ranking (deterministic, no LLM)
// historyByKey: Map pair_key -> array of snapshot rows sorted by ts asc,
//   each row { ts, gap_pts, poly_vol, kalshi_vol }. May be empty.
// ---------------------------------------------------------------------------
function median(nums) {
  if (!nums.length) return null;
  const s = nums.slice().sort(function (a, b) { return a - b; });
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function snapshotAtOrBefore(rows, targetMs) {
  let found = null;
  for (const r of rows) {
    const t = Date.parse(r.ts);
    if (!isNaN(t) && t <= targetMs) found = r;
    else if (!isNaN(t) && t > targetMs) break;
  }
  return found;
}

function rankHunter(pairs, historyByKey, nowMs) {
  const now = nowMs || Date.now();
  const ranked = pairs.slice().sort(function (a, b) {
    if (b.absGap !== a.absGap) return b.absGap - a.absGap;
    return (b.total_vol || 0) - (a.total_vol || 0);
  });
  const topGapPts = ranked.length ? Math.abs(ranked[0].gap_pts) : 0;
  const topAbsGap = ranked.length ? ranked[0].absGap : 0;
  const top5 = ranked.slice(0, 5).map(function (p) {
    const rows = (historyByKey && historyByKey.get(p.pair_key)) || [];
    const minNow = Math.min(p.poly_vol || 0, p.kalshi_vol || 0);
    let tradable = false;
    if (rows.length) {
      const mins = rows.map(function (r) { return Math.min(r.poly_vol || 0, r.kalshi_vol || 0); });
      const med = median(mins);
      tradable = med != null ? minNow > med : minNow > 0;
    } else {
      tradable = minNow > 0;
    }
    // Tradable needs the gap threshold as a fraction (0.03 = 3 points).
    tradable = tradable && Math.abs(p.gap) >= 0.03;
    const s1h = snapshotAtOrBefore(rows, now - 3600 * 1000);
    const s24h = snapshotAtOrBefore(rows, now - 24 * 3600 * 1000);
    return {
      pair_key: p.pair_key,
      category: p.category,
      market: p.market,
      poly_pct: p.poly_pct,
      kalshi_pct: p.kalshi_pct,
      gap_pts: p.gap_pts,
      poly_vol: p.poly_vol,
      kalshi_vol: p.kalshi_vol,
      move_1h_pts: s1h ? p.gap_pts - s1h.gap_pts : null,
      move_24h_pts: s24h ? p.gap_pts - s24h.gap_pts : null,
      tradable,
    };
  });
  const anyTradable = top5.some(function (t) { return t.tradable; });
  const state = topAbsGap < 0.03 ? "no_tradable_gap" : (anyTradable ? "tradable_found" : "no_tradable_gap");
  let message;
  if (!ranked.length) {
    message = "No matched pairs were found in this run, so there is nothing to rank yet. Check back after the next refresh.";
  } else if (state === "no_tradable_gap") {
    message = "No tradable gap right now. The largest gap is " + Math.abs(topGapPts).toFixed(1) + " pts, below the 3 pt threshold, so the top 5 are shown as watch only.";
  } else {
    message = "At least one pair clears the 3 pt gap threshold with volume above its recent median. Prices are informational only.";
  }
  return {
    generated_at: new Date(now).toISOString(),
    pair_count: pairs.length,
    top_gap_pts: topGapPts,
    state,
    message,
    top5,
  };
}

// ---------------------------------------------------------------------------
// D1 helpers. All guarded: if env.DB is missing, callers fall back or skip.
// ---------------------------------------------------------------------------
async function loadHistory24h(env, sinceIso) {
  const out = new Map();
  if (!env || !env.DB) return out;
  const res = await env.DB.prepare(
    "SELECT pair_key, ts, gap_pts, poly_vol, kalshi_vol FROM snapshots WHERE ts >= ? ORDER BY pair_key, ts ASC"
  ).bind(sinceIso).all();
  (res.results || []).forEach(function (r) {
    if (!out.has(r.pair_key)) out.set(r.pair_key, []);
    out.get(r.pair_key).push({ ts: r.ts, gap_pts: r.gap_pts, poly_vol: r.poly_vol, kalshi_vol: r.kalshi_vol });
  });
  return out;
}

async function runHunterCron(env) {
  if (!env || !env.DB) return null;
  const now = new Date();
  const ts = now.toISOString();
  const { pairs } = await fetchAllPairs();
  // Create tables if the dashboard Console step was skipped, then store.
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, pair_key TEXT NOT NULL, category TEXT NOT NULL, market TEXT NOT NULL, poly_pct REAL NOT NULL, kalshi_pct REAL NOT NULL, gap_pts REAL NOT NULL, poly_vol REAL, kalshi_vol REAL);" +
    "CREATE TABLE IF NOT EXISTS hunter_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, run_json TEXT NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS idx_snapshots_pair_ts ON snapshots (pair_key, ts);" +
    "CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots (ts);"
  );
  const sinceIso = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const historyByKey = await loadHistory24h(env, sinceIso);
  const hunter = rankHunter(pairs, historyByKey, now.getTime());
  hunter.source = "d1";
  // Batch insert, one row per pair. 91 rows is one small batch.
  if (pairs.length) {
    const stmts = pairs.map(function (p) {
      return env.DB.prepare(
        "INSERT INTO snapshots (ts, pair_key, category, market, poly_pct, kalshi_pct, gap_pts, poly_vol, kalshi_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(ts, p.pair_key, p.category, p.market, p.poly_pct, p.kalshi_pct, p.gap_pts, p.poly_vol, p.kalshi_vol);
    });
    await env.DB.batch(stmts);
  }
  await env.DB.prepare("INSERT INTO hunter_runs (ts, run_json) VALUES (?, ?)").bind(ts, JSON.stringify(hunter)).run();
  const cutoffIso = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
  await env.DB.prepare("DELETE FROM snapshots WHERE ts < ?").bind(cutoffIso).run();
  return hunter;
}

async function loadLatestHunter(env) {
  if (!env || !env.DB) return null;
  const row = await env.DB.prepare("SELECT ts, run_json FROM hunter_runs ORDER BY id DESC LIMIT 1").first();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.run_json);
    parsed.source = "d1";
    return parsed;
  } catch (e) {
    return null;
  }
}


// ---------------------------------------------------------------------------
// Step 2, Gap Explainer v2 (Workers AI, on click only).
// Model: Llama 3.1 8B fast via the env.AI binding, variable name AI,
// temperature 0.4, max_tokens 250.
// The LLM is sent only numbers computed in code for one row, and must
// use only those numbers. It never invents odds, prices, news, injuries,
// or reasons. If a required number is missing or invalid, the endpoint
// abstains without calling the LLM at all.
// Explainer v2 features, all deterministic, never by the LLM:
//   volume ratio (Kalshi divided by Polymarket), which venue moved in
//   the last hour and by how much (from the D1 snapshot at or before
//   1 hour ago, or null when no history exists), gap widening or
//   narrowing or unchanged, liquidity verdict thin, moderate, or deep
//   (median min volume over the last 24 hours when history exists,
//   otherwise absolute volumes), market type (live game or future),
//   and which venue is higher. The prompt is few-shot, with 3 examples
//   showing different patterns, and sentence 1 must state both prices.
// Step 4, Ask the Market Agent: POST /api/ask, a bounded agent loop
// with max 5 steps. Deterministic tools in code only: get_live_odds,
// get_history, calc_ev_and_kelly, get_news, explain_gap. The LLM is
// used only for the final synthesis, never for numbers, never to plan
// (the router is a deterministic keyword router, no LLM planner call).
// Refusals (predict a winner, place a bet) and not-tracked markets
// abstain with no LLM call.
// ---------------------------------------------------------------------------
const EXPLAIN_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const EXPLAIN_ABSTAIN_TEXT = "Not enough data to explain this gap.";
const EXPLAIN_MAX_PER_MINUTE = 10;

const explainRateLimit = new Map();

function explainRateLimited(clientKey) {
  const now = Date.now();
  const key = clientKey || "unknown";
  const hits = (explainRateLimit.get(key) || []).filter(function (t) { return now - t < 60000; });
  if (hits.length >= EXPLAIN_MAX_PER_MINUTE) return true;
  hits.push(now);
  explainRateLimit.set(key, hits);
  if (explainRateLimit.size > 500) explainRateLimit.clear();
  return false;
}

function isFiniteNum(v) {
  return typeof v === "number" && isFinite(v);
}

// Validate an explain request body. Returns { ok: true, data } or
// { ok: false, status, error } for a bad body (400), or
// { ok: false, abstain: true } when a required number is missing or
// invalid, which the caller answers with the abstain text, no LLM call.
function validateExplainInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Request body must be a JSON object." };
  }
  if (typeof body.pair_key !== "string" || !body.pair_key.trim()) {
    return { ok: false, status: 400, error: "pair_key is required and must be a non-empty string." };
  }
  if (typeof body.market !== "string" || !body.market.trim()) {
    return { ok: false, status: 400, error: "market is required and must be a non-empty string." };
  }
  if (typeof body.category !== "string" || !body.category.trim()) {
    return { ok: false, status: 400, error: "category is required and must be a non-empty string." };
  }
  const pct = function (v) { return isFiniteNum(v) && v > 0 && v < 1; };
  if (!pct(body.poly_pct) || !pct(body.kalshi_pct)) {
    return { ok: false, abstain: true };
  }
  if (!isFiniteNum(body.gap_pts) || Math.abs(body.gap_pts) > 100) {
    return { ok: false, abstain: true };
  }
  const vol = function (v) { return v == null || (isFiniteNum(v) && v >= 0); };
  if (!vol(body.poly_vol) || !vol(body.kalshi_vol)) {
    return { ok: false, abstain: true };
  }
  const move = function (v) { return v == null || (isFiniteNum(v) && Math.abs(v) <= 100); };
  if (!move(body.move_1h_pts) || !move(body.move_24h_pts)) {
    return { ok: false, abstain: true };
  }
  return {
    ok: true,
    data: {
      pair_key: body.pair_key.trim(),
      market: body.market.trim(),
      category: body.category.trim(),
      poly_pct: body.poly_pct,
      kalshi_pct: body.kalshi_pct,
      gap_pts: body.gap_pts,
      poly_vol: body.poly_vol == null ? null : body.poly_vol,
      kalshi_vol: body.kalshi_vol == null ? null : body.kalshi_vol,
      move_1h_pts: body.move_1h_pts == null ? null : body.move_1h_pts,
      move_24h_pts: body.move_24h_pts == null ? null : body.move_24h_pts,
    },
  };
}

function fmtExplainPct(v) {
  return (v * 100).toFixed(1) + "%";
}
function fmtExplainVol(v, label) {
  if (v == null) return label + " volume: not reported";
  return label + " volume: " + Math.round(v);
}
function fmtExplainMove(v, label) {
  if (v == null) return label + " move: not available (no history yet)";
  return label + " move: " + (v >= 0 ? "+" : "") + v.toFixed(1) + " points";
}

// ---------------------------------------------------------------------------
// Explainer v2 features. All deterministic, computed in code.
// d is a validated explain input. prev is a D1 snapshot row for the
// same pair_key at or before 1 hour ago, or null. medianMinVol is the
// median of min(poly_vol, kalshi_vol) over the last 24 hours for this
// pair, or null when there is no history.
// Returns a plain object with exact numbers, all rounded by the caller
// when formatted. Volume ratio is Kalshi divided by Polymarket.
// ---------------------------------------------------------------------------
function computeExplainFeatures(d, prev, medianMinVol) {
  const polyPct = d.poly_pct * 100;
  const kalshiPct = d.kalshi_pct * 100;
  const gapPts = d.gap_pts;
  const polyVol = d.poly_vol == null ? null : d.poly_vol;
  const kalshiVol = d.kalshi_vol == null ? null : d.kalshi_vol;
  const volumeRatio = (polyVol != null && kalshiVol != null && polyVol > 0)
    ? kalshiVol / polyVol : null;
  const higherVenue = gapPts >= 0 ? "Kalshi" : "Polymarket";
  const marketType = (d.category === "NFL Games" || d.category === "NBA Games") ? "live game" : "future";
  // Which venue moved in the last hour, from the D1 snapshot, in points.
  let polyMove1h = null, kalshiMove1h = null, prevGapPts = null, gapDirection = "unknown";
  if (prev && isFiniteNum(prev.poly_pct) && isFiniteNum(prev.kalshi_pct) && isFiniteNum(prev.gap_pts)) {
    polyMove1h = (d.poly_pct - prev.poly_pct) * 100;
    kalshiMove1h = (d.kalshi_pct - prev.kalshi_pct) * 100;
    prevGapPts = prev.gap_pts;
    const prevAbs = Math.abs(prevGapPts), nowAbs = Math.abs(gapPts);
    if (nowAbs > prevAbs + 0.1) gapDirection = "widening";
    else if (nowAbs < prevAbs - 0.1) gapDirection = "narrowing";
    else gapDirection = "unchanged";
  } else if (d.move_1h_pts != null) {
    // No snapshot, but the hunter already supplied a gap move. Widening
    // means the move has the same sign as the gap, narrowing the opposite.
    if (Math.abs(d.move_1h_pts) <= 0.1) gapDirection = "unchanged";
    else if (Math.sign(d.move_1h_pts) === Math.sign(gapPts)) gapDirection = "widening";
    else gapDirection = "narrowing";
  }
  // Liquidity verdict. Prefer the pair's own 24 hour median min volume,
  // the same logic as the Hunter. Without history, use absolute volumes.
  const minNow = (polyVol != null && kalshiVol != null) ? Math.min(polyVol, kalshiVol) : null;
  let liquidity = "unknown";
  if (medianMinVol != null && minNow != null) {
    liquidity = minNow > medianMinVol ? "deep" : "thin";
  } else if (minNow != null) {
    if (minNow >= 5000) liquidity = "deep";
    else if (minNow < 500) liquidity = "thin";
    else liquidity = "moderate";
  }
  const tradable = Math.abs(gapPts) >= 3 && liquidity === "deep";
  return {
    polyPct, kalshiPct, gapPts, polyVol, kalshiVol, volumeRatio,
    higherVenue, marketType, polyMove1h, kalshiMove1h, prevGapPts,
    gapDirection, liquidity, tradable, minVol: minNow, medianMinVol,
  };
}

function fmtSigned1(v) {
  return (v >= 0 ? "+" : "") + v.toFixed(1);
}
function fmtRatio(v) {
  if (v == null) return "not available";
  if (v >= 10) return v.toFixed(0) + " times";
  return v.toFixed(1) + " times";
}

function buildExplainPrompt(d, features) {
  const f = features || computeExplainFeatures(d, null, null);
  const system = [
    "You explain price gaps between Kalshi and Polymarket in plain English, in 2 to 3 sentences.",
    "Sentence 1 must state both prices in this exact form: Kalshi prices the market at X percent vs Polymarket at Y percent, a +Z point gap. Use the prices supplied below, to 1 decimal place.",
    "Sentence 2 must pick the 1 or 2 most relevant distinctive features from the list below (which venue moved, volume ratio, gap widening or narrowing, liquidity, market type). Do not repeat a generic template. If the features do not support a cause, say the gap is unexplained by the data given.",
    "Sentence 3, only if history exists, says what changed in the last hour. If history is not available, do not write sentence 3 and do not guess a move.",
    "Use ONLY the numbers supplied in the user message. Never invent odds, prices, news, injuries, or reasons for the gap. Do not predict a winner. Do not give trading advice. Prices are informational only.",
    "",
    "Example 1, Polymarket moved, gap narrowed:",
    "Market: Baltimore Ravens vs Houston Texans, live game. Kalshi 59.5 percent, Polymarket 51.5 percent, gap +8.0 points. Polymarket moved +4.0 points in the last hour, Kalshi moved -3.0 points, gap narrowing. Volume ratio 3.1 times, liquidity deep.",
    "Answer: Kalshi prices the Ravens at 59.5 percent vs Polymarket at 51.5 percent, a +8.0 point gap. Polymarket rose 4.0 points in the last hour while Kalshi fell 3.0 points, so the gap is narrowing and the venues are converging. Volume is deep on both sides, so this is not a thin market artifact.",
    "",
    "Example 2, Kalshi moved, deep volume:",
    "Market: New Orleans Saints vs Cincinnati Bengals, live game. Kalshi 85.5 percent, Polymarket 82.5 percent, gap +3.0 points. Kalshi moved +2.0 points in the last hour, Polymarket moved 0.0 points, gap widening. Volume ratio 25.0 times, liquidity deep.",
    "Answer: Kalshi prices the Saints at 85.5 percent vs Polymarket at 82.5 percent, a +3.0 point gap. Kalshi moved up 2.0 points in the last hour while Polymarket did not move, so Kalshi is driving the gap wider. Kalshi volume is about 25 times Polymarket volume, so the Kalshi price is the deeper market here.",
    "",
    "Example 3, thin volume, future, not tradable:",
    "Market: Arsenal to win the Champions League, future. Kalshi 12.5 percent, Polymarket 15.5 percent, gap -3.0 points. No history available. Volume ratio 0.2 times, liquidity thin.",
    "Answer: Kalshi prices Arsenal at 12.5 percent vs Polymarket at 15.5 percent, a -3.0 point gap, with Polymarket higher. Volume is thin on both sides, so this gap is not tradable and may reflect a small number of trades rather than a real disagreement. The gap is unexplained by the data given.",
  ].join("\n");
  const lines = [
    "Market: " + d.market,
    "Category: " + d.category,
    "Market type: " + f.marketType,
    "Polymarket price: " + fmtExplainPct(d.poly_pct),
    "Kalshi price: " + fmtExplainPct(d.kalshi_pct),
    "Gap: " + fmtSigned1(d.gap_pts) + " points (Kalshi minus Polymarket)",
    "Higher venue: " + f.higherVenue,
    fmtExplainVol(d.poly_vol, "Polymarket"),
    fmtExplainVol(d.kalshi_vol, "Kalshi"),
    "Volume ratio (Kalshi divided by Polymarket): " + fmtRatio(f.volumeRatio),
    "Liquidity: " + f.liquidity + (f.tradable ? ", tradable by the 3 point and deep volume rule" : ", not tradable by the 3 point and deep volume rule"),
    "Gap direction in the last hour: " + f.gapDirection,
    f.polyMove1h == null
      ? "Polymarket move in the last hour: not available (no history yet)"
      : "Polymarket move in the last hour: " + fmtSigned1(f.polyMove1h) + " points",
    f.kalshiMove1h == null
      ? "Kalshi move in the last hour: not available (no history yet)"
      : "Kalshi move in the last hour: " + fmtSigned1(f.kalshiMove1h) + " points",
    fmtExplainMove(d.move_1h_pts, "Gap 1 hour"),
    fmtExplainMove(d.move_24h_pts, "Gap 24 hour"),
    "Explain this gap in 2 to 3 sentences, using only these numbers. Sentence 1 must state both prices.",
  ];
  const user = lines.join("\n");
  return { system, user, messages: [{ role: "system", content: system }, { role: "user", content: user }], features: f };
}

// D1 history for one explain row: the snapshot at or before 1 hour ago,
// and the median min volume over the last 24 hours. Returns
// { prev, medianMinVol }, both null when D1 is not bound or on error.
// Never throws, so a D1 failure cannot break the explainer.
async function getExplainHistory(env, pairKey) {
  const out = { prev: null, medianMinVol: null };
  if (!env || !env.DB || !pairKey) return out;
  try {
    const oneHourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
    const prevRow = await env.DB.prepare(
      "SELECT poly_pct, kalshi_pct, gap_pts FROM snapshots WHERE pair_key = ? AND ts <= ? ORDER BY ts DESC LIMIT 1"
    ).bind(pairKey, oneHourAgo).first();
    if (prevRow) out.prev = prevRow;
    const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const rows = await env.DB.prepare(
      "SELECT poly_vol, kalshi_vol FROM snapshots WHERE pair_key = ? AND ts >= ?"
    ).bind(pairKey, sinceIso).all();
    const mins = (rows.results || [])
      .map(function (r) { return Math.min(r.poly_vol || 0, r.kalshi_vol || 0); })
      .filter(function (v) { return v > 0; });
    if (mins.length) out.medianMinVol = median(mins);
  } catch (e) {
    // History is a bonus, not a requirement. The explainer still works.
  }
  return out;
}

function aiMissingResponse() {
  return jsonResponse(
    { error: "Workers AI is not bound yet", detail: "Add an AI binding named AI in Worker Settings, Bindings, then redeploy. The proxy, D1, and hunter routes still work without it." },
    503
  );
}

async function handleExplain(request, env) {
  if (!env || !env.AI || typeof env.AI.run !== "function") return aiMissingResponse();
  const clientKey = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  if (explainRateLimited(clientKey)) {
    return jsonResponse({ error: "Too many explanation requests", detail: "Wait a minute and try again. Explanations are on click only, limited to 10 per minute per visitor." }, 429);
  }
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: "Invalid JSON body", detail: "POST a JSON object with pair_key, market, category, poly_pct, kalshi_pct, and gap_pts." }, 400);
  }
  const checked = validateExplainInput(body);
  if (!checked.ok) {
    if (checked.abstain) {
      return jsonResponse({ explanation: EXPLAIN_ABSTAIN_TEXT, model: EXPLAIN_MODEL, abstained: true });
    }
    return jsonResponse({ error: checked.error || "Invalid request body." }, checked.status || 400);
  }
  const d = checked.data;
  const hist = await getExplainHistory(env, d.pair_key);
  const features = computeExplainFeatures(d, hist.prev, hist.medianMinVol);
  const prompt = buildExplainPrompt(d, features);
  let result;
  try {
    result = await env.AI.run(EXPLAIN_MODEL, {
      messages: prompt.messages,
      temperature: 0.4,
      max_tokens: 250,
    });
  } catch (e) {
    return jsonResponse({ error: "Explanation failed", detail: e.message }, 502);
  }
  let text = "";
  if (result) {
    if (typeof result.response === "string") text = result.response.trim();
    else if (Array.isArray(result.response)) text = result.response.join(" ").trim();
    else if (typeof result === "string") text = result.trim();
  }
  if (!text) {
    return jsonResponse({ explanation: EXPLAIN_ABSTAIN_TEXT, model: EXPLAIN_MODEL, abstained: true });
  }
  return jsonResponse({ explanation: text, model: EXPLAIN_MODEL, abstained: false, features: {
    volume_ratio: features.volumeRatio == null ? null : Math.round(features.volumeRatio * 10) / 10,
    higher_venue: features.higherVenue,
    market_type: features.marketType,
    gap_direction: features.gapDirection,
    liquidity: features.liquidity,
    tradable: features.tradable,
    poly_move_1h_pts: features.polyMove1h == null ? null : Math.round(features.polyMove1h * 10) / 10,
    kalshi_move_1h_pts: features.kalshiMove1h == null ? null : Math.round(features.kalshiMove1h * 10) / 10,
  } });
}


// ---------------------------------------------------------------------------
// Step 4, Ask the Market Agent: POST /api/ask.
// A bounded agent loop, max 5 steps, deterministic tools in code.
// The LLM is used only for the final synthesis, never for numbers and
// never to plan. Planning is a deterministic keyword router (word
// boundaries, so "Cleveland" does not match "ev").
// Tools:
//   get_live_odds: fetch all matched pairs live, rank by absolute gap.
//   get_history: D1 snapshots for one pair_key, 1h and 24h moves.
//   calc_ev_and_kelly: EV and Kelly in code, from the two prices.
//   get_news: always returns "no news source connected", never invents.
//   explain_gap: one call to the v2 explainer prompt, with v2 features.
// Refusals, with no LLM call: predict a winner, place a bet, or ask
// about a market that is not in the tracked pairs.
// Response: { answer, trace, top_pair, ev_kelly, model, abstained }.
// Trace is [{ step, tool, summary }] with exact numbers, so the page
// can show the agent's work. Answer is 2 to 3 sentences, first sentence
// with both prices, grounded only in tool outputs.
// ---------------------------------------------------------------------------
const ASK_MODEL = EXPLAIN_MODEL;
const ASK_ABSTAIN_TEXT = "Not enough data to explain this gap.";
const ASK_MAX_PER_MINUTE = 10;
const askRateLimit = new Map();

function askRateLimited(clientKey) {
  const now = Date.now();
  const key = "ask:" + (clientKey || "unknown");
  const hits = (askRateLimit.get(key) || []).filter(function (t) { return now - t < 60000; });
  if (hits.length >= ASK_MAX_PER_MINUTE) return true;
  hits.push(now);
  askRateLimit.set(key, hits);
  if (askRateLimit.size > 500) askRateLimit.clear();
  return false;
}

// Word-boundary keyword router. Returns a plain plan, no LLM call.
// category: "NFL Games", "NBA Games", "NBA Champion", "Champions League", or null (all).
// task: "biggest", "history", "ev_kelly", "news", or "explain".
// refusal: null, or "predict" / "bet" with a reason.
function parseAskQuestion(question) {
  const q = String(question || "").toLowerCase();
  const has = function (re) { return re.test(q); };
  let refusal = null;
  if (has(/\bwho will win\b|\bwho wins\b|\bwho is going to win\b|\bpredict\b.*\bwinner\b|\bwill\b.*\bwin\b.*\btonight\b|\bwill\b.*\bbeat\b/)) refusal = "predict";
  if (!refusal && has(/\bplace a bet\b|\bbet on\b|\bshould i bet\b|\bhow much should i bet\b|\bput money on\b/)) refusal = "bet";
  let category = null;
  if (has(/champions league|\bucl\b/)) category = "Champions League";
  else if (has(/nba champion|nba finals|champion/)) category = "NBA Champion";
  else if (has(/\bnfl\b/)) category = "NFL Games";
  else if (has(/\bnba\b/)) category = "NBA Games";
  let task = "biggest";
  if (has(/\bev\b|\bkelly\b|expected value/)) task = "ev_kelly";
  else if (has(/news|injury|injuries/)) task = "news";
  else if (has(/moved|move|history|last hour|1 hour|24 hour|stale/)) task = "history";
  else if (has(/explain/)) task = "explain";
  // Named teams mentioned, from the team tables. Used to check whether
  // a named market is tracked at all.
  const namedTeams = [];
  const allTeams = NFL_TEAMS.concat(NBA_TEAMS);
  allTeams.forEach(function (t) {
    const full = t[3].toLowerCase();
    const nick = t[2].toLowerCase();
    const city = t[1].toLowerCase();
    if (q.indexOf(full) >= 0 && namedTeams.indexOf(t[3]) < 0) namedTeams.push(t[3]);
    else if (q.indexOf(nick) >= 0 && namedTeams.indexOf(t[3]) < 0) {
      // Nicknames alone are weak (Saints, Heat), require the full name
      // or a "vs" market shape to count them.
      if (q.indexOf(" vs ") >= 0 || q.indexOf(full) >= 0) namedTeams.push(t[3]);
    } else if (city.length >= 4 && q.indexOf(city) >= 0 && namedTeams.indexOf(t[3]) < 0) {
      // City names alone (Baltimore, Houston) count only in a "vs" shape,
      // so "Baltimore vs Houston" is recognised but "Baltimore" in passing is not.
      if (q.indexOf(" vs ") >= 0) namedTeams.push(t[3]);
    }
  });
  return { question: String(question || "").trim(), category, task, refusal, namedTeams };
}

// EV and Kelly, in code. p is the reference probability (Kalshi price),
// entry is the price you would take (Polymarket price). Decimal odds are
// 1 divided by the entry price. EV per $1 staked and Kelly fraction f*.
// Returns null when inputs are invalid. Informational only, not advice.
function calcEvKelly(polyPct, kalshiPct) {
  if (!isFiniteNum(polyPct) || !isFiniteNum(kalshiPct)) return null;
  if (polyPct <= 0 || polyPct >= 1 || kalshiPct <= 0 || kalshiPct >= 1) return null;
  const decimalOdds = 1 / polyPct;
  const b = decimalOdds - 1;
  const p = kalshiPct, q = 1 - p;
  const evPerDollar = p * b - q;
  let kelly = (b * p - q) / b;
  if (!isFinite(kelly)) kelly = 0;
  kelly = Math.max(0, Math.min(1, kelly));
  return {
    reference_pct: kalshiPct,
    entry_pct: polyPct,
    decimal_odds: Math.round(decimalOdds * 100) / 100,
    edge_pts: Math.round((kalshiPct - polyPct) * 1000) / 10,
    ev_per_dollar: Math.round(evPerDollar * 1000) / 1000,
    kelly_fraction: Math.round(kelly * 1000) / 1000,
    kelly_pct: Math.round(kelly * 1000) / 10,
  };
}

function findNamedPair(pairs, namedTeams) {
  if (!namedTeams.length) return null;
  // Score a pair by how many named teams it mentions, so "Baltimore vs
  // Houston" picks the game with both teams over a future with one city
  // (Houston Texans and Houston Rockets share a city name).
  const scored = pairs.map(function (pr) {
    const score = namedTeams.filter(function (t) { return pr.market.toLowerCase().indexOf(t.toLowerCase()) >= 0; }).length;
    return { pair: pr, score };
  }).filter(function (x) { return x.score > 0; });
  if (!scored.length) return { notTracked: true, namedTeams };
  scored.sort(function (a, b) { return (b.score - a.score) || (b.pair.absGap - a.pair.absGap); });
  return { pair: scored[0].pair, namedTeams };
}

async function handleAsk(request, env) {
  if (!env || !env.AI || typeof env.AI.run !== "function") return aiMissingResponse();
  const clientKey = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  if (askRateLimited(clientKey)) {
    return jsonResponse({ error: "Too many questions", detail: "Wait a minute and try again. Ask is limited to 10 questions per minute per visitor." }, 429);
  }
  let body;
  try { body = await request.json(); }
  catch (e) { return jsonResponse({ error: "Invalid JSON body", detail: "POST a JSON object with a question string." }, 400); }
  if (!body || typeof body.question !== "string" || !body.question.trim() || body.question.trim().length > 500) {
    return jsonResponse({ error: "question is required and must be a non-empty string under 500 characters." }, 400);
  }
  const plan = parseAskQuestion(body.question);
  const trace = [];
  if (plan.refusal === "predict") {
    return jsonResponse({ answer: "I do not predict winners. I can explain the biggest gap, show how it moved, or calculate EV and Kelly for a gap, using only the live prices.", trace: [{ step: 1, tool: "refuse", summary: "Question asked for a winner prediction, refused with no LLM call." }], top_pair: null, ev_kelly: null, model: ASK_MODEL, abstained: true });
  }
  if (plan.refusal === "bet") {
    return jsonResponse({ answer: "I do not place bets or tell you how much to bet. I can explain the biggest gap, show how it moved, or calculate EV and Kelly for a gap, using only the live prices. Prices are informational only.", trace: [{ step: 1, tool: "refuse", summary: "Question asked to place a bet, refused with no LLM call." }], top_pair: null, ev_kelly: null, model: ASK_MODEL, abstained: true });
  }
  // Step 1, get_live_odds.
  let pairs;
  try {
    const live = await fetchAllPairs();
    pairs = live.pairs || [];
    trace.push({ step: 1, tool: "get_live_odds", summary: "Fetched " + pairs.length + " matched pairs live across 4 categories." });
  } catch (e) {
    // Fall back to the latest stored hunter run.
    try {
      const stored = await loadLatestHunter(env);
      const top5 = (stored && stored.top5) || [];
      pairs = top5.map(function (t) {
        return { pair_key: t.pair_key, category: t.category, market: t.market, poly_pct: t.poly_pct, kalshi_pct: t.kalshi_pct, gap_pts: t.gap_pts, absGap: Math.abs(t.gap_pts) / 100, poly_vol: t.poly_vol, kalshi_vol: t.kalshi_vol, move_1h_pts: t.move_1h_pts, move_24h_pts: t.move_24h_pts };
      });
      trace.push({ step: 1, tool: "get_live_odds", summary: "Live fetch failed, used the latest stored hunter run with " + pairs.length + " pairs." });
    } catch (e2) {
      return jsonResponse({ answer: ASK_ABSTAIN_TEXT, trace, top_pair: null, ev_kelly: null, model: ASK_MODEL, abstained: true });
    }
  }
  if (!pairs.length) {
    return jsonResponse({ answer: ASK_ABSTAIN_TEXT, trace, top_pair: null, ev_kelly: null, model: ASK_MODEL, abstained: true });
  }
  // Named market check, before picking a top pair.
  let topPair = null;
  if (plan.namedTeams.length) {
    const found = findNamedPair(pairs, plan.namedTeams);
    if (found.notTracked) {
      return jsonResponse({ answer: "That market is not tracked. I only track NFL games, NBA games, the NBA 2027 champion, and the Champions League winner, inside the 48 hour game window for games. Ask about the biggest gap today instead.", trace: trace.concat([{ step: 2, tool: "get_live_odds", summary: "Named teams " + plan.namedTeams.join(", ") + " were not found in the " + pairs.length + " tracked pairs, so the market is not tracked." }]), top_pair: null, ev_kelly: null, model: ASK_MODEL, abstained: true });
    }
    topPair = found.pair;
  }
  if (!topPair) {
    let scoped = pairs;
    if (plan.category) scoped = pairs.filter(function (pr) { return pr.category === plan.category; });
    if (!scoped.length) scoped = pairs;
    scoped.sort(function (a, b) { return b.absGap - a.absGap; });
    topPair = scoped[0];
  }
  const stepNo = trace.length + 1;
  // Step 2, get_history, when the task needs it or when we have a pair.
  let hist = { prev: null, medianMinVol: null };
  let move1h = topPair.move_1h_pts != null ? topPair.move_1h_pts : null;
  let move24h = topPair.move_24h_pts != null ? topPair.move_24h_pts : null;
  if (plan.task === "history" || plan.task === "explain" || plan.task === "biggest") {
    hist = await getExplainHistory(env, topPair.pair_key);
    trace.push({ step: stepNo, tool: "get_history", summary: hist.prev ? "History found for " + topPair.market + ", previous snapshot at or before 1 hour ago." : "No history yet for " + topPair.market + ", 1h and 24h moves are not available." });
    if (hist.prev && isFiniteNum(hist.prev.gap_pts)) {
      move1h = Math.round((topPair.gap_pts - hist.prev.gap_pts) * 10) / 10;
    }
  }
  // Step 3, calc_ev_and_kelly, only when asked.
  let evKelly = null;
  if (plan.task === "ev_kelly") {
    evKelly = calcEvKelly(topPair.poly_pct, topPair.kalshi_pct);
    trace.push({ step: trace.length + 1, tool: "calc_ev_and_kelly", summary: evKelly ? "EV " + evKelly.ev_per_dollar + " per $1, Kelly " + evKelly.kelly_pct + " percent, edge " + evKelly.edge_pts + " points, computed in code from Polymarket " + (topPair.poly_pct * 100).toFixed(1) + " percent and Kalshi " + (topPair.kalshi_pct * 100).toFixed(1) + " percent." : "EV and Kelly could not be computed from the prices." });
  }
  // Step 4, get_news, only when asked. Never invents news.
  if (plan.task === "news") {
    trace.push({ step: trace.length + 1, tool: "get_news", summary: "No news source is connected, so no news was used. The answer uses prices and history only." });
  }
  // Step 5, explain_gap, one LLM call for the final synthesis.
  const explainInput = {
    pair_key: topPair.pair_key, market: topPair.market, category: topPair.category,
    poly_pct: topPair.poly_pct, kalshi_pct: topPair.kalshi_pct, gap_pts: topPair.gap_pts,
    poly_vol: topPair.poly_vol, kalshi_vol: topPair.kalshi_vol,
    move_1h_pts: move1h, move_24h_pts: move24h,
  };
  const checked = validateExplainInput(explainInput);
  if (!checked.ok) {
    return jsonResponse({ answer: ASK_ABSTAIN_TEXT, trace, top_pair: topPair, ev_kelly: evKelly, model: ASK_MODEL, abstained: true });
  }
  const features = computeExplainFeatures(checked.data, hist.prev, hist.medianMinVol);
  const prompt = buildExplainPrompt(checked.data, features);
  trace.push({ step: trace.length + 1, tool: "explain_gap", summary: "Called the explainer with both prices, gap " + (topPair.gap_pts >= 0 ? "+" : "") + topPair.gap_pts.toFixed(1) + " points, volume ratio " + (features.volumeRatio == null ? "n/a" : features.volumeRatio.toFixed(1) + " times") + ", liquidity " + features.liquidity + "." });
  let result;
  try {
    result = await env.AI.run(ASK_MODEL, {
      messages: prompt.messages,
      temperature: 0.4,
      max_tokens: 250,
    });
  } catch (e) {
    return jsonResponse({ error: "Ask failed", detail: e.message }, 502);
  }
  let text = "";
  if (result) {
    if (typeof result.response === "string") text = result.response.trim();
    else if (Array.isArray(result.response)) text = result.response.join(" ").trim();
    else if (typeof result === "string") text = result.trim();
  }
  if (!text) {
    // Deterministic fallback, numbers only from tools, no LLM invention.
    text = "Kalshi prices " + topPair.market + " at " + (topPair.kalshi_pct * 100).toFixed(1) + " percent vs Polymarket at " + (topPair.poly_pct * 100).toFixed(1) + " percent, a " + (topPair.gap_pts >= 0 ? "+" : "") + topPair.gap_pts.toFixed(1) + " point gap. The gap is unexplained by the data given.";
  }
  if (evKelly) {
    text += " EV is " + evKelly.ev_per_dollar + " per $1 and Kelly is " + evKelly.kelly_pct + " percent, computed in code. Prices are informational only.";
  }
  return jsonResponse({ answer: text, trace, top_pair: {
    pair_key: topPair.pair_key, category: topPair.category, market: topPair.market,
    poly_pct: topPair.poly_pct, kalshi_pct: topPair.kalshi_pct, gap_pts: topPair.gap_pts,
    poly_vol: topPair.poly_vol, kalshi_vol: topPair.kalshi_vol,
    move_1h_pts: move1h, move_24h_pts: move24h,
  }, ev_kelly: evKelly, model: ASK_MODEL, abstained: false });
}

// ---------------------------------------------------------------------------
// HTTP entry point: API routes first, then the original proxy routes.
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    const isExplainPost = request.method === "POST" && url.pathname === "/api/explain";
    const isAskPost = request.method === "POST" && url.pathname === "/api/ask";
    if (request.method !== "GET" && !isExplainPost && !isAskPost) {
      return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
    }

    // --- New Step 1 API routes ---
    if (url.pathname === "/api/health") {
      let pairsLastRun = null, lastRunTs = null, dbOk = !!(env && env.DB);
      if (dbOk) {
        try {
          const latest = await loadLatestHunter(env);
          if (latest) { pairsLastRun = latest.pair_count; lastRunTs = latest.generated_at; }
        } catch (e) { dbOk = false; }
      }
      return jsonResponse({ ok: true, db: dbOk, pairs_last_run: pairsLastRun, last_run_ts: lastRunTs });
    }

    if (url.pathname === "/api/top-gaps") {
      try {
        const stored = await loadLatestHunter(env);
        if (stored) return jsonResponse(stored, 200, 60);
      } catch (e) {
        // Fall through to a live computation rather than failing the page.
      }
      // No stored run yet (or no DB bound): compute live on demand.
      try {
        const { pairs } = await fetchAllPairs();
        const hunter = rankHunter(pairs, new Map(), Date.now());
        hunter.source = "live";
        return jsonResponse(hunter, 200, 60);
      } catch (e) {
        return jsonResponse({ error: "Live computation failed", detail: e.message }, 502);
      }
    }

    if (url.pathname === "/api/history") {
      if (!env || !env.DB) return dbMissingResponse();
      const pairKey = url.searchParams.get("pair_key");
      if (!pairKey) return jsonResponse({ error: "pair_key query parameter is required" }, 400);
      let hours = parseInt(url.searchParams.get("hours") || "24", 10);
      if (isNaN(hours) || hours < 1) hours = 24;
      if (hours > 720) hours = 720;
      const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
      try {
        const res = await env.DB.prepare(
          "SELECT ts, poly_pct, kalshi_pct, gap_pts, poly_vol, kalshi_vol FROM snapshots WHERE pair_key = ? AND ts >= ? ORDER BY ts ASC"
        ).bind(pairKey, sinceIso).all();
        return jsonResponse({ pair_key: pairKey, hours, count: (res.results || []).length, snapshots: res.results || [] }, 200, 60);
      } catch (e) {
        return jsonResponse({ error: "History query failed", detail: e.message }, 500);
      }
    }

    if (url.pathname === "/api/explain") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
      }
      return handleExplain(request, env);
    }

    if (url.pathname === "/api/ask") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
      }
      return handleAsk(request, env);
    }

    // --- Original proxy routes, unchanged ---
    let upstream = null;
    if (url.pathname.startsWith(KALSHI_PREFIX)) {
      upstream = KALSHI_ORIGIN + url.pathname + url.search;
    } else if (url.pathname.startsWith(GAMMA_PREFIX)) {
      let gammaPath = url.pathname.slice(GAMMA_PREFIX.length);
      if (!gammaPath.startsWith("/")) gammaPath = "/" + gammaPath;
      upstream = GAMMA_ORIGIN + gammaPath + url.search;
    } else {
      return new Response("Not found", { status: 404, headers: CORS_HEADERS });
    }
    const upstreamResponse = await fetch(upstream, {
      headers: { "User-Agent": "kalshi-polymarket-monitor/1.0", Accept: "application/json" },
      cf: { cacheTtl: CACHE_TTL_SECONDS, cacheEverything: true },
    });
    const headers = new Headers(upstreamResponse.headers);
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Cache-Control", "public, max-age=" + CACHE_TTL_SECONDS);
    return new Response(upstreamResponse.body, { status: upstreamResponse.status, headers });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runHunterCron(env).catch(function (e) { console.log("hunter cron failed: " + e.message); }));
  },
};

// Named exports for Node testing only. Cloudflare uses the default export.
export { fetchAllPairs, rankHunter, runHunterCron, loadHistory24h, validateExplainInput, buildExplainPrompt, computeExplainFeatures, getExplainHistory, parseAskQuestion, calcEvKelly, findNamedPair, EXPLAIN_MODEL, ASK_MODEL };

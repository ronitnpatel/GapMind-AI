CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  pair_key TEXT NOT NULL,
  category TEXT NOT NULL,
  market TEXT NOT NULL,
  poly_pct REAL NOT NULL,
  kalshi_pct REAL NOT NULL,
  gap_pts REAL NOT NULL,
  poly_vol REAL,
  kalshi_vol REAL
);
CREATE TABLE IF NOT EXISTS hunter_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  run_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_pair_ts ON snapshots (pair_key, ts);
CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots (ts);
CREATE INDEX IF NOT EXISTS idx_hunter_runs_ts ON hunter_runs (ts);

/**
 * Run history for the Nine-Brain Agent Gym (Node runtime).
 *
 * Every completed evaluation is appended to a small JSON file so the promotion
 * gate can (a) compare the current run against a real baseline and (b) expose an
 * auditable list of past runs. The baseline is the best `evaluation_score` over
 * the recent window: a run that scores more than `REGRESSION_TOLERANCE` below
 * that baseline is a regression.
 */
import { readFileSync, writeFileSync, statSync } from "node:fs";

export const RUNS_FILE = process.env.AGENT_GYM_RUNS_FILE || "runs.json";
export const MAX_RUNS = 100;
export const REGRESSION_WINDOW = 10;
export const REGRESSION_TOLERANCE = 0.05;

export interface RunRecord {
  id?: string;
  ts?: string;
  runtime?: string;
  session_id?: string;
  goal?: string;
  model?: string;
  evaluation_score?: number | null;
  risk_score?: number;
  code_passed?: boolean;
  regression_passed?: boolean;
  baseline_score?: number | null;
  delta?: number | null;
  failure_type?: string;
  decision?: string;
  reasons?: string[];
}

// Read cache keyed by path -> {mtimeMs, size, runs}. The history is read
// several times per dashboard poll (/api/runs, /api/health, /api/metrics,
// /api/leaderboard); re-parsing the whole file each time is wasted work. The
// cache is invalidated whenever the file's mtime/size changes, and explicitly
// after a write, so an external edit or a `recordRun` is always picked up.
const LOAD_CACHE = new Map<string, { mtimeMs: number; size: number; runs: RunRecord[] }>();

/** Return the stored runs (oldest first); an empty list when absent/corrupt. */
export function loadRuns(path: string = RUNS_FILE): RunRecord[] {
  let st;
  try {
    st = statSync(path);
  } catch {
    LOAD_CACHE.delete(path);
    return [];
  }
  const hit = LOAD_CACHE.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.runs.slice();
  }
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    const runs = Array.isArray(data) ? (data as RunRecord[]) : [];
    LOAD_CACHE.set(path, { mtimeMs: st.mtimeMs, size: st.size, runs });
    return runs.slice();
  } catch {
    return [];
  }
}

/** Append one run record, trimming the history to `MAX_RUNS`. */
export function recordRun(record: RunRecord, path: string = RUNS_FILE): RunRecord {
  const runs = loadRuns(path);
  const stored: RunRecord = {
    ts: new Date().toISOString(),
    ...record,
  };
  stored.id = stored.id ?? `${stored.ts}-${runs.length + 1}`;
  runs.push(stored);
  try {
    writeFileSync(path, JSON.stringify(runs.slice(-MAX_RUNS), null, 2), "utf-8");
    LOAD_CACHE.delete(path);
  } catch {
    /* history is best-effort; never fail a run over it */
  }
  return stored;
}

/** Return up to `limit` runs, newest first. */
export function recentRuns(limit = 20, path: string = RUNS_FILE): RunRecord[] {
  return loadRuns(path).slice(-limit).reverse();
}

/** The score to beat: the best `evaluation_score` over the recent window. */
export function baselineScore(path: string = RUNS_FILE, window: number = REGRESSION_WINDOW): number | null {
  const scores = loadRuns(path)
    .slice(-window)
    .map((r) => r.evaluation_score)
    .filter((v): v is number => typeof v === "number");
  return scores.length ? Math.round(Math.max(...scores) * 1000) / 1000 : null;
}

export interface RunMetrics {
  runs: number;
  promoted: number;
  blocked: number;
  avg_score: number | null;
  baseline_score: number | null;
}

/** Aggregate counters for the Prometheus `/api/metrics` endpoint. */
export function metrics(path: string = RUNS_FILE): RunMetrics {
  const runs = loadRuns(path);
  const scores = runs.map((r) => r.evaluation_score).filter((v): v is number => typeof v === "number");
  const blocked = runs.filter((r) => r.decision === "BLOCK").length;
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    runs: runs.length,
    promoted: runs.length - blocked,
    blocked,
    avg_score: scores.length ? round3(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
    baseline_score: baselineScore(path),
  };
}

export interface LeaderboardRow {
  model: string;
  runs: number;
  promoted: number;
  blocked: number;
  avg_score: number | null;
  best_score: number | null;
  promote_rate: number | null;
}

/** Aggregate the run history by model, best `evaluation_score` first. */
export function leaderboard(path: string = RUNS_FILE): LeaderboardRow[] {
  const groups = new Map<string, { row: LeaderboardRow; scores: number[] }>();
  for (const r of loadRuns(path)) {
    const model = r.model || "unknown";
    let g = groups.get(model);
    if (!g) {
      g = {
        row: { model, runs: 0, promoted: 0, blocked: 0, avg_score: null, best_score: null, promote_rate: null },
        scores: [],
      };
      groups.set(model, g);
    }
    g.row.runs += 1;
    if (typeof r.evaluation_score === "number") g.scores.push(r.evaluation_score);
    if (r.decision === "BLOCK") g.row.blocked += 1;
    else g.row.promoted += 1;
  }
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  const rows = [...groups.values()].map(({ row, scores }) => {
    row.avg_score = scores.length ? round3(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
    row.best_score = scores.length ? round3(Math.max(...scores)) : null;
    row.promote_rate = row.runs ? round3(row.promoted / row.runs) : null;
    return row;
  });
  rows.sort((a, b) => (b.best_score ?? 0) - (a.best_score ?? 0));
  return rows;
}

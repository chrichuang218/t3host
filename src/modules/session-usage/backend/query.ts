// Strictly read-only aggregation of one thread's token usage from statev2.sqlite.
//
// Semantics follow T3 Code's own contract (TurnTokenUsage): `inputTokens` already includes cache
// reads and cache writes, and `outputTokens` already includes `reasoningTokens`. So
//   uncached input = input - cache read - cache write,  total = input + output,
//   cache hit rate = cache read / input.

import type { DatabaseSync } from "node:sqlite";
import { stateTables } from "../../../core/statedb";
import { normalizeProvider } from "../../skill-stats/shared/providers";
import { baseModelName } from "../shared/model-name";
import {
  addCost,
  addTokens,
  cacheHitRate,
  emptyCost,
  emptyTokens,
  mergeCost,
  turnCost,
} from "../shared/pricing";
import type {
  ContextUsage,
  ModelUsage,
  SegmentUsage,
  SessionUsage,
  SpeedSummary,
  TokenBreakdown,
  TurnSummary,
} from "../shared/types";
import { type PriceBook, resolveRates } from "./rates";
import { type Interval, OUTPUT_NODE_KINDS, outputRate, turnTiming, WAIT_NODE_KINDS } from "./speed";

export const THREADS = "orchestration_v2_projection_threads";
export const PROVIDER_THREADS = "orchestration_v2_projection_provider_threads";
export const RUNS = "orchestration_v2_projection_runs";
export const RUN_ATTEMPTS = "orchestration_v2_projection_run_attempts";
export const PROVIDER_TURNS = "orchestration_v2_projection_provider_turns";
export const NODES = "orchestration_v2_projection_nodes";

/** Tables session-usage needs (run attempts only refine model attribution; nodes only add speed). */
export const SESSION_USAGE_TABLES = [THREADS, PROVIDER_THREADS, RUNS, PROVIDER_TURNS] as const;

const LIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const LIVE_TURN = new Set(["pending", "running"]);

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const int = (v: unknown): number | null => {
  const n = typeof v === "bigint" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const nonNeg = (v: unknown): number => {
  const n = int(v);
  return n !== null && n > 0 ? n : 0;
};
function json<T = Record<string, unknown>>(v: unknown): T | null {
  if (typeof v !== "string" || !v) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

/** One turn's `turnTokenUsage` as a breakdown, or null when the engine reported nothing usable. */
export function turnTokens(usage: Record<string, unknown> | null): TokenBreakdown | null {
  if (!usage || usage.localCommand === true) return null;
  const has = (k: string) => int(usage[k]) !== null;
  if (!has("inputTokens") && !has("outputTokens")) return null;
  const cacheRead = nonNeg(usage.cachedInputTokens);
  const cacheWrite = nonNeg(usage.cacheCreationTokens);
  // Never below what the cache split proves was sent.
  const input = Math.max(nonNeg(usage.inputTokens), cacheRead + cacheWrite);
  const output = nonNeg(usage.outputTokens);
  const other = (usage.otherUsage ?? null) as Record<string, unknown> | null;
  return {
    input,
    uncachedInput: input - cacheRead - cacheWrite,
    cacheRead,
    cacheWrite,
    output,
    reasoning: Math.min(nonNeg(usage.reasoningTokens), output),
    total: input + output,
    otherInput: nonNeg(other?.inputTokens),
    otherOutput: nonNeg(other?.outputTokens),
  };
}

function contextOf(raw: unknown): ContextUsage | null {
  const c = (typeof raw === "string" ? json(raw) : raw) as Record<string, unknown> | null;
  const used = int(c?.usedTokens);
  if (used === null || used < 0) return null;
  const max = int(c?.maxTokens);
  return { usedTokens: used, maxTokens: max !== null && max > 0 ? max : null };
}

const ms = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? null : t;
};

interface TurnRow {
  id: string;
  canMeasure: boolean;
  providerThreadId: string;
  ordinal: number;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  model: string | null;
  tokens: TokenBreakdown | null;
  promptTokens: number | null;
  runOrdinal: number | null;
}

export function readThreadUsage(
  db: DatabaseSync,
  threadId: string,
  book: PriceBook,
  tables = stateTables(db),
): SessionUsage | null {
  const thread = db
    .prepare(
      `SELECT thread_id, title, active_provider_thread_id, deleted_at FROM ${THREADS} WHERE thread_id = ?`,
    )
    .get(threadId) as Row | undefined;
  if (!thread || thread.deleted_at) return null;

  // --- Provider threads (one per engine segment; subagents own theirs) ---
  const ptCols =
    "provider_thread_id, provider, owner_node_id, status, first_run_ordinal, last_run_ordinal, updated_at, json_extract(payload_json, '$.contextUsage') AS context_json";
  const providerThreads = new Map<string, Row>();
  for (const r of db
    .prepare(`SELECT ${ptCols} FROM ${PROVIDER_THREADS} WHERE thread_id = ?`)
    .all(threadId) as Row[]) {
    providerThreads.set(String(r.provider_thread_id), r);
  }

  // --- Runs: the requested model, and whether anything is still in flight ---
  const runs = db
    .prepare(
      `SELECT run_id, ordinal, provider, provider_thread_id, status, json_extract(payload_json, '$.modelSelection.model') AS model FROM ${RUNS} WHERE thread_id = ? ORDER BY ordinal`,
    )
    .all(threadId) as Row[];
  const runsById = new Map(runs.map((run) => [run.run_id, run]));
  const runModelByPt = new Map<string, string>();
  for (const r of runs) {
    const pt = str(r.provider_thread_id);
    const model = str(r.model);
    if (pt && model) runModelByPt.set(pt, model); // runs are ordered: the latest wins
  }

  // --- Provider turns, with their run's requested model when attempts are recorded ---
  const joinAttempts = tables.has(RUN_ATTEMPTS);
  const turnRows = db
    .prepare(
      `SELECT pt.provider_turn_id, pt.provider_thread_id, pt.ordinal, pt.status, pt.started_at, pt.completed_at,
        json_extract(pt.payload_json, '$.turnTokenUsage') AS usage_json,
        json_extract(pt.payload_json, '$.model') AS model,
        json_extract(pt.payload_json, '$.tokenUsage') AS context_json,
        ${joinAttempts ? "ra.run_id" : "NULL AS run_id"}
      FROM ${PROVIDER_TURNS} pt
      ${joinAttempts ? `LEFT JOIN ${RUN_ATTEMPTS} ra ON ra.attempt_id = pt.run_attempt_id` : ""}
      WHERE pt.thread_id = ?`,
    )
    .all(threadId) as Row[];

  // Subagent provider threads may not carry the app thread id: look them up by id.
  const missing = [...new Set(turnRows.map((r) => String(r.provider_thread_id)))].filter(
    (id) => !providerThreads.has(id),
  );
  if (missing.length) {
    const lookup = db.prepare(`SELECT ${ptCols} FROM ${PROVIDER_THREADS} WHERE provider_thread_id = ?`);
    for (const id of missing) {
      const r = lookup.get(id) as Row | undefined;
      if (r) providerThreads.set(id, r);
    }
  }

  // tokenUsage is a live context snapshot, often available before the first
  // turnTokenUsage. Only the latter can be accumulated or priced.
  const latestContext = new Map<string, { at: number; context: ContextUsage }>();
  const turns: TurnRow[] = turnRows.map((r) => {
    const pt = String(r.provider_thread_id);
    const run = runsById.get(r.run_id);
    const usage = json(r.usage_json);
    const snapshot = json(r.context_json);
    const context = contextOf(snapshot);
    if (context && run?.status !== "rolled_back" && usage?.localCommand !== true) {
      const at = ms(str(snapshot?.updatedAt)) ?? ms(str(r.completed_at)) ?? ms(str(r.started_at)) ?? 0;
      if (at >= (latestContext.get(pt)?.at ?? 0)) latestContext.set(pt, { at, context });
    }
    const reported = Array.isArray(usage?.models) ? str((usage.models as unknown[])[0]) : null;
    return {
      id: String(r.provider_turn_id),
      canMeasure:
        r.status === "completed" &&
        run?.status !== "rolled_back" &&
        (usage?.usageStatus == null || usage.usageStatus === "complete"),
      providerThreadId: pt,
      ordinal: int(r.ordinal) ?? 0,
      status: String(r.status ?? ""),
      startedAt: str(r.started_at),
      completedAt: str(r.completed_at),
      model: str(r.model) ?? reported ?? str(run?.model) ?? runModelByPt.get(pt) ?? null,
      tokens: turnTokens(usage),
      promptTokens: int(snapshot?.usedTokens),
      runOrdinal: int(run?.ordinal),
    };
  });
  const order = (t: TurnRow) => ms(t.startedAt) ?? ms(t.completedAt) ?? Number.MAX_SAFE_INTEGER;
  turns.sort(
    (a, b) => order(a) - order(b) || (a.runOrdinal ?? 0) - (b.runOrdinal ?? 0) || a.ordinal - b.ordinal,
  );

  // A retained turn can outlive its execution nodes. Missing timing evidence does not mean zero wait.
  const timings = tables.has(NODES) ? new Map<string, { waits: Interval[]; output: Interval[] }>() : null;
  if (timings) {
    const kinds = [...WAIT_NODE_KINDS, ...OUTPUT_NODE_KINDS];
    // The turn id comes from the payload: since 0.1.17 T3 Code leaves the provider_turn_id column NULL.
    const rows = db
      .prepare(
        `SELECT json_extract(payload_json, '$.providerTurnId') AS turn_id, kind, started_at, completed_at
        FROM ${NODES}
        WHERE thread_id = ? AND kind IN (${kinds.map(() => "?").join(", ")})
          AND started_at IS NOT NULL AND completed_at IS NOT NULL`,
      )
      .iterate(threadId, ...kinds);
    for (const r of rows) {
      const start = ms(str(r.started_at));
      const end = ms(str(r.completed_at));
      const id = str(r.turn_id);
      if (id === null || start === null || end === null || end <= start) continue;
      let nodes = timings.get(id);
      if (!nodes) {
        nodes = { waits: [], output: [] };
        timings.set(id, nodes);
      }
      const list = OUTPUT_NODE_KINDS.some((kind) => kind === r.kind) ? nodes.output : nodes.waits;
      list.push({ start, end });
    }
  }

  // --- Aggregate ---
  const providerOf = (pt: string) =>
    normalizeProvider(
      providerThreads.get(pt)?.provider ?? runs.find((r) => r.provider_thread_id === pt)?.provider,
    );
  const tokens = emptyTokens();
  const cost = emptyCost();
  const models = new Map<string, ModelUsage>();
  const segments = new Map<string, SegmentUsage>();
  const segmentOf = (pt: string): SegmentUsage => {
    let s = segments.get(pt);
    if (!s) {
      const row = providerThreads.get(pt);
      s = {
        providerThreadId: pt,
        provider: providerOf(pt),
        models: [],
        status: String(row?.status ?? ""),
        active: false,
        subagent: !!row?.owner_node_id,
        firstRunOrdinal: int(row?.first_run_ordinal),
        lastRunOrdinal: int(row?.last_run_ordinal),
        turns: 0,
        tokens: emptyTokens(),
        cost: emptyCost(),
        context: latestContext.get(pt)?.context ?? contextOf(row?.context_json),
      };
      segments.set(pt, s);
    }
    return s;
  };
  for (const id of providerThreads.keys()) if (providerThreads.get(id)?.owner_node_id == null) segmentOf(id);

  let turnsWithUsage = 0;
  let lastCacheHitRate: number | null = null;
  const speed = { turns: 0, output: 0, modelMs: 0, last: null as SpeedSummary["last"] };
  const modelSpeed = new Map<string, { output: number; modelMs: number }>();
  const summaries: TurnSummary[] = [];
  for (const t of turns) {
    const seg = segmentOf(t.providerThreadId);
    seg.turns += 1;
    const base = t.model ? baseModelName(t.model) : "";
    if (base && !seg.models.includes(base)) seg.models.push(base);
    let usd: number | null = null;
    if (t.tokens) {
      turnsWithUsage += 1;
      const priced = base ? resolveRates(book, t.model as string) : null;
      usd = priced ? turnCost(t.tokens, priced.rates, t.promptTokens) : null;
      addTokens(tokens, t.tokens);
      addCost(cost, usd);
      addTokens(seg.tokens, t.tokens);
      addCost(seg.cost, usd);
      const key = `${seg.provider}\0${base || "?"}`;
      let m = models.get(key);
      if (!m) {
        m = {
          provider: seg.provider,
          model: base || "",
          rawModels: [],
          turns: 0,
          tokens: emptyTokens(),
          cacheHitRate: null,
          cost: emptyCost(),
          priceSource: priced?.source ?? null,
          outputRate: null,
        };
        models.set(key, m);
      }
      m.turns += 1;
      if (t.model && !m.rawModels.includes(t.model)) m.rawModels.push(t.model);
      addTokens(m.tokens, t.tokens);
      addCost(m.cost, usd);
      if (t.tokens.input > 0) lastCacheHitRate = cacheHitRate(t.tokens);
    }
    const started = ms(t.startedAt);
    const completed = ms(t.completedAt);
    const nodes = t.canMeasure && !seg.subagent ? timings?.get(t.id) : null;
    const timing = nodes ? turnTiming(started, completed, nodes.waits, nodes.output) : null;
    const rate = t.tokens ? outputRate(t.tokens.output, timing) : null;
    if (rate !== null && timing && t.tokens) {
      speed.turns += 1;
      speed.output += t.tokens.output;
      speed.modelMs += timing.modelMs;
      speed.last = { rate, outputTokens: t.tokens.output, modelMs: timing.modelMs, wallMs: timing.wallMs };
      const key = `${seg.provider}\0${base || "?"}`;
      const m = modelSpeed.get(key) ?? { output: 0, modelMs: 0 };
      m.output += t.tokens.output;
      m.modelMs += timing.modelMs;
      modelSpeed.set(key, m);
    }
    summaries.push({
      provider: seg.provider,
      model: base || null,
      status: t.status,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      durationMs: started !== null && completed !== null && completed >= started ? completed - started : null,
      modelMs: timing?.modelMs ?? null,
      outputRate: rate,
      tokens: t.tokens,
      cacheHitRate: t.tokens ? cacheHitRate(t.tokens) : null,
      costUsd: usd,
    });
  }
  for (const [key, m] of models) {
    m.cacheHitRate = cacheHitRate(m.tokens);
    const s = modelSpeed.get(key);
    m.outputRate = s && s.modelMs > 0 ? s.output / (s.modelMs / 1000) : null;
  }

  // --- Active segment: T3's pointer, else the main segment that ran last ---
  const mainSegments = [...segments.values()].filter((s) => !s.subagent);
  const rank = (s: SegmentUsage) => s.lastRunOrdinal ?? s.firstRunOrdinal ?? -1;
  const activeId =
    str(thread.active_provider_thread_id) && segments.has(String(thread.active_provider_thread_id))
      ? String(thread.active_provider_thread_id)
      : mainSegments.slice().sort((a, b) => rank(b) - rank(a))[0]?.providerThreadId;
  const active = activeId ? segments.get(activeId) : undefined;
  if (active) active.active = true;
  const activeModel =
    [...turns].reverse().find((t) => t.providerThreadId === activeId && t.model)?.model ??
    (activeId ? runModelByPt.get(activeId) : undefined) ??
    null;

  const ordered = [...segments.values()].sort(
    (a, b) =>
      Number(a.subagent) - Number(b.subagent) ||
      (a.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER) - (b.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER),
  );
  // Subagents (any number of them) fold into one row per engine.
  const folded: SegmentUsage[] = [];
  for (const s of ordered) {
    const into = s.subagent ? folded.find((x) => x.subagent && x.provider === s.provider) : undefined;
    if (!into) {
      folded.push(s);
      continue;
    }
    into.turns += s.turns;
    addTokens(into.tokens, s.tokens);
    mergeCost(into.cost, s.cost);
    for (const m of s.models) if (!into.models.includes(m)) into.models.push(m);
  }

  const running =
    runs.some((r) => LIVE_RUN.has(String(r.status))) || turns.some((t) => LIVE_TURN.has(t.status));

  return {
    found: true,
    enabled: true,
    threadId,
    title: String(thread.title ?? ""),
    running,
    active: active
      ? {
          providerThreadId: active.providerThreadId,
          provider: active.provider,
          model: activeModel ? baseModelName(activeModel) : null,
          context: active.context,
        }
      : null,
    turns: turns.length,
    turnsWithUsage,
    tokens,
    cacheHitRate: cacheHitRate(tokens),
    cost,
    lastTurn: summaries.at(-1) ?? null,
    lastCacheHitRate,
    speed: timings
      ? {
          last: speed.last,
          average: speed.modelMs > 0 ? speed.output / (speed.modelMs / 1000) : null,
          measuredTurns: speed.turns,
        }
      : null,
    segments: folded.filter((s) => s.turns > 0 || s.active || s.context),
    models: [...models.values()].sort((a, b) => b.tokens.total - a.tokens.total),
    pricing: { t3Rates: !!book.t3Rates, t3RatesFetchedAt: book.t3Rates?.fetchedAt ?? null },
    generatedAt: new Date().toISOString(),
  };
}

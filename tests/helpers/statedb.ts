import { DatabaseSync } from "node:sqlite";

/** Creates an empty statev2.sqlite with the projection tables (and columns) T3Host reads. */
export function createMockStateDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, title TEXT, default_provider TEXT, created_at TEXT,
      active_provider_thread_id TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, provider TEXT, thread_id TEXT, owner_node_id TEXT,
      status TEXT, first_run_ordinal INTEGER, last_run_ordinal INTEGER, updated_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, provider_thread_id TEXT, type TEXT,
      updated_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT, provider_thread_id TEXT,
      status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, provider_thread_id TEXT, status TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY, thread_id TEXT, provider_thread_id TEXT, node_id TEXT,
      run_attempt_id TEXT, ordinal INTEGER, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_nodes (
      node_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, parent_node_id TEXT,
      root_node_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, provider_thread_id TEXT,
      provider_turn_id TEXT, runtime_request_id TEXT, checkpoint_scope_id TEXT, started_at TEXT,
      completed_at TEXT, payload_json TEXT NOT NULL
    );
  `);
  return db;
}

export interface MockTurn {
  providerThreadId: string;
  /** The run this turn belongs to (its model selection is the fallback model). */
  runId?: string;
  status?: string;
  startedAt?: string;
  completedAt?: string | null;
  model?: string;
  usage?: Record<string, unknown> | null;
  tokenUsage?: Record<string, unknown>;
  /** Execution nodes of the turn (tool runs, approvals...), as start/end offsets in seconds. */
  nodes?: { kind?: string; from: number; to: number | null }[];
}

let turnSeq = 0;

/** Inserts a thread with its engine segments, runs and provider turns. */
export function seedThreadUsage(
  db: DatabaseSync,
  {
    threadId,
    title = "Thread",
    activeProviderThreadId = null,
    providerThreads,
    runs = [],
    turns,
  }: {
    threadId: string;
    title?: string;
    activeProviderThreadId?: string | null;
    providerThreads: {
      id: string;
      provider: string;
      firstRun?: number | null;
      lastRun?: number | null;
      ownerNodeId?: string | null;
      threadId?: string | null;
      context?: { usedTokens: number; maxTokens?: number | null } | null;
    }[];
    runs?: {
      id: string;
      ordinal: number;
      providerThreadId: string;
      provider: string;
      model?: string;
      status?: string;
    }[];
    turns: MockTurn[];
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at, active_provider_thread_id) VALUES (?, ?, ?, ?, ?)",
  ).run(threadId, title, providerThreads[0]?.provider ?? "codex", now, activeProviderThreadId);
  const pt = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, provider, thread_id, owner_node_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const p of providerThreads) {
    pt.run(
      p.id,
      p.provider,
      p.threadId === undefined ? threadId : p.threadId,
      p.ownerNodeId ?? null,
      "idle",
      p.firstRun ?? null,
      p.lastRun ?? null,
      now,
      JSON.stringify({ id: p.id, contextUsage: p.context ?? null }),
    );
  }
  const run = db.prepare(
    "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const attempt = db.prepare(
    "INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, provider_thread_id, status, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const r of runs) {
    run.run(
      r.id,
      threadId,
      r.ordinal,
      r.provider,
      r.providerThreadId,
      r.status ?? "completed",
      now,
      JSON.stringify({ modelSelection: r.model ? { model: r.model } : null }),
    );
    attempt.run(`${r.id}-a1`, threadId, r.id, r.providerThreadId, "completed", "{}");
  }
  const turn = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // T3 Code keeps a node's provider ids only in its payload; their columns stay NULL.
  const node = db.prepare(
    "INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, root_node_id, kind, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const ordinals = new Map<string, number>();
  for (const t of turns) {
    const ordinal = (ordinals.get(t.providerThreadId) ?? 0) + 1;
    ordinals.set(t.providerThreadId, ordinal);
    turnSeq += 1;
    turn.run(
      `turn-${turnSeq}`,
      threadId,
      t.providerThreadId,
      `node-${turnSeq}`,
      t.runId ? `${t.runId}-a1` : null,
      ordinal,
      t.status ?? "completed",
      t.startedAt ?? null,
      t.completedAt ?? null,
      JSON.stringify({
        ...(t.model ? { model: t.model } : {}),
        ...(t.usage ? { turnTokenUsage: t.usage } : {}),
        ...(t.tokenUsage ? { tokenUsage: { updatedAt: now, ...t.tokenUsage } } : {}),
      }),
    );
    const base = Date.parse(t.startedAt ?? now);
    const offset = (s: number) => new Date(base + s * 1000).toISOString();
    for (const [i, n] of (t.nodes ?? []).entries()) {
      node.run(
        `node-${turnSeq}-${i}`,
        threadId,
        `node-${turnSeq}`,
        n.kind ?? "tool_call",
        n.to === null ? "running" : "completed",
        offset(n.from),
        n.to === null ? null : offset(n.to),
        JSON.stringify({ providerThreadId: t.providerThreadId, providerTurnId: `turn-${turnSeq}` }),
      );
    }
  }
}

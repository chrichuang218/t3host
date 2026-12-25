import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionUsageModule, getThreadUsage } from "../../src/modules/session-usage/backend";
import { parseRateDocument } from "../../src/modules/session-usage/backend/rates";
import { coveredMs, outputRate, turnTiming } from "../../src/modules/session-usage/backend/speed";
import { baseModelName, modelKeys } from "../../src/modules/session-usage/shared/model-name";
import type { SessionUsage, SessionUsageResult } from "../../src/modules/session-usage/shared/types";
import type { ModuleContext } from "../../src/modules/types";
import { createMockStateDb, seedThreadUsage } from "../helpers/statedb";

let dir: string;
let ctx: ModuleContext;
let dbPath: string;

const usage = (input: number, cached: number, output: number, extra: Record<string, unknown> = {}) => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  ...extra,
});
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
const found = (r: SessionUsageResult): SessionUsage => {
  if (!r.found) throw new Error(`not found: ${r.reason}`);
  return r;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-session-usage-"));
  dbPath = path.join(dir, "userdata", "statev2.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  ctx = { dataDir: path.join(dir, "t3host"), dbPath, log: () => {} };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A thread handed from Antigravity to Claude to Codex (the shape seen on a real T3 Code 0.1.15). */
function seedHandoff() {
  const db = createMockStateDb(dbPath);
  seedThreadUsage(db, {
    threadId: "th-1",
    title: "Handoff",
    activeProviderThreadId: "pt-codex",
    providerThreads: [
      {
        id: "pt-agy",
        provider: "antigravity",
        firstRun: 1,
        lastRun: 2,
        context: { usedTokens: 234_888, maxTokens: 1_048_576 },
      },
      { id: "pt-claude", provider: "claudeAgent", firstRun: 3, lastRun: 3, context: null },
      {
        id: "pt-codex",
        provider: "codex",
        firstRun: 4,
        lastRun: 4,
        context: { usedTokens: 40_224, maxTokens: 828_400 },
      },
    ],
    runs: [
      { id: "r1", ordinal: 1, providerThreadId: "pt-agy", provider: "antigravity", model: "gemini-4-neon" },
      { id: "r2", ordinal: 2, providerThreadId: "pt-agy", provider: "antigravity", model: "gemini-4-neon" },
      { id: "r3", ordinal: 3, providerThreadId: "pt-claude", provider: "claudeAgent", model: "glm-5.4[1m]" },
      { id: "r4", ordinal: 4, providerThreadId: "pt-codex", provider: "codex", model: "gpt-6.2-sol" },
    ],
    turns: [
      // The turn's own model wins; the thinking level is not part of the price key.
      {
        providerThreadId: "pt-agy",
        runId: "r1",
        startedAt: at(0),
        completedAt: at(1),
        model: "gemini-4-neon-xhigh",
        usage: usage(10_000, 8_000, 500, { reasoningTokens: 200 }),
        nodes: [{ kind: "assistant_message", from: 30, to: 60 }],
      },
      // No turn model: the engine-reported model list, then the run's selection.
      {
        providerThreadId: "pt-agy",
        runId: "r2",
        startedAt: at(2),
        completedAt: at(4),
        usage: usage(20_000, 18_000, 1_000, { models: ["gemini-4-neon"] }),
        tokenUsage: { usedTokens: 234_888 },
        nodes: [{ kind: "reasoning", from: 10, to: 25 }],
      },
      // Claude: input already includes the cache write (T3's TurnTokenUsage contract).
      {
        providerThreadId: "pt-claude",
        runId: "r3",
        startedAt: at(5),
        completedAt: at(6),
        usage: usage(5_000, 1_000, 300, { cacheCreationTokens: 3_000 }),
        nodes: [{ kind: "assistant_message", from: 20, to: 60 }],
      },
      {
        providerThreadId: "pt-codex",
        runId: "r4",
        startedAt: at(7),
        completedAt: at(9),
        model: "gpt-6.2-sol",
        usage: usage(40_000, 30_000, 2_000),
        // 120 s in all. Tools and an approval cover 85 s (overlaps once); a background command
        // that outlives the turn and an unfinished node are not waits.
        nodes: [
          { from: 10, to: 60 },
          { from: 30, to: 45 },
          { kind: "approval_request", from: 70, to: 105 },
          { from: 20, to: 200 },
          { from: 110, to: null },
          { kind: "subagent", from: 0, to: 100 },
        ],
      },
    ],
  });
  db.close();
}

function writeT3Prices() {
  const stateDir = path.dirname(dbPath);
  fs.writeFileSync(
    path.join(stateDir, "usage-model-rates.json"),
    JSON.stringify({
      fetchedAtMs: Date.UTC(2026, 11, 1),
      document: {
        "gemini/gemini-4-neon": {
          input_cost_per_token: 2e-6,
          output_cost_per_token: 12e-6,
          cache_read_input_token_cost: 0.2e-6,
          input_cost_per_token_above_200k_tokens: 4e-6,
          output_cost_per_token_above_200k_tokens: 18e-6,
          cache_read_input_token_cost_above_200k_tokens: 0.4e-6,
        },
        "vertex_ai/gemini-4-neon": { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
        "gpt-6.2-sol": {
          input_cost_per_token: 1e-6,
          output_cost_per_token: 8e-6,
          cache_read_input_token_cost: 0.1e-6,
        },
        "no-output-rate": { input_cost_per_token: 1e-6 },
      },
    }),
  );
}

describe("model names", () => {
  it("drops the context variant, then the thinking level", () => {
    expect(modelKeys("GLM-5.4[1m]")).toEqual(["glm-5.4[1m]", "glm-5.4"]);
    expect(modelKeys("gemini-4-neon-xhigh")).toEqual(["gemini-4-neon-xhigh", "gemini-4-neon"]);
    expect(baseModelName("glm-5.3-flash[1m]")).toBe("glm-5.3-flash");
    expect(baseModelName("claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  it("parses LiteLLM-style rates: makers' prefixes price bare names, incomplete rows are dropped", () => {
    const table = parseRateDocument({
      "vertex_ai/m": { input_cost_per_token: 9, output_cost_per_token: 9 },
      "gemini/m": { input_cost_per_token: 1, output_cost_per_token: 2 },
      half: { input_cost_per_token: 1 },
    });
    expect(table.get("m")?.input).toBe(1);
    expect(table.get("m")?.cacheRead).toBe(1);
    expect(table.has("half")).toBe(false);
  });
});

describe("session usage", () => {
  it("displays first-turn context before there is any billable usage", async () => {
    const { capsuleParts } = await import("../../src/renderer/boot/session-usage");
    const db = createMockStateDb(dbPath);
    seedThreadUsage(db, {
      threadId: "first",
      activeProviderThreadId: "main",
      providerThreads: [{ id: "main", provider: "codex", context: null }],
      turns: [
        {
          providerThreadId: "main",
          status: "running",
          startedAt: at(0),
          tokenUsage: {
            usedTokens: 156_588,
            maxTokens: 828_400,
            inputTokens: 156_549,
            cachedInputTokens: 156_416,
            outputTokens: 39,
            updatedAt: at(1),
          },
        },
      ],
    });
    db.close();
    const r = found(getThreadUsage(ctx, "first"));
    expect(r.active?.context).toEqual({ usedTokens: 156_588, maxTokens: 828_400 });
    expect(r.segments[0].context).toEqual(r.active?.context);
    expect(capsuleParts(r, (_zh, en) => en).map((p) => p.label)).toEqual(["Context 19% (157k / 828k)"]);
    expect(r.running).toBe(true);
    expect(r.turnsWithUsage).toBe(0);
    expect(r.lastTurn?.tokens).toBeNull();
    expect(r.tokens.total).toBe(0);
    expect(r.lastCacheHitRate).toBeNull();
    expect(r.cost.usd).toBeNull();
  });

  it("selects the newest retained context per provider without mixing subagents or rolled-back runs", () => {
    const db = createMockStateDb(dbPath);
    seedThreadUsage(db, {
      threadId: "multi",
      activeProviderThreadId: "main",
      providerThreads: [
        { id: "main", provider: "codex", context: { usedTokens: 100, maxTokens: 1000 } },
        { id: "child", provider: "codex", ownerNodeId: "node-x" },
      ],
      runs: [
        { id: "discarded", ordinal: 3, providerThreadId: "main", provider: "codex", status: "rolled_back" },
      ],
      turns: [
        {
          providerThreadId: "main",
          startedAt: at(0),
          tokenUsage: { usedTokens: 250, maxTokens: 1000, updatedAt: at(5) },
          usage: usage(500, 200, 50),
        },
        {
          providerThreadId: "main",
          startedAt: at(1),
          tokenUsage: { usedTokens: 150, maxTokens: 1000, updatedAt: at(2) },
        },
        { providerThreadId: "child", startedAt: at(2), tokenUsage: { usedTokens: 500, updatedAt: at(6) } },
        {
          providerThreadId: "main",
          runId: "discarded",
          startedAt: at(3),
          tokenUsage: { usedTokens: 900, updatedAt: at(7) },
        },
      ],
    });
    db.close();
    const r = found(getThreadUsage(ctx, "multi"));
    expect(r.active?.context).toEqual({ usedTokens: 250, maxTokens: 1000 });
    expect(r.segments.find((s) => s.subagent)?.context).toEqual({ usedTokens: 500, maxTokens: null });
    expect(r.tokens.total).toBe(550);
  });

  it("aggregates a cross-engine thread in T3 Code's own token terms", () => {
    seedHandoff();
    const r = found(getThreadUsage(ctx, "th-1"));
    expect(r.turns).toBe(4);
    expect(r.turnsWithUsage).toBe(4);
    expect(r.tokens).toMatchObject({
      input: 75_000,
      cacheRead: 57_000,
      cacheWrite: 3_000,
      uncachedInput: 15_000,
      output: 3_800,
      reasoning: 200,
      total: 78_800,
    });
    expect(r.cacheHitRate).toBeCloseTo(57_000 / 75_000);
    expect(r.lastCacheHitRate).toBeCloseTo(0.75);
    expect(r.lastTurn).toMatchObject({ provider: "codex", model: "gpt-6.2-sol", durationMs: 120_000 });
    expect(r.running).toBe(false);

    // The active segment's context, kept apart from the thread's cumulative totals.
    expect(r.active).toEqual({
      providerThreadId: "pt-codex",
      provider: "codex",
      model: "gpt-6.2-sol",
      context: { usedTokens: 40_224, maxTokens: 828_400 },
    });
    expect(
      r.segments.map((s) => [s.provider, s.models, s.turns, s.active, s.context?.usedTokens ?? null]),
    ).toEqual([
      ["antigravity", ["gemini-4-neon"], 2, false, 234_888],
      ["claude", ["glm-5.4"], 1, false, null],
      ["codex", ["gpt-6.2-sol"], 1, true, 40_224],
    ]);
    expect(r.models.map((m) => [m.provider, m.model, m.turns, m.rawModels])).toEqual([
      ["codex", "gpt-6.2-sol", 1, ["gpt-6.2-sol"]],
      ["antigravity", "gemini-4-neon", 2, ["gemini-4-neon-xhigh", "gemini-4-neon"]],
      ["claude", "glm-5.4", 1, ["glm-5.4[1m]"]],
    ]);
  });

  it("measures output speed over model time: tools and waits out, background runs ignored", () => {
    seedHandoff();
    const r = found(getThreadUsage(ctx, "th-1"));
    expect(r.speed?.last).toEqual({
      rate: 2_000 / 35,
      outputTokens: 2_000,
      modelMs: 35_000,
      wallMs: 120_000,
    });
    expect(r.lastTurn).toMatchObject({ modelMs: 35_000, outputRate: 2_000 / 35 });
    // Summed tokens over summed model time, not a mean of per-turn rates.
    expect(r.speed?.measuredTurns).toBe(4);
    expect(r.speed?.average).toBeCloseTo(3_800 / 275);
    expect(Object.fromEntries(r.models.map((m) => [m.model, m.outputRate]))).toEqual({
      "gpt-6.2-sol": 2_000 / 35,
      "gemini-4-neon": 1_500 / 180,
      "glm-5.4": 5,
    });
  });

  it("links nodes to turns by payload, whether or not T3 Code filled the provider_turn_id column", () => {
    seedHandoff();
    const db = new DatabaseSync(dbPath);
    const filled = "SELECT count(provider_turn_id) AS n FROM orchestration_v2_projection_nodes";
    // T3 Code 0.1.17 and later: the column stays NULL.
    expect(db.prepare(filled).get()).toEqual({ n: 0 });
    const current = found(getThreadUsage(ctx, "th-1")).speed;
    expect(current?.last?.rate).toBe(2_000 / 35);
    // Earlier versions wrote the id to both places.
    db.exec(
      "UPDATE orchestration_v2_projection_nodes SET provider_turn_id = json_extract(payload_json, '$.providerTurnId')",
    );
    expect(db.prepare(filled).get()).not.toEqual({ n: 0 });
    db.close();
    expect(found(getThreadUsage(ctx, "th-1")).speed).toEqual(current);
  });

  it("skips missing time evidence and does not deduct parallel tools as blocking time", () => {
    const db = createMockStateDb(dbPath);
    seedThreadUsage(db, {
      threadId: "parallel",
      providerThreads: [{ id: "pt", provider: "codex" }],
      runs: [{ id: "discard", ordinal: 4, providerThreadId: "pt", provider: "codex", status: "rolled_back" }],
      turns: [
        {
          providerThreadId: "pt",
          startedAt: at(0),
          completedAt: at(1),
          usage: usage(1000, 500, 900),
          nodes: [
            { from: 2, to: 58 },
            { from: 5, to: 20 },
            { kind: "reasoning", from: 20, to: 25 },
            { kind: "assistant_message", from: 45, to: 55 },
          ],
        },
        { providerThreadId: "pt", startedAt: at(1), completedAt: at(2), usage: usage(1000, 500, 2000) },
        {
          providerThreadId: "pt",
          startedAt: at(2),
          completedAt: at(3),
          usage: usage(1000, 500, 3000, { usageStatus: "partial" }),
          nodes: [{ from: 2, to: 10 }],
        },
        {
          providerThreadId: "pt",
          runId: "discard",
          startedAt: at(3),
          completedAt: at(4),
          usage: usage(1000, 500, 4000),
          nodes: [{ from: 2, to: 10 }],
        },
      ],
    });
    db.close();
    const r = found(getThreadUsage(ctx, "parallel"));
    expect(r.speed).toEqual({
      measuredTurns: 1,
      average: 20,
      last: { rate: 20, outputTokens: 900, modelMs: 45_000, wallMs: 60_000 },
    });
    expect(r.lastTurn?.outputRate).toBeNull();
  });

  it("leaves speed unknown rather than counting tool time when T3 Code records no nodes", () => {
    seedHandoff();
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TABLE orchestration_v2_projection_nodes");
    db.close();
    const r = found(getThreadUsage(ctx, "th-1"));
    expect(r.speed).toBeNull();
    expect(r.lastTurn).toMatchObject({ modelMs: null, outputRate: null });
    expect(r.models.every((m) => m.outputRate === null)).toBe(true);
  });

  it("never invents a cost: no price table leaves every model unpriced", () => {
    seedHandoff();
    const r = found(getThreadUsage(ctx, "th-1"));
    expect(r.cost).toEqual({ usd: null, pricedTurns: 0, unpricedTurns: 4 });
    expect(r.models.every((m) => m.cost.usd === null && m.priceSource === null)).toBe(true);
    expect(r.pricing).toEqual({ t3Rates: false, t3RatesFetchedAt: null });
  });

  it("prices with T3 Code's own rate table, long-context tier included", () => {
    seedHandoff();
    writeT3Prices();
    const r = found(getThreadUsage(ctx, "th-1"));
    const gemini = r.models.find((m) => m.model === "gemini-4-neon");
    // Turn 1 at base rates; turn 2's 234,888-token prompt bills at the >200k tier.
    const t1 = 2_000 * 2e-6 + 8_000 * 0.2e-6 + 500 * 12e-6;
    const t2 = 2_000 * 4e-6 + 18_000 * 0.4e-6 + 1_000 * 18e-6;
    expect(gemini?.cost.usd).toBeCloseTo(t1 + t2, 10);
    expect(gemini?.priceSource).toBe("t3-rates");
    const codex = 10_000 * 1e-6 + 30_000 * 0.1e-6 + 2_000 * 8e-6;
    expect(r.cost.usd).toBeCloseTo(t1 + t2 + codex, 10);
    expect(r.cost).toMatchObject({ pricedTurns: 3, unpricedTurns: 1 });
    expect(r.models.find((m) => m.model === "glm-5.4")?.cost.usd).toBeNull();
    expect(r.pricing.t3Rates).toBe(true);
  });

  it("prefers your T3Host price, then your T3 Code override, over T3's table", async () => {
    seedHandoff();
    writeT3Prices();
    fs.writeFileSync(
      path.join(path.dirname(dbPath), "settings.json"),
      JSON.stringify({
        usagePriceOverrides: {
          "glm-5.4": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 4 },
          "gpt-6.2-sol": { inputCostPerMillionTokens: 100, outputCostPerMillionTokens: 100 },
        },
      }),
    );
    const mod = createSessionUsageModule();
    await mod.methods.setPrice.handler(
      { model: "gpt-6.2-sol-high", price: { input: 2, output: 10, cacheRead: 0.5 } },
      ctx,
    );

    const r = found(getThreadUsage(ctx, "th-1"));
    const glm = r.models.find((m) => m.model === "glm-5.4");
    // Unset cache rates fall back to the input rate.
    expect(glm?.cost.usd).toBeCloseTo((1_000 + 1_000 + 3_000) * 1e-6 + 300 * 4e-6, 10);
    expect(glm?.priceSource).toBe("t3-override");
    const sol = r.models.find((m) => m.model === "gpt-6.2-sol");
    expect(sol?.priceSource).toBe("custom");
    expect(sol?.cost.usd).toBeCloseTo(10_000 * 2e-6 + 30_000 * 0.5e-6 + 2_000 * 10e-6, 10);
    expect(r.cost.unpricedTurns).toBe(0);

    const info = (await mod.methods.getSettings.handler({}, ctx)) as { custom: Record<string, unknown> };
    // Stored under the base name, shared by every thinking level.
    expect(Object.keys(info.custom)).toEqual(["gpt-6.2-sol"]);
    await mod.methods.setPrice.handler({ model: "gpt-6.2-sol", price: null }, ctx);
    expect(
      found(getThreadUsage(ctx, "th-1")).models.find((m) => m.model === "gpt-6.2-sol")?.priceSource,
    ).toBe("t3-override");
    await expect(
      mod.methods.setPrice.handler({ model: "x", price: { input: -1, output: 1 } }, ctx),
    ).rejects.toThrow();
    await expect(
      mod.methods.setPrice.handler({ model: "", price: { input: 1, output: 1 } }, ctx),
    ).rejects.toThrow();
  });

  it("reports a running turn, honest gaps, and subagents apart from the engine segments", () => {
    const db = createMockStateDb(dbPath);
    seedThreadUsage(db, {
      threadId: "th-2",
      providerThreads: [
        { id: "pt-main", provider: "claudeAgent", firstRun: 1, lastRun: 2, context: null },
        { id: "pt-sub", provider: "codex", ownerNodeId: "node-x", threadId: null },
      ],
      runs: [
        {
          id: "r1",
          ordinal: 1,
          providerThreadId: "pt-main",
          provider: "claudeAgent",
          model: "claude-opus-5-5",
        },
        {
          id: "r2",
          ordinal: 2,
          providerThreadId: "pt-main",
          provider: "claudeAgent",
          model: "claude-opus-5-5",
          status: "running",
        },
      ],
      turns: [
        {
          providerThreadId: "pt-main",
          runId: "r1",
          startedAt: at(0),
          completedAt: at(1),
          usage: usage(1_000, 900, 10, { otherUsage: { inputTokens: 50, outputTokens: 5 } }),
          nodes: [{ kind: "assistant_message", from: 10, to: 20 }],
        },
        {
          providerThreadId: "pt-sub",
          startedAt: at(1),
          completedAt: at(2),
          model: "gpt-6.2-astra",
          usage: usage(300, 0, 30),
          nodes: [{ kind: "assistant_message", from: 10, to: 20 }],
        },
        {
          providerThreadId: "pt-main",
          runId: "r1",
          startedAt: at(2),
          completedAt: at(3),
          usage: { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
        },
        {
          providerThreadId: "pt-main",
          runId: "r1",
          startedAt: at(3),
          completedAt: at(3),
          usage: usage(9, 0, 9, { localCommand: true }),
        },
        { providerThreadId: "pt-main", runId: "r2", startedAt: at(4), status: "running", completedAt: null },
      ],
    });
    db.close();
    const r = found(getThreadUsage(ctx, "th-2"));
    expect(r.running).toBe(true);
    expect(r.turns).toBe(5);
    expect(r.turnsWithUsage).toBe(2);
    expect(r.active?.context).toBeNull();
    expect(r.lastTurn).toMatchObject({ status: "running", durationMs: null, tokens: null });
    expect(r.lastCacheHitRate).toBe(0);
    expect(r.tokens).toMatchObject({
      input: 1_300,
      output: 40,
      total: 1_340,
      otherInput: 50,
      otherOutput: 5,
    });
    expect(r.segments.map((s) => [s.provider, s.subagent, s.turns])).toEqual([
      ["claude", false, 4],
      ["codex", true, 1],
    ]);
    // Only the main agent's completed turn with output: not the subagent, the running turn,
    // the turn without usage or the local command.
    expect(r.speed?.measuredTurns).toBe(1);
    expect(r.speed?.last?.outputTokens).toBe(10);
  });

  it("stays quiet for unknown threads, missing tables and a disabled capsule", async () => {
    seedHandoff();
    expect(getThreadUsage(ctx, "nope")).toMatchObject({ found: false, reason: "not-found" });
    expect(getThreadUsage(ctx, "bad id/../x")).toMatchObject({ found: false, reason: "no-thread" });
    expect(getThreadUsage({ ...ctx, dbPath: path.join(dir, "missing.sqlite") }, "th-1")).toMatchObject({
      found: false,
      reason: "no-db",
    });
    const mod = createSessionUsageModule();
    await mod.methods.setCapsule.handler({ enabled: false }, ctx);
    expect(getThreadUsage(ctx, "th-1")).toEqual({
      found: false,
      enabled: false,
      threadId: null,
      reason: "disabled",
    });
    await mod.methods.setCapsule.handler({ enabled: true }, ctx);
    expect(getThreadUsage(ctx, "th-1").found).toBe(true);

    const legacy = path.join(dir, "legacy.sqlite");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(legacy);
    db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT)");
    db.close();
    expect(getThreadUsage({ ...ctx, dbPath: legacy }, "th-1")).toMatchObject({
      found: false,
      reason: "schema",
    });
  });

  it("accepts percent-encoded delegated and MCP thread IDs from T3 Code", () => {
    const delegatedId = "thread:delegated-task:command%3Amcp%3Ad177e6c9%3Adelegate-task%3Ab3ca8ec5";
    const db = createMockStateDb(dbPath);
    seedThreadUsage(db, {
      threadId: delegatedId,
      title: "Delegated Claude task",
      activeProviderThreadId: "pt-1",
      providerThreads: [{ id: "pt-1", provider: "claudeAgent", firstRun: 1, lastRun: 1, context: null }],
      runs: [
        { id: "r1", ordinal: 1, providerThreadId: "pt-1", provider: "claudeAgent", model: "glm-5.3-flash" },
      ],
      turns: [
        {
          providerThreadId: "pt-1",
          runId: "r1",
          startedAt: at(0),
          completedAt: at(1),
          model: "glm-5.3-flash",
          usage: usage(51_584, 1_984, 4_075),
        },
      ],
    });
    db.close();
    const res = found(getThreadUsage(ctx, delegatedId));
    expect(res.threadId).toBe(delegatedId);
    expect(res.tokens).toMatchObject({ input: 51_584, cacheRead: 1_984, output: 4_075, total: 55_659 });
  });
});

describe("composer capsule", () => {
  const en = (_zh: string, english: string) => english;

  it("reads the thread from T3 Code's hash route", async () => {
    const { routeThreadId } = await import("../../src/renderer/boot/session-usage");
    expect(routeThreadId("#/env-1/thread-9")).toBe("thread-9");
    expect(routeThreadId("#/env-1/thread%2D9?x=1")).toBe("thread-9");
    expect(routeThreadId("#/settings")).toBeNull();
    expect(routeThreadId("")).toBeNull();
  });

  it("shows only what is known, and a cost floor when a model is unpriced", async () => {
    const { capsuleParts } = await import("../../src/renderer/boot/session-usage");
    seedHandoff();
    writeT3Prices();
    const r = found(getThreadUsage(ctx, "th-1"));
    const parts = capsuleParts(r, en);
    expect(parts.map((p) => p.key)).toEqual(["ctx", "tps", "cost", "ch"]);
    expect(parts.map((p) => p.label)).toEqual([
      "Context 5% (40k / 828k)",
      "Estimated output speed 57 tok/s (last measured turn)",
      expect.stringMatching(/^Est\. cost \$0\.\d\d\+ \(some models unpriced\)$/),
      "Last cache hit 75%",
    ]);
    // When space runs out the cache hit goes first, then speed, then cost; context stays last.
    expect(Object.fromEntries(parts.map((p) => [p.key, p.priority]))).toEqual({
      ctx: 0,
      cost: 1,
      tps: 2,
      ch: 3,
    });

    const bare = {
      ...r,
      active: null,
      speed: null,
      lastCacheHitRate: null,
      cost: { usd: null, pricedTurns: 0, unpricedTurns: 4 },
    };
    expect(capsuleParts(bare, en).map((p) => [p.key, p.label])).toEqual([["tok", "79k tokens in total"]]);
    expect(capsuleParts({ ...bare, turnsWithUsage: 0 }, en)).toEqual([]);
  });
});

describe("output speed", () => {
  it("counts overlapping waits once and clips them to the turn", () => {
    expect(coveredMs([], 0, 10)).toBe(0);
    expect(
      coveredMs(
        [
          { start: 2, end: 5 },
          { start: 4, end: 7 },
          { start: 9, end: 20 },
          { start: -5, end: 1 },
        ],
        0,
        10,
      ),
    ).toBe(1 + 5 + 1);
  });

  it("ignores tools that outlive the turn: the model kept working beside them", () => {
    expect(turnTiming(0, 10_000, [{ start: 1_000, end: 4_000 }])).toEqual({
      wallMs: 10_000,
      waitMs: 3_000,
      modelMs: 7_000,
    });
    expect(turnTiming(0, 10_000, [{ start: 1_000, end: 60_000 }])?.modelMs).toBe(10_000);
    expect(turnTiming(0, 10_000, [{ start: 9_000, end: 10_500 }])?.waitMs).toBe(1_000);
    expect(turnTiming(null, 10_000, [])).toBeNull();
    expect(turnTiming(10_000, 10_000, [])).toBeNull();
  });

  it("refuses rates it cannot stand behind", () => {
    const timing = (modelMs: number) => ({ wallMs: modelMs, waitMs: 0, modelMs });
    expect(outputRate(500, timing(10_000))).toBe(50);
    expect(outputRate(500, timing(999))).toBeNull();
    expect(outputRate(0, timing(10_000))).toBeNull();
    expect(outputRate(60_000, timing(10_000))).toBeNull();
    expect(outputRate(500, null)).toBeNull();
  });
});

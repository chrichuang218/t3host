// Types shared by the session-usage backend, the boot-script capsule and the React popover.

/** Token counts in T3 Code's own terms: input includes cache reads and writes, output includes reasoning. */
export interface TokenBreakdown {
  input: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Subset of `output`. */
  reasoning: number;
  /** input + output, as T3 Code's usage page counts it. */
  total: number;
  /** Engine-ledger counts beyond the main agent (native subagents, compaction). Not in `total`. */
  otherInput: number;
  otherOutput: number;
}

/** USD per million tokens. Missing cache rates fall back to the input rate. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Where a model's price came from, in precedence order. */
export type PriceSource = "custom" | "t3-override" | "t3-rates";

export interface CostSummary {
  /** Sum over priced turns; null when no turn could be priced. */
  usd: number | null;
  pricedTurns: number;
  /** Turns with token usage but no price for their model. */
  unpricedTurns: number;
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number | null;
}

export interface ModelUsage {
  provider: string;
  /** Normalized name (thinking level and context-size suffixes removed): the price key. */
  model: string;
  /** Names the engine reported, as recorded. */
  rawModels: string[];
  turns: number;
  tokens: TokenBreakdown;
  cacheHitRate: number | null;
  cost: CostSummary;
  priceSource: PriceSource | null;
  /** Output tokens per second of model time over this model's measured turns. */
  outputRate: number | null;
}

export interface SegmentUsage {
  providerThreadId: string;
  provider: string;
  models: string[];
  status: string;
  active: boolean;
  /** Owned by a T3 Code subagent node rather than the thread itself. */
  subagent: boolean;
  firstRunOrdinal: number | null;
  lastRunOrdinal: number | null;
  turns: number;
  tokens: TokenBreakdown;
  cost: CostSummary;
  context: ContextUsage | null;
}

export interface TurnSummary {
  provider: string;
  model: string | null;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  /** Wall clock from start to completion, tool calls included. Null while running. */
  durationMs: number | null;
  /** durationMs minus tool runs and waits; null when T3 Code does not record node timings. */
  modelMs: number | null;
  /** Output tokens per second of model time; null when not measurable. */
  outputRate: number | null;
  tokens: TokenBreakdown | null;
  cacheHitRate: number | null;
  costUsd: number | null;
}

/**
 * Estimated output per second after subtracting recorded blocking waits. Includes first-token
 * latency and reasoning. Only completed main-agent turns with at least one second of model time.
 */
export interface SpeedSummary {
  /** The latest measured turn. */
  last: { rate: number; outputTokens: number; modelMs: number; wallMs: number } | null;
  /** Sum of output tokens over sum of model time, across measured turns. */
  average: number | null;
  measuredTurns: number;
}

export interface SessionUsage {
  found: true;
  enabled: true;
  threadId: string;
  title: string;
  running: boolean;
  active: {
    providerThreadId: string;
    provider: string;
    model: string | null;
    context: ContextUsage | null;
  } | null;
  turns: number;
  turnsWithUsage: number;
  tokens: TokenBreakdown;
  cacheHitRate: number | null;
  cost: CostSummary;
  /** The latest turn, running or not. */
  lastTurn: TurnSummary | null;
  /** Cache hit rate of the latest turn that reported input tokens. */
  lastCacheHitRate: number | null;
  /** Null when this T3 Code version does not record node timings. */
  speed: SpeedSummary | null;
  segments: SegmentUsage[];
  models: ModelUsage[];
  pricing: { t3Rates: boolean; t3RatesFetchedAt: string | null };
  generatedAt: string;
}

export type SessionUsageMiss = {
  found: false;
  enabled: boolean;
  threadId: string | null;
  reason: "disabled" | "no-thread" | "no-db" | "not-found" | "schema";
};

export type SessionUsageResult = SessionUsage | SessionUsageMiss;

export interface SessionUsageSettings {
  capsule: boolean;
  prices: Record<string, ModelPrice>;
}

export interface PricingInfo {
  custom: Record<string, ModelPrice>;
  /** `usagePriceOverrides` from T3 Code's own settings (read-only here). */
  t3Overrides: Record<string, ModelPrice>;
  t3Rates: { available: boolean; fetchedAt: string | null; models: number };
}

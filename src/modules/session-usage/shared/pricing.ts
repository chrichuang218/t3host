// Turns token usage into an estimated cost. Pure: rates come from the backend's lookup.

import type { CostSummary, ModelPrice, TokenBreakdown } from "./types";

/** USD per token, one tier. */
export interface TokenRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelRates extends TokenRates {
  /** Prompts larger than `threshold` tokens bill at `rates`. Sorted by descending threshold. */
  tiers: { threshold: number; rates: TokenRates }[];
}

export function ratesFromPrice(price: ModelPrice): ModelRates {
  const input = price.input / 1_000_000;
  return {
    input,
    output: price.output / 1_000_000,
    cacheRead: price.cacheRead === undefined ? input : price.cacheRead / 1_000_000,
    cacheWrite: price.cacheWrite === undefined ? input : price.cacheWrite / 1_000_000,
    tiers: [],
  };
}

export function emptyTokens(): TokenBreakdown {
  return {
    input: 0,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    otherInput: 0,
    otherOutput: 0,
  };
}

export function addTokens(into: TokenBreakdown, t: TokenBreakdown): void {
  for (const key of Object.keys(into) as (keyof TokenBreakdown)[]) into[key] += t[key];
}

export function cacheHitRate(t: TokenBreakdown): number | null {
  return t.input > 0 ? t.cacheRead / t.input : null;
}

/**
 * `promptTokens` picks a long-context tier when known (the turn's context size); unknown
 * sizes bill at the base tier.
 */
export function turnCost(t: TokenBreakdown, rates: ModelRates, promptTokens?: number | null): number {
  const tier = promptTokens == null ? undefined : rates.tiers.find((x) => promptTokens > x.threshold)?.rates;
  const r = tier ?? rates;
  return (
    t.uncachedInput * r.input + t.cacheRead * r.cacheRead + t.cacheWrite * r.cacheWrite + t.output * r.output
  );
}

export function emptyCost(): CostSummary {
  return { usd: null, pricedTurns: 0, unpricedTurns: 0 };
}

export function addCost(into: CostSummary, usd: number | null): void {
  if (usd === null) {
    into.unpricedTurns += 1;
    return;
  }
  into.pricedTurns += 1;
  into.usd = (into.usd ?? 0) + usd;
}

export function mergeCost(into: CostSummary, c: CostSummary): void {
  into.pricedTurns += c.pricedTurns;
  into.unpricedTurns += c.unpricedTurns;
  if (c.usd !== null) into.usd = (into.usd ?? 0) + c.usd;
}

/** Validates a user-entered price; returns null when unusable. */
export function sanitizePrice(raw: unknown): ModelPrice | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100_000 ? v : undefined;
  const input = num(r.input);
  const output = num(r.output);
  if (input === undefined || output === undefined) return null;
  const price: ModelPrice = { input, output };
  const cacheRead = num(r.cacheRead);
  const cacheWrite = num(r.cacheWrite);
  if (cacheRead !== undefined) price.cacheRead = cacheRead;
  if (cacheWrite !== undefined) price.cacheWrite = cacheWrite;
  return price;
}

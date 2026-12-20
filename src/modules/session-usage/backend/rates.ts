// Prices T3 Code already has on disk, next to statev2.sqlite (read-only, never fetched by T3Host):
// - usage-model-rates.json: T3's cached copy of the public LiteLLM price table,
//   `{ fetchedAtMs, document }`, the same rates its own Usage page prices with;
// - settings.json: the user's `usagePriceOverrides` (USD per million tokens).

import fs from "node:fs";
import path from "node:path";
import { modelKeys } from "../shared/model-name";
import { type ModelRates, ratesFromPrice, type TokenRates } from "../shared/pricing";
import type { ModelPrice, PriceSource } from "../shared/types";

export const RATES_FILE = "usage-model-rates.json";
export const T3_SETTINGS_FILE = "settings.json";

// LiteLLM key prefixes of the model makers' own APIs: their price wins for a bare model name.
const MAKER_PREFIXES = ["anthropic", "openai", "gemini", "deepseek", "xai", "mistral", "meta", "zai"];

export interface T3Rates {
  table: Map<string, ModelRates>;
  /** Priced entries in T3's table (bare-name aliases not counted). */
  models: number;
  fetchedAt: string | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function readRates(entry: Record<string, unknown>, suffix: string, base?: TokenRates): TokenRates | null {
  const input = num(entry[`input_cost_per_token${suffix}`]) ?? base?.input ?? null;
  const output = num(entry[`output_cost_per_token${suffix}`]) ?? base?.output ?? null;
  if (input === null || output === null) return null;
  return {
    input,
    output,
    cacheRead: num(entry[`cache_read_input_token_cost${suffix}`]) ?? base?.cacheRead ?? input,
    cacheWrite: num(entry[`cache_creation_input_token_cost${suffix}`]) ?? base?.cacheWrite ?? input,
  };
}

/** Parses a LiteLLM-style price document. Models without both input and output rates are left out. */
export function parseRateDocument(document: unknown): Map<string, ModelRates> {
  const table = new Map<string, ModelRates>();
  if (!document || typeof document !== "object") return table;
  const bare = new Map<string, { rank: number; rates: ModelRates }>();
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const base = readRates(entry, "");
    if (!base) continue;
    const tiers: ModelRates["tiers"] = [];
    for (const key of Object.keys(entry)) {
      const m = /^input_cost_per_token_above_(\d{1,7})k_tokens$/.exec(key);
      if (!m) continue;
      const rates = readRates(entry, `_above_${m[1]}k_tokens`, base);
      if (rates) tiers.push({ threshold: Number(m[1]) * 1000, rates });
    }
    tiers.sort((a, b) => b.threshold - a.threshold);
    const key = name.trim().toLowerCase();
    if (!key) continue;
    const rates: ModelRates = { ...base, tiers };
    table.set(key, rates);
    const slash = key.lastIndexOf("/");
    if (slash > 0) {
      const prefix = key.slice(0, key.indexOf("/"));
      const rank = MAKER_PREFIXES.indexOf(prefix);
      const name = key.slice(slash + 1);
      const prev = bare.get(name);
      const r = rank === -1 ? MAKER_PREFIXES.length : rank;
      if (rank !== -1 && (!prev || r < prev.rank)) bare.set(name, { rank: r, rates });
    }
  }
  // A bare name a maker lists under its own prefix ("gemini/gemini-x") prices like the plain id.
  for (const [name, { rates }] of bare) if (!table.has(name)) table.set(name, rates);
  return table;
}

let ratesCache: { file: string; mtimeMs: number; size: number; rates: T3Rates } | null = null;

/** T3's cached price table; re-parsed only when the file changes. */
export function loadT3Rates(stateDir: string): T3Rates | null {
  const file = path.join(stateDir, RATES_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (
    ratesCache &&
    ratesCache.file === file &&
    ratesCache.mtimeMs === stat.mtimeMs &&
    ratesCache.size === stat.size
  ) {
    return ratesCache.rates;
  }
  let rates: T3Rates | null = null;
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { fetchedAtMs?: unknown; document?: unknown };
    const table = parseRateDocument(saved?.document);
    const fetchedAtMs = num(saved?.fetchedAtMs);
    const models = Object.keys((saved?.document ?? {}) as object).filter((k) =>
      table.has(k.trim().toLowerCase()),
    ).length;
    if (table.size)
      rates = { table, models, fetchedAt: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null };
  } catch {}
  if (rates) ratesCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, rates };
  return rates;
}

/** `usagePriceOverrides` from T3 Code's settings.json, keyed by lower-cased model id. */
export function loadT3Overrides(stateDir: string): Record<string, ModelPrice> {
  const out: Record<string, ModelPrice> = {};
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(stateDir, T3_SETTINGS_FILE), "utf8")) as {
      usagePriceOverrides?: Record<string, unknown>;
    };
    for (const [model, raw] of Object.entries(settings?.usagePriceOverrides ?? {})) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;
      const input = num(o.inputCostPerMillionTokens);
      const output = num(o.outputCostPerMillionTokens);
      if (input === null || output === null || input < 0 || output < 0) continue;
      const price: ModelPrice = { input, output };
      const cacheRead = num(o.cacheReadCostPerMillionTokens);
      const cacheWrite = num(o.cacheWriteCostPerMillionTokens);
      if (cacheRead !== null && cacheRead >= 0) price.cacheRead = cacheRead;
      if (cacheWrite !== null && cacheWrite >= 0) price.cacheWrite = cacheWrite;
      const key = model.trim().toLowerCase();
      if (key) out[key] = price;
    }
  } catch {}
  return out;
}

export interface PriceBook {
  custom: Record<string, ModelPrice>;
  t3Overrides: Record<string, ModelPrice>;
  t3Rates: T3Rates | null;
}

/** Your T3Host price, then your T3 Code override, then T3's price table; each tries exact id first. */
export function resolveRates(
  book: PriceBook,
  model: string,
): { rates: ModelRates; source: PriceSource } | null {
  const keys = modelKeys(model);
  for (const key of keys) {
    const price = Object.hasOwn(book.custom, key) ? book.custom[key] : undefined;
    if (price) return { rates: ratesFromPrice(price), source: "custom" };
  }
  for (const key of keys) {
    const price = Object.hasOwn(book.t3Overrides, key) ? book.t3Overrides[key] : undefined;
    if (price) return { rates: ratesFromPrice(price), source: "t3-override" };
  }
  for (const key of keys) {
    const rates = book.t3Rates?.table.get(key);
    if (rates) return { rates, source: "t3-rates" };
  }
  return null;
}

// The module's own settings, in ~/.t3host/modules/session-usage/settings.json.

import path from "node:path";
import { readJsonFile, writeJsonFileAtomic } from "../../../core/json-file";
import { moduleDataDir } from "../../../core/paths";
import { modelKeys } from "../shared/model-name";
import { sanitizePrice } from "../shared/pricing";
import type { ModelPrice, SessionUsageSettings } from "../shared/types";

export const MODULE_ID = "session-usage";

export function settingsPath(dataDir: string): string {
  return path.join(moduleDataDir(MODULE_ID, dataDir), "settings.json");
}

export function readSettings(dataDir: string): SessionUsageSettings {
  const raw = readJsonFile<{ capsule?: unknown; prices?: Record<string, unknown> }>(settingsPath(dataDir));
  const prices: Record<string, ModelPrice> = {};
  for (const [model, value] of Object.entries(raw?.prices ?? {})) {
    const price = sanitizePrice(value);
    const key = normalizePriceKey(model);
    if (price && key) prices[key] = price;
  }
  return { capsule: raw?.capsule !== false, prices };
}

export function writeSettings(dataDir: string, settings: SessionUsageSettings): void {
  writeJsonFileAtomic(settingsPath(dataDir), { version: 1, ...settings });
}

/** Custom prices are stored under the base model name, so every thinking level shares one. */
export function normalizePriceKey(model: unknown): string | null {
  if (typeof model !== "string") return null;
  const keys = modelKeys(model.slice(0, 200));
  return keys[keys.length - 1] || null;
}

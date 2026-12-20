// RPC surface of the session-usage module (`session-usage:<method>`).

import fs from "node:fs";
import path from "node:path";
import { openStateDbReadOnly, resolveStateDbPath, stateTables } from "../../../core/statedb";
import type { BackendModule, ModuleContext } from "../../types";
import { sanitizePrice } from "../shared/pricing";
import type { PricingInfo, SessionUsageResult } from "../shared/types";
import { readThreadUsage, SESSION_USAGE_TABLES } from "./query";
import { loadT3Overrides, loadT3Rates } from "./rates";
import { MODULE_ID, normalizePriceKey, readSettings, writeSettings } from "./settings";

const THREAD_ID = /^[\w.:%-]{1,256}$/;

export function getThreadUsage(ctx: ModuleContext, threadId: unknown): SessionUsageResult {
  const settings = readSettings(ctx.dataDir);
  if (!settings.capsule) return { found: false, enabled: false, threadId: null, reason: "disabled" };
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) {
    return { found: false, enabled: true, threadId: null, reason: "no-thread" };
  }
  const dbPath = resolveStateDbPath({ dbPathOverride: ctx.dbPath });
  if (!fs.existsSync(dbPath)) return { found: false, enabled: true, threadId, reason: "no-db" };
  const db = openStateDbReadOnly(dbPath);
  try {
    const tables = stateTables(db);
    if (SESSION_USAGE_TABLES.some((t) => !tables.has(t))) {
      return { found: false, enabled: true, threadId, reason: "schema" };
    }
    const stateDir = path.dirname(dbPath);
    return (
      readThreadUsage(
        db,
        threadId,
        {
          custom: settings.prices,
          t3Overrides: loadT3Overrides(stateDir),
          t3Rates: loadT3Rates(stateDir),
        },
        tables,
      ) ?? {
        found: false,
        enabled: true,
        threadId,
        reason: "not-found",
      }
    );
  } finally {
    db.close();
  }
}

function pricingInfo(ctx: ModuleContext): PricingInfo & { capsule: boolean } {
  const settings = readSettings(ctx.dataDir);
  const stateDir = path.dirname(resolveStateDbPath({ dbPathOverride: ctx.dbPath }));
  const rates = loadT3Rates(stateDir);
  return {
    capsule: settings.capsule,
    custom: settings.prices,
    t3Overrides: loadT3Overrides(stateDir),
    t3Rates: { available: !!rates, fetchedAt: rates?.fetchedAt ?? null, models: rates?.models ?? 0 },
  };
}

export function createSessionUsageModule(): BackendModule {
  return {
    id: MODULE_ID,
    methods: {
      getThreadUsage: { handler: async (params, ctx) => getThreadUsage(ctx, params.threadId) },
      getSettings: { handler: async (_params, ctx) => pricingInfo(ctx) },
      setCapsule: {
        handler: async (params, ctx) => {
          const settings = readSettings(ctx.dataDir);
          settings.capsule = params.enabled === true;
          writeSettings(ctx.dataDir, settings);
          return pricingInfo(ctx);
        },
      },
      /** `price: null` removes the model's custom price. */
      setPrice: {
        handler: async (params, ctx) => {
          const key = normalizePriceKey(params.model);
          if (!key) throw new Error("A model name is required.");
          const settings = readSettings(ctx.dataDir);
          if (params.price === null) {
            delete settings.prices[key];
          } else {
            const price = sanitizePrice(params.price);
            if (!price)
              throw new Error("Prices must be numbers of USD per million tokens (input and output).");
            settings.prices[key] = price;
          }
          writeSettings(ctx.dataDir, settings);
          return pricingInfo(ctx);
        },
      },
    },
  };
}

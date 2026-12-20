import type { RpcCallMeta } from "../cdp/session";
import { type BackendModule, CONFIRMED_PARAM, type ModuleContext } from "../modules/types";

export type HostMethod = (params: Record<string, unknown>, meta?: RpcCallMeta) => Promise<unknown>;
export type RpcRouter = (
  method: string,
  params?: Record<string, unknown>,
  meta?: RpcCallMeta,
) => Promise<unknown>;

/** Pre-namespacing method names sent by older injected scripts. */
const LEGACY_ALIASES: Record<string, string> = {
  getReport: "skill-stats:getReport",
  rebuildArchive: "skill-stats:rebuildArchive",
  exportData: "skill-stats:exportData",
};

/**
 * Routes `<namespace>:<method>` calls: `host:*` to host methods, everything else to the
 * built-in module with that id. Dangerous module methods require `__confirmed: true`.
 */
export function createRpcRouter({
  modules,
  ctx,
  hostMethods = {},
}: {
  modules: BackendModule[];
  ctx: ModuleContext;
  hostMethods?: Record<string, HostMethod>;
}): RpcRouter {
  return async (method, params = {}, meta) => {
    const full = LEGACY_ALIASES[method] ?? method;
    const sep = full.indexOf(":");
    if (sep <= 0) throw new Error(`Unknown T3Host RPC method: ${method}`);
    const namespace = full.slice(0, sep);
    const name = full.slice(sep + 1);

    if (namespace === "host") {
      const hostMethod = Object.hasOwn(hostMethods, name) ? hostMethods[name] : undefined;
      if (!hostMethod) throw new Error(`Unknown T3Host RPC method: ${method}`);
      return hostMethod(params, meta);
    }

    const mod = modules.find((m) => m.id === namespace);
    const entry = mod && Object.hasOwn(mod.methods, name) ? mod.methods[name] : undefined;
    if (!entry) throw new Error(`Unknown T3Host RPC method: ${method}`);
    const { [CONFIRMED_PARAM]: confirmed, ...rest } = params;
    if (entry.dangerous && confirmed !== true) {
      throw new Error(`"${full}" changes local data and must be confirmed by the user first.`);
    }
    return entry.handler(rest, ctx);
  };
}

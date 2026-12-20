import { T3_APP_PROTOCOLS } from "../shared/protocol";
import { assertLoopbackUrl } from "./loopback";

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

async function fetchJson(
  port: number,
  pathname: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<unknown> {
  const endpoint = `http://127.0.0.1:${port}${pathname}`;
  assertLoopbackUrl(endpoint, ["http:"]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(endpoint, { signal: controller.signal });
    if (!res.ok) throw new Error(`CDP ${pathname} failed with HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function listCdpTargets(
  port: number,
  { timeoutMs = 3000, fetchImpl = fetch as FetchLike }: { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<CdpTarget[]> {
  const list = await fetchJson(port, "/json/list", timeoutMs, fetchImpl);
  if (!Array.isArray(list)) return [];
  const targets: CdpTarget[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !item.id) continue;
    if (typeof item.webSocketDebuggerUrl !== "string" || !item.webSocketDebuggerUrl) continue;
    try {
      assertLoopbackUrl(item.webSocketDebuggerUrl, ["ws:", "wss:"]);
    } catch {
      continue;
    }
    targets.push({
      id: item.id,
      type: String(item.type || ""),
      title: String(item.title || ""),
      url: String(item.url || ""),
      webSocketDebuggerUrl: item.webSocketDebuggerUrl,
    });
  }
  return targets;
}

export interface CdpVersionInfo {
  browser: string;
  userAgent: string;
}

/** `/json/version` of the CDP endpoint (used for diagnostics and liveness checks). */
export async function readCdpVersion(
  port: number,
  { timeoutMs = 1500, fetchImpl = fetch as FetchLike }: { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<CdpVersionInfo> {
  const info = (await fetchJson(port, "/json/version", timeoutMs, fetchImpl)) as Record<string, unknown>;
  return { browser: String(info?.Browser || ""), userAgent: String(info?.["User-Agent"] || "") };
}

/** True when the T3 Code UI (served from `t3code://`) or an explicitly allowed URL is shown. */
export function isMainT3PageTarget(
  target: Pick<CdpTarget, "type" | "url"> | null | undefined,
  { allowUrlPrefixes = [] }: { allowUrlPrefixes?: string[] } = {},
): boolean {
  if (target?.type !== "page") return false;
  const u = String(target.url || "");
  if (!u) return false;
  if (allowUrlPrefixes.some((prefix) => prefix && u.startsWith(prefix))) return true;
  try {
    return T3_APP_PROTOCOLS.includes(new URL(u).protocol);
  } catch {
    return false;
  }
}

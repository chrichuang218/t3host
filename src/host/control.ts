// Loopback control channel of a running bridge: `status`, `focus`, `stop`.
// Authenticated with the descriptor nonce; browser-originated requests are refused.

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RuntimeDescriptor } from "../core/runtime";

export interface BridgeStatus {
  pid: number;
  version: string;
  startedAt: string;
  phase: string;
  mode: string;
  cdpPort: number | null;
  windows: Array<{ title: string; renderer: { renderer: string; version: string; at: string } | null }>;
}

export interface ControlHandlers {
  status(): BridgeStatus;
  focus(): Promise<{ focused: boolean; reopening?: boolean }>;
  stop(reason: string): Promise<void>;
}

export interface ControlServer {
  port: number;
  close(): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export async function startControlServer(nonce: string, handlers: ControlHandlers): Promise<ControlServer> {
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const port = (server.address() as AddressInfo).port;
    // DNS-rebinding / CSRF guard: only exact loopback Host and no browser Origin.
    if (
      req.headers.origin ||
      (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`)
    ) {
      return send(403, { error: "forbidden" });
    }
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), nonce))
      return send(401, { error: "unauthorized" });

    try {
      if (req.method === "GET" && req.url === "/status") return send(200, handlers.status());
      if (req.method === "POST" && req.url === "/focus") return send(200, await handlers.focus());
      if (req.method === "POST" && req.url?.startsWith("/stop")) {
        const reason = new URL(req.url, "http://x").searchParams.get("reason") || "stop";
        send(200, { stopping: true });
        setImmediate(() => void handlers.stop(reason));
        return;
      }
      return send(404, { error: "not found" });
    } catch (err) {
      return send(500, { error: (err as Error).message });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export async function controlRequest<T = unknown>(
  desc: Pick<RuntimeDescriptor, "controlPort" | "nonce">,
  method: "GET" | "POST",
  pathname: string,
  timeoutMs = 2000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${desc.controlPort}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${desc.nonce}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`T3Host control ${pathname} failed with HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Returns the bridge status, or null if no bridge answers for this descriptor. */
export async function pingBridge(
  desc: RuntimeDescriptor | null,
  timeoutMs = 1500,
): Promise<BridgeStatus | null> {
  if (!desc) return null;
  try {
    const status = await controlRequest<BridgeStatus>(desc, "GET", "/status", timeoutMs);
    return status && status.pid === desc.pid ? status : null;
  } catch {
    return null;
  }
}

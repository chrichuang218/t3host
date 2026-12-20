// `t3host web`: the standalone dashboard, served on 127.0.0.1 only. The page and the API share
// one origin; every API call carries a per-run token embedded in the page, and requests with a
// foreign Host/Origin are refused (DNS rebinding, cross-site requests).

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { hostLanguage } from "../core/i18n";
import { readRendererAsset } from "../host/assets";
import { builtinModules } from "../host/bridge";
import type { DoctorDeps } from "../host/doctor";
import { commonHostMethods } from "../host/host-methods";
import { createRpcRouter } from "../host/rpc";
import { dashboardHtml } from "./page";

export interface WebDashboardOptions {
  dataDir: string;
  dbPath?: string | null;
  port?: number;
  doctorDeps: DoctorDeps;
  log?: (...parts: unknown[]) => void;
  open?: (target: string) => void;
}

export interface WebDashboard {
  url: string;
  port: number;
  close(): Promise<void>;
}

const MAX_BODY = 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export async function startWebDashboard(opts: WebDashboardOptions): Promise<WebDashboard> {
  const token = crypto.randomBytes(24).toString("base64url");
  const log = opts.log ?? (() => {});
  const route = createRpcRouter({
    modules: builtinModules(),
    ctx: { dataDir: opts.dataDir, dbPath: opts.dbPath, log },
    hostMethods: commonHostMethods({
      dataDir: opts.dataDir,
      dbPath: opts.dbPath,
      doctorDeps: opts.doctorDeps,
      open: opts.open,
    }),
  });
  let port = 0;
  const allowedHosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  const server = http.createServer((req, res) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...extra,
      });
      res.end(body);
    };
    if (!allowedHosts().includes(String(req.headers.host || "")))
      return send(421, "text/plain", "Misdirected");
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/") {
      const nonce = crypto.randomBytes(16).toString("base64");
      return send(
        200,
        "text/html; charset=utf-8",
        dashboardHtml({ token, nonce, lang: hostLanguage() === "zh" ? "zh-CN" : "en" }),
        {
          "content-security-policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        },
      );
    }
    if (req.method === "GET" && url.pathname === "/app.js") {
      return send(200, "text/javascript; charset=utf-8", readRendererAsset("renderer-app.js"));
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      const origin = req.headers.origin;
      if (origin && !allowedHosts().some((h) => origin === `http://${h}`))
        return send(403, "text/plain", "Forbidden");
      if (!safeEqual(String(req.headers["x-t3host-token"] || ""), token))
        return send(403, "text/plain", "Forbidden");
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
        return send(415, "text/plain", "Unsupported Media Type");
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > MAX_BODY) req.destroy();
      });
      req.on("end", async () => {
        try {
          const { method, params } = JSON.parse(body || "{}");
          if (typeof method !== "string") throw new Error("method is required");
          const data = await route(method, params && typeof params === "object" ? params : {});
          send(200, "application/json", JSON.stringify({ ok: true, data: data ?? null }));
        } catch (err) {
          send(
            200,
            "application/json",
            JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }),
          );
        }
      });
      return;
    }
    send(404, "text/plain", "Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

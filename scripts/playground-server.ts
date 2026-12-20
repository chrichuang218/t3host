// UI playground: serves the fake T3 shell with the T3Host renderer injected and a fetch-based
// bridge to the real backend. No T3 Code or CDP needed. Loopback only.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { openWithSystem } from "../src/core/open";
import { defaultDataDir } from "../src/core/paths";
import { readRendererAsset } from "../src/host/assets";
import { builtinModules, rendererSource } from "../src/host/bridge";
import { createHostDeps } from "../src/host/deps";
import { commonHostMethods } from "../src/host/host-methods";
import { createRpcRouter } from "../src/host/rpc";
import { BINDING_NAME, DISPATCH_NAME } from "../src/shared/protocol";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const root = process.cwd();
const fixturePath = path.join(root, "tests", "fixtures", "fake-t3", "index.html");
const port = Number(value("--port")) || 4780;
const dataDir = value("--data-dir") || defaultDataDir();
const dbPath = value("--db") || null;
const lang = value("--lang") === "zh" ? "zh" : value("--lang") === "en" ? "en" : null;

const route = createRpcRouter({
  modules: builtinModules(),
  ctx: { dataDir, dbPath, log: (...m) => console.log("[playground]", ...m) },
  hostMethods: {
    ...commonHostMethods({ dataDir, dbPath, doctorDeps: createHostDeps({ dataDir }) }),
    ping: async () => ({ pong: true, mode: "playground" }),
    rendererReady: async () => ({ ok: true }),
  },
});

// The bridge shim mimics the CDP binding: payload in, __t3hostDispatch(reqId, ok, data, error) out.
// \`host:loadApp\` is answered locally by loading the app bundle with a script tag.
const bridgeShim = `
window.${BINDING_NAME} = (payload) => {
  const { reqId, method } = JSON.parse(payload);
  if (method === "host:loadApp") {
    const s = document.createElement("script");
    s.src = "/renderer-app.js";
    s.onload = () => window.${DISPATCH_NAME}(reqId, true, { ok: true }, null);
    s.onerror = () => window.${DISPATCH_NAME}(reqId, false, null, "renderer-app.js failed to load");
    document.head.appendChild(s);
    return;
  }
  fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: payload })
    .then((r) => r.json())
    .then((r) => window.${DISPATCH_NAME} && window.${DISPATCH_NAME}(reqId, r.ok, r.data ?? null, r.error ?? null))
    .catch((e) => window.${DISPATCH_NAME} && window.${DISPATCH_NAME}(reqId, false, null, String(e)));
};`;

function page(): string {
  let html = fs.readFileSync(fixturePath, "utf8");
  if (lang === "zh") html = html.replace('<html lang="en">', '<html lang="zh-CN">');
  const inject = `<script>${bridgeShim}\n</script><script>${rendererSource().replaceAll("</script", "<\\/script")}</script>`;
  return html.replace("</body>", `${inject}</body>`);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/rpc") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload: { method?: string; params?: Record<string, unknown> } = {};
    try {
      payload = JSON.parse(body);
      const data = await route(String(payload.method), payload.params || {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data }));
    } catch (err) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
    }
    return;
  }
  if (req.method === "GET" && req.url === "/renderer-app.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(readRendererAsset("renderer-app.js"));
    return;
  }
  if (req.method === "GET" && (req.url === "/" || req.url?.startsWith("/?"))) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(page());
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}/${flag("--dark") ? "?theme=dark" : ""}`;
  console.log(`[playground] fake T3 shell with live T3Host renderer: ${url}`);
  console.log(`[playground] data dir: ${dataDir} (read-only scan of statev2.sqlite)`);
  console.log("[playground] rebuild + refresh to see renderer changes; Ctrl+C to stop");
  if (!flag("--no-open")) openWithSystem(url);
});

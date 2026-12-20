import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DoctorDeps } from "../../src/host/doctor";
import { EXTERNAL_LINKS } from "../../src/host/host-methods";
import { startWebDashboard, type WebDashboard } from "../../src/web/server";

const deps: DoctorDeps = {
  probe: {
    listT3MainProcesses: async () => [],
    gracefulClose: async () => ({ requested: false, detail: "" }),
  },
  findExe: () => null,
  cdpAlive: async () => false,
};

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
) {
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

let dir: string;
let web: WebDashboard;
const opened: string[] = [];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-web-"));
  opened.length = 0;
  web = await startWebDashboard({
    dataDir: dir,
    dbPath: path.join(dir, "missing.sqlite"),
    doctorDeps: deps,
    open: (target) => opened.push(target),
  });
});
afterEach(async () => {
  await web.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const tokenFrom = (html: string) => {
  const m = html.match(/var token = "([^"]+)"/);
  return m ? m[1] : "";
};

describe("web dashboard server", () => {
  it("binds to loopback and serves the page with a nonce CSP", async () => {
    expect(web.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await request(web.port, {});
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toMatch(/script-src 'self' 'nonce-[^']+'/);
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(tokenFrom(res.body)).not.toBe("");
  });

  it("refuses a foreign Host header (DNS rebinding)", async () => {
    const res = await request(web.port, { headers: { host: `evil.example:${web.port}` } });
    expect(res.status).toBe(421);
  });

  it("requires the per-run token, a same-origin request and a JSON body", async () => {
    const token = tokenFrom((await request(web.port, {})).body);
    const rpc = (headers: Record<string, string>) =>
      request(web.port, {
        method: "POST",
        path: "/rpc",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ method: "host:openExternal", params: { target: "issues" } }),
      });

    expect((await rpc({})).status).toBe(403);
    expect((await rpc({ "x-t3host-token": "wrong" })).status).toBe(403);
    expect((await rpc({ "x-t3host-token": token, origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc({ "x-t3host-token": token, "content-type": "text/plain" })).status).toBe(415);
    expect(opened).toEqual([]);

    const ok = await rpc({ "x-t3host-token": token, origin: `http://127.0.0.1:${web.port}` });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, data: { opened: true } });
    expect(opened).toEqual([EXTERNAL_LINKS.issues]);
  });

  it("only opens allow-listed links", async () => {
    const token = tokenFrom((await request(web.port, {})).body);
    for (const target of ["https://evil.example", "__proto__", "toString"]) {
      const res = await request(web.port, {
        method: "POST",
        path: "/rpc",
        headers: { "content-type": "application/json", "x-t3host-token": token },
        body: JSON.stringify({ method: "host:openExternal", params: { target } }),
      });
      expect(JSON.parse(res.body).ok).toBe(false);
    }
    expect(opened).toEqual([]);
  });
});

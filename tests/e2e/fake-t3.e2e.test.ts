// Real-browser E2E: real bridge + real skill-stats backend + injected renderer + headless Chrome
// showing the fake T3 shell. Proves private-world isolation on an actual Chromium build.

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CdpClient } from "../../src/cdp/client";
import { listCdpTargets } from "../../src/cdp/targets";
import { runBridge } from "../../src/host/bridge";
import type { DoctorDeps } from "../../src/host/doctor";
import { commonHostMethods } from "../../src/host/host-methods";
import { DISPOSE_EXPRESSION } from "../../src/host/host-runtime";
import { allocateLoopbackPort } from "../../src/host/launcher";
import { runUpdate } from "../../src/host/update";
import type { CageStatus } from "../../src/modules/claude-bridge/dashboard";
import { type ChromeHandle, findChrome, launchChrome } from "../helpers/chrome";
import { createMockStateDb, seedThreadUsage } from "../helpers/statedb";

const chromeExe = findChrome();
const fixture = fs.readFileSync(
  fileURLToPath(new URL("../fixtures/fake-t3/index.html", import.meta.url)),
  "utf8",
);

describe.skipIf(!chromeExe)(`fake T3 E2E (${chromeExe ?? "no Chrome found: skipped"})`, () => {
  let server: http.Server;
  let chrome: ChromeHandle;
  let probe: CdpClient;
  let appUrl: string;
  let tmpDir: string;
  let installsStarted = 0;
  let updateReads = 0;
  let cageChecks = 0;
  let cageReads = 0;
  const quotaRequests: boolean[] = [];
  let quotaReply: Promise<string> | undefined;
  let holdCageStatus: Promise<void> | undefined;
  const cage: CageStatus = {
    checkedAt: Date.now(),
    accounts: ["01"],
    account: "01",
    projects: 4,
    stage: "launcher",
    probeQuota: { enabled: false, autoDisabled: false },
  };
  const controller = new AbortController();
  let bridgeDone: Promise<unknown>;

  const evalMain = async (expression: string) => {
    const res = await probe.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return res?.result?.value;
  };
  const waitUntil = async (expression: string, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await evalMain(expression))) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${expression}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // The UI lives in a *closed* shadow root: only DevTools' pierced DOM can look inside.
  interface DomNode {
    nodeId: number;
    nodeType: number;
    nodeName: string;
    nodeValue?: string;
    attributes?: string[];
    children?: DomNode[];
    shadowRoots?: DomNode[];
  }
  const shadowNodes = async (): Promise<DomNode[]> => {
    const { root } = await probe.send("DOM.getDocument", { depth: -1, pierce: true });
    const out: DomNode[] = [];
    const walk = (n: DomNode, inShadow: boolean) => {
      if (inShadow) out.push(n);
      for (const c of n.children ?? []) walk(c, inShadow);
      for (const sr of n.shadowRoots ?? []) walk(sr, true);
    };
    walk(root, false);
    return out;
  };
  const attr = (n: DomNode, name: string) => {
    const a = n.attributes ?? [];
    for (let i = 0; i < a.length; i += 2) if (a[i] === name) return a[i + 1];
    return undefined;
  };
  const shadowText = async () =>
    (await shadowNodes())
      .filter((n) => n.nodeType === 3)
      .map((n) => n.nodeValue)
      .join(" ");
  const waitFor = async <T>(fn: () => Promise<T | undefined | false>, what: string, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // A real mouse click at the element's center (Base UI menus react to pointer events).
  const realClick = async (node: DomNode) => {
    // Off-screen coordinates would land on the dialog backdrop and close it.
    await probe.send("DOM.scrollIntoViewIfNeeded", { nodeId: node.nodeId });
    const { model } = await probe.send("DOM.getBoxModel", { nodeId: node.nodeId });
    const x = (model.border[0] + model.border[2]) / 2;
    const y = (model.border[1] + model.border[5]) / 2;
    await probe.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await probe.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await probe.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  };
  const textOf = (n: DomNode): string =>
    n.nodeType === 3 ? (n.nodeValue ?? "") : (n.children ?? []).map(textOf).join("");
  const clickShadow = async (name: string, value: string) => {
    const node = await waitFor(
      async () => (await shadowNodes()).find((n) => attr(n, name) === value),
      `[${name}="${value}"]`,
    );
    const { object } = await probe.send("DOM.resolveNode", { nodeId: node.nodeId });
    await probe.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { this.click(); }",
    });
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-e2e-"));
    const dbPath = path.join(tmpDir, "statev2.sqlite");
    const db = createMockStateDb(dbPath);
    db.prepare(
      "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at) VALUES (?, ?, ?, ?)",
    ).run("t1", "E2E thread", "claudeAgent", new Date().toISOString());
    const insert = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const [i, skill] of ["e2e-skill-alpha", "e2e-skill-alpha", "e2e-skill-beta"].entries()) {
      insert.run(
        `ti${i}`,
        "t1",
        `run-${i}`,
        null,
        "dynamic_tool",
        new Date().toISOString(),
        JSON.stringify({ toolName: "Skill", input: { skill }, startedAt: new Date().toISOString() }),
      );
    }
    // Session usage: a thread handed from Antigravity to Claude (an unpriced GLM) to Codex, and
    // one with a turn still running. T3's own price table sits next to the database.
    const usage = (input: number, cached: number, output: number) => ({
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
    });
    const at = (min: number) => new Date(Date.now() - (60 - min) * 60_000).toISOString();
    seedThreadUsage(db, {
      threadId: "th-usage",
      title: "Usage hand-off",
      activeProviderThreadId: "pt-codex",
      providerThreads: [
        {
          id: "pt-agy",
          provider: "antigravity",
          firstRun: 1,
          lastRun: 1,
          context: { usedTokens: 234_888, maxTokens: 1_048_576 },
        },
        { id: "pt-glm", provider: "claudeAgent", firstRun: 2, lastRun: 2, context: null },
        {
          id: "pt-codex",
          provider: "codex",
          firstRun: 3,
          lastRun: 3,
          context: { usedTokens: 40_224, maxTokens: 828_400 },
        },
      ],
      runs: [
        { id: "u1", ordinal: 1, providerThreadId: "pt-agy", provider: "antigravity", model: "gemini-4-neon" },
        { id: "u2", ordinal: 2, providerThreadId: "pt-glm", provider: "claudeAgent", model: "glm-5.4[1m]" },
        { id: "u3", ordinal: 3, providerThreadId: "pt-codex", provider: "codex", model: "gpt-6.2-sol" },
      ],
      turns: [
        {
          providerThreadId: "pt-agy",
          runId: "u1",
          startedAt: at(0),
          completedAt: at(1),
          model: "gemini-4-neon-xhigh",
          usage: usage(20_000, 16_000, 800),
        },
        {
          providerThreadId: "pt-glm",
          runId: "u2",
          startedAt: at(2),
          completedAt: at(3),
          usage: usage(5_000, 1_000, 300),
          nodes: [{ from: 10, to: 40 }],
        },
        {
          providerThreadId: "pt-codex",
          runId: "u3",
          startedAt: at(4),
          completedAt: at(6),
          usage: usage(40_000, 30_000, 2_000),
          // 120 s in all, 85 s of it running tools or waiting for an approval: 2,000 / 35 s = 57 tok/s.
          nodes: [
            { from: 10, to: 60 },
            { from: 30, to: 45 },
            { kind: "approval_request", from: 70, to: 105 },
          ],
        },
      ],
    });
    seedThreadUsage(db, {
      threadId: "th-first",
      activeProviderThreadId: "pt-first",
      providerThreads: [{ id: "pt-first", provider: "codex" }],
      turns: [
        {
          providerThreadId: "pt-first",
          status: "running",
          startedAt: at(1),
          tokenUsage: { usedTokens: 156_588, maxTokens: 828_400 },
        },
      ],
    });
    seedThreadUsage(db, {
      threadId: "th-live",
      title: "Live turn",
      providerThreads: [
        {
          id: "pt-live",
          provider: "codex",
          firstRun: 1,
          lastRun: 2,
          context: { usedTokens: 1_000, maxTokens: 10_000 },
        },
      ],
      runs: [
        { id: "l1", ordinal: 1, providerThreadId: "pt-live", provider: "codex", model: "gpt-6.2-sol" },
        {
          id: "l2",
          ordinal: 2,
          providerThreadId: "pt-live",
          provider: "codex",
          model: "gpt-6.2-sol",
          status: "running",
        },
      ],
      turns: [
        {
          providerThreadId: "pt-live",
          runId: "l1",
          startedAt: at(10),
          completedAt: at(11),
          usage: usage(1_000, 0, 100),
        },
        { providerThreadId: "pt-live", runId: "l2", startedAt: at(12), status: "running", completedAt: null },
      ],
    });
    db.close();
    fs.writeFileSync(
      path.join(tmpDir, "usage-model-rates.json"),
      JSON.stringify({
        fetchedAtMs: Date.now(),
        document: {
          "gemini/gemini-4-neon": {
            input_cost_per_token: 2e-6,
            output_cost_per_token: 12e-6,
            cache_read_input_token_cost: 0.2e-6,
          },
          "gpt-6.2-sol": {
            input_cost_per_token: 1e-6,
            output_cost_per_token: 8e-6,
            cache_read_input_token_cost: 0.1e-6,
          },
        },
      }),
    );

    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(fixture);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    chrome = await launchChrome(chromeExe as string, await allocateLoopbackPort(), appUrl);

    // The bridge scans skills under the home directory: give it one skill of each source that
    // nothing invokes, so the Unused tab is predictable (Chrome keeps the real home).
    const home = path.join(tmpDir, "home");
    const skill = (dir: string, name: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n`);
    };
    skill(path.join(home, ".agents", "skills", "idle-personal-a"), "idle-personal-a");
    skill(path.join(home, ".agents", "skills", "idle-personal-b"), "idle-personal-b");
    skill(path.join(home, ".codex", "skills", ".system", "idle-system"), "idle-system");
    skill(
      path.join(
        home,
        ".claude",
        "plugins",
        "cache",
        "e2e-market",
        "e2e-plugin",
        "1.0.0",
        "skills",
        "idle-plugin",
      ),
      "idle-plugin",
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    // Use the real checkout update check with a local GitHub reply. Never start an installer.
    const checkout = path.join(tmpDir, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(checkout, "package.json"),
      JSON.stringify({ name: "t3host", version: "0.2.0" }),
    );
    const dataDir = path.join(tmpDir, "t3host");
    const { updateInfo, checkUpdate, installUpdate } = commonHostMethods({
      dataDir,
      doctorDeps: {} as DoctorDeps,
      update: {
        runningDir: checkout,
        check: () =>
          runUpdate(
            {
              dataDir,
              runningDir: checkout,
              run: async (cmd, args) => {
                if (cmd !== "gh" || !args.includes("repos/chrichuang218/t3host/releases/latest"))
                  throw new Error(`Unexpected update command: ${cmd} ${args.join(" ")}`);
                await new Promise((r) => setTimeout(r, 600));
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    tag_name: "v0.3.0",
                    assets: [{ name: "t3host.tgz", digest: `sha256:${"a".repeat(64)}` }],
                  }),
                  stderr: "",
                };
              },
            },
            { check: true },
          ),
        spawnUpdate: (_dataDir, log) => {
          installsStarted++;
          fs.writeFileSync(log, "→ GitHub Release v0.3.0\n");
          return process.pid;
        },
      },
    });
    bridgeDone = runBridge({
      cageModule: {
        id: "claude-cage",
        methods: {
          refreshLimits: {
            dangerous: true,
            handler: async ({ force }) => {
              quotaRequests.push(force === true);
              return quotaReply ?? "updated";
            },
          },
          setProbeRefresh: {
            dangerous: true,
            handler: async ({ enabled }) => {
              cage.probeQuota = { enabled: enabled === true, autoDisabled: false };
              return cage;
            },
          },
          status: {
            handler: async () => {
              cageReads++;
              await holdCageStatus;
              cage.checkedAt = Date.now();
              cage.expiresAt = Date.now() + 180_000;
              if (cage.issue) {
                delete cage.diagnosis;
                delete cage.diagnosisCheckedAt;
              }
              return cage;
            },
          },
          prepare: {
            dangerous: true,
            handler: async () => {
              cage.stage = "provider";
              cage.paths = {
                binaryPath: "C:\\Users\\Demo\\.t3host\\claude-native\\0123456789abcdef\\t3host-claude.exe",
                homePath: "C:\\Users\\Demo\\.t3host\\claude-native\\0123456789abcdef\\desktop-config",
              };
              return cage;
            },
          },
          check: {
            dangerous: true,
            handler: async () => {
              cageChecks++;
              cage.diagnosisCheckedAt = Date.now();
              cage.diagnosis =
                cageChecks === 1
                  ? { login: false, issue: "identity" }
                  : {
                      login: true,
                      issue: null,
                      session: { used: 32, resetsAt: null },
                      weekly: { used: 48, resetsAt: null },
                    };
              return cage;
            },
          },
        },
      },
      port: chrome.port,
      dataDir: path.join(tmpDir, "t3host"),
      dbPath,
      hostMethods: {
        async updateInfo() {
          const info = await updateInfo({});
          updateReads++;
          return info;
        },
        checkUpdate,
        installUpdate,
      },
      allowUrlPrefixes: [appUrl],
      signal: controller.signal,
      exitOnDisconnect: false,
    });

    const target = (await listCdpTargets(chrome.port)).find((t) => t.url.startsWith(appUrl));
    probe = new CdpClient(target?.webSocketDebuggerUrl as string);
    await probe.connect();
    await waitUntil(`!!document.querySelector('[data-t3host-btn="menu"]')`);
  }, 60_000);

  afterAll(async () => {
    probe?.close();
    controller.abort();
    await bridgeDone;
    await chrome?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps the bridge out of the page's main world", async () => {
    for (const name of ["__t3hostBridge", "__t3hostDispatch", "__t3hostRpc", "__t3hostBoot", "__t3hostApp"]) {
      expect(await evalMain(`typeof window.${name}`)).toBe("undefined");
    }
  });

  it("mounts one entry right after T3's Usage button and never inside iframes", async () => {
    expect(
      await evalMain(
        `document.querySelector('[aria-label=Usage]').closest('li').nextElementSibling?.dataset.t3hostItem`,
      ),
    ).toBe("menu");
    expect(await evalMain(`document.querySelectorAll('[data-t3host-btn]').length`)).toBe(1);
    expect(
      await evalMain(
        `document.querySelector('iframe').contentDocument.querySelectorAll('[data-t3host-btn]').length`,
      ),
    ).toBe(0);
    // Lazy: the React app is not loaded until the user reaches for the entry.
    expect(await evalMain(`!!document.getElementById('t3host-root')`)).toBe(false);
  });

  it("syncs Cage from the native limits panel, honors trusted manual refresh and ignores late completions", async () => {
    const click = async (selector: string) => {
      const { root } = await probe.send("DOM.getDocument");
      const { nodeId } = await probe.send("DOM.querySelector", { nodeId: root.nodeId, selector });
      await realClick({ nodeId } as DomNode);
    };
    const usage = '[data-slot="sidebar-footer"] [aria-label="Usage"]';
    const refresh = "[data-app-modal] header button";
    const count = () => evalMain("window.nativeRefreshes");
    await evalMain(`(()=>{
      window.nativeRefreshes=0;
      window.showUsage=()=>{
        location.hash='#/usage';
        const modal=document.createElement("div");
        modal.setAttribute("data-app-modal","");
        modal.style.cssText="position:fixed;top:10px;right:10px;z-index:1000";
        modal.innerHTML='<header><button aria-label="刷新限制" aria-busy="false">Refresh</button></header>';
        modal.querySelector("button").onclick=()=>window.nativeRefreshes++;
        document.body.append(modal);
      };
      document.querySelector('${usage}').onclick=window.showUsage;
    })()`);
    try {
      await click(usage);
      await waitFor(async () => (await count()) === 1, "automatic native refresh");
      expect(quotaRequests).toEqual([false]);
      await click(refresh);
      await waitFor(async () => (await count()) === 2, "manual native refresh");
      expect(quotaRequests).toEqual([false, true]);
      quotaReply = Promise.resolve("failed");
      await click(refresh);
      await waitFor(async () => (await count()) === 3, "preserved native refresh on Cage failure");
      expect(quotaRequests).toEqual([false, true, true]);
      let release!: (value: string) => void;
      quotaReply = new Promise((r) => {
        release = r;
      });
      await click(refresh);
      await waitFor(async () => quotaRequests.length === 4, "pending manual refresh");
      expect(
        await evalMain('getComputedStyle(document.querySelector("[data-t3host-limits-pending]")).cursor'),
      ).toBe("progress");
      await evalMain(`document.querySelector("[data-app-modal]").remove(); location.hash="#/"`);
      release("updated");
      await evalMain("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
      expect(await count()).toBe(3);
      await evalMain(`document.querySelector('${usage}').click()`);
      await evalMain("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
      expect(quotaRequests).toEqual([false, true, true, true]);
    } finally {
      quotaReply = undefined;
      await evalMain(
        `document.querySelector('${usage}').onclick=null;document.querySelector("[data-app-modal]")?.remove();location.hash="#/";delete window.showUsage;delete window.nativeRefreshes`,
      );
    }
  });

  it("moves the entry back after Usage when T3 Code re-renders its footer list", async () => {
    const footerOrder = () =>
      evalMain(`[...document.querySelector('[data-slot="sidebar-footer"] ul').children].map((li) =>
        li.dataset.t3hostItem ? "T3Host" : li.querySelector("button").getAttribute("aria-label"))`);
    expect(await footerOrder()).toEqual(["Settings", "Usage", "T3Host"]);

    // React re-appends the items it owns, which leaves ours in front of Settings.
    await evalMain(`(() => {
      const ul = document.querySelector('[data-slot="sidebar-footer"] ul');
      for (const li of [...ul.children]) if (!li.dataset.t3hostItem) ul.append(li);
    })()`);
    await waitUntil(
      `document.querySelector('[data-t3host-item="menu"]').previousElementSibling?.querySelector('[aria-label=Usage]') != null`,
    );
    expect(await footerOrder()).toEqual(["Settings", "Usage", "T3Host"]);
    expect(await evalMain(`document.querySelectorAll('[data-t3host-btn]').length`)).toBe(1);

    // A language T3Host cannot read, and a right-aligned last item (like "Check for updates"):
    // the entry goes after the last regular item, not after the right-aligned one.
    await evalMain(`(() => {
      const ul = document.querySelector('[data-slot="sidebar-footer"] ul');
      const usage = ul.querySelector('[aria-label=Usage]');
      usage.setAttribute('aria-label', 'Uso');
      usage.querySelector('svg').setAttribute('class', 'lucide');
      const right = document.createElement('li');
      right.className = 'shrink-0 ml-auto';
      right.innerHTML = '<button type="button" aria-label="Actualizar"><svg class="lucide"></svg></button>';
      ul.append(right);
      ul.append(document.querySelector('[data-t3host-item="menu"]'));
    })()`);
    await waitUntil(
      `document.querySelector('[data-t3host-item="menu"]').nextElementSibling?.querySelector('[aria-label=Actualizar]') != null`,
    );
    expect(await footerOrder()).toEqual(["Settings", "Uso", "T3Host", "Actualizar"]);

    await evalMain(`(() => {
      const ul = document.querySelector('[data-slot="sidebar-footer"] ul');
      ul.querySelector('[aria-label=Actualizar]').closest('li').remove();
      const usage = ul.querySelector('[aria-label=Uso]');
      usage.setAttribute('aria-label', 'Usage');
      usage.querySelector('svg').setAttribute('class', 'lucide lucide-chart-no-axes-column');
    })()`);
    expect(await footerOrder()).toEqual(["Settings", "Usage", "T3Host"]);
    // Still lazy: placing the entry never loads the React app.
    expect(await evalMain(`!!document.getElementById('t3host-root')`)).toBe(false);
  });

  it("prewarms stats on footer focus after the capsule has loaded the app", async () => {
    const archive = path.join(tmpDir, "t3host", "modules", "skill-stats", "archive.json");
    await evalMain(`location.hash = '#/env-1/th-usage'`);
    await realClick(await waitFor(capsuleButton, "first capsule"));
    await waitFor(popover, "usage details before stats");
    expect(fs.existsSync(archive)).toBe(false);
    await evalMain(`location.hash = ''`);
    await waitUntil(`!document.querySelector('[data-t3host-usage]')`);
    await waitFor(async () => !(await popover()), "closed usage details");
    await evalMain(`document.querySelector('[data-t3host-btn="menu"]').focus()`);
    await waitFor(async () => fs.existsSync(archive), "stats prewarmed on focus");
    expect(await evalMain(`document.getElementById('t3host-root').hasAttribute('aria-modal')`)).toBe(false);
  });

  it("opens the stats dialog in one click on the footer entry, with no menu in between", async () => {
    expect(
      await evalMain(`document.querySelector('[data-t3host-btn="menu"]').getAttribute('aria-haspopup')`),
    ).toBe("dialog");
    await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
    await waitUntil(`!!document.getElementById('t3host-root')`, 20_000);
    expect(await evalMain(`document.getElementById('t3host-root').shadowRoot`)).toBe(null);
    await waitFor(async () => (await shadowText()).includes("e2e-skill-alpha"), "stats in dialog", 20_000);
    expect((await shadowNodes()).some((n) => attr(n, "data-slot") === "menu-popup")).toBe(false);
    const text = await shadowText();
    expect(text).toContain("e2e-skill-beta");
    expect(text).toContain("Claude Code");
    expect(fs.existsSync(path.join(tmpDir, "t3host", "modules", "skill-stats", "archive.json"))).toBe(true);
    // Tailwind's @property registrations are hoisted to the document (ignored inside shadow roots).
    expect(await evalMain(`!!document.getElementById('t3host-properties')`)).toBe(true);
  });

  it("declares modal dialog attributes on the host and keeps search keystrokes out of the page", async () => {
    await evalMain(`(() => {
      window.__t3BubbleKeys = [];
      window.__t3CaptureHit = 0;
      window.__onBubble = (e) => window.__t3BubbleKeys.push(e.key);
      window.__onCapture = (e) => {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        if (e.target instanceof Element && e.target.closest('[data-keybinding-capture]')) return;
        window.__t3CaptureHit += 1;
      };
      document.addEventListener('keydown', window.__onBubble, false);
      window.addEventListener('keydown', window.__onCapture, true);
    })()`);

    expect(
      await evalMain(`(() => {
        const el = document.getElementById('t3host-root');
        return {
          role: el?.getAttribute('role'),
          modal: el?.getAttribute('aria-modal'),
          capture: el?.hasAttribute('data-keybinding-capture'),
        };
      })()`),
    ).toEqual({ role: "dialog", modal: "true", capture: true });

    const input = await waitFor(
      async () => (await shadowNodes()).find((n) => n.nodeName === "INPUT"),
      "search input",
    );
    const { object } = await probe.send("DOM.resolveNode", { nodeId: input.nodeId });
    await probe.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { this.focus(); }",
    });
    for (const ch of ["a", "l", "p"]) {
      await probe.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: ch,
        code: `Key${ch.toUpperCase()}`,
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0),
      });
      await probe.send("Input.dispatchKeyEvent", { type: "char", text: ch });
      await probe.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ch,
        code: `Key${ch.toUpperCase()}`,
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0),
      });
    }
    const typed = await probe.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { return this.value; }",
      returnByValue: true,
    });
    expect(typed?.result?.value).toBe("alp");
    expect(
      await evalMain(`(() => {
        document.removeEventListener('keydown', window.__onBubble, false);
        window.removeEventListener('keydown', window.__onCapture, true);
        return { bubble: window.__t3BubbleKeys, captureHit: window.__t3CaptureHit };
      })()`),
    ).toEqual({ bubble: [], captureHit: 0 });
  });

  it("sizes tooltips and menus horizontally instead of collapsing inside the 0x0 shadow host", async () => {
    const refresh = await waitFor(
      async () =>
        (await shadowNodes()).find(
          (n) =>
            n.nodeName === "BUTTON" &&
            (attr(n, "aria-label") === "Refresh" || attr(n, "aria-label") === "刷新"),
        ),
      "refresh button",
    );
    const { model: btnBox } = await probe.send("DOM.getBoxModel", { nodeId: refresh.nodeId });
    const bx = (btnBox.border[0] + btnBox.border[2]) / 2;
    const by = (btnBox.border[1] + btnBox.border[5]) / 2;
    await probe.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bx, y: by });

    const tip = await waitFor(
      async () => (await shadowNodes()).find((n) => attr(n, "data-slot") === "tooltip-popup"),
      "tooltip popup",
    );
    const { model: tipBox } = await probe.send("DOM.getBoxModel", { nodeId: tip.nodeId });
    expect(tipBox.width).toBeGreaterThan(100);
    expect(tipBox.height).toBeLessThan(60);
    await probe.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
  });

  it("keeps the refresh button focused and hoverable during a refresh", async () => {
    const button = await waitFor(
      async () =>
        (await shadowNodes()).find((n) => ["Refresh", "刷新"].includes(attr(n, "aria-label") ?? "")),
      "refresh button",
    );
    const { object } = await probe.send("DOM.resolveNode", { nodeId: button.nodeId });
    const { result } = await probe.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      awaitPromise: true,
      returnByValue: true,
      functionDeclaration: `function () {
        this.focus();
        return new Promise(resolve => {
          const observer = new MutationObserver(() => {
            observer.disconnect();
            resolve({
              focused: this.getRootNode().activeElement === this,
              hoverable: getComputedStyle(this).pointerEvents !== 'none',
              busy: this.ariaBusy
            });
          });
          observer.observe(this, { attributes: true, attributeFilter: ['aria-busy','disabled'] });
          this.click();
        });
      }`,
    });
    expect(result.value).toEqual({ focused: true, hoverable: true, busy: "true" });
  });

  it("toggles inner dropdown menus closed on a second trigger click inside closed Shadow DOM", async () => {
    const more = await waitFor(
      async () =>
        (await shadowNodes()).find(
          (n) =>
            n.nodeName === "BUTTON" && (attr(n, "aria-label") === "More" || attr(n, "aria-label") === "更多"),
        ),
      "more button",
    );
    const { model: mb } = await probe.send("DOM.getBoxModel", { nodeId: more.nodeId });
    const mx = (mb.border[0] + mb.border[2]) / 2;
    const my = (mb.border[1] + mb.border[5]) / 2;
    const clickMore = async () => {
      await probe.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: mx, y: my });
      await probe.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: mx,
        y: my,
        button: "left",
        clickCount: 1,
      });
      await probe.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: mx,
        y: my,
        button: "left",
        clickCount: 1,
      });
    };

    const menuOpen = async () => (await shadowNodes()).some((n) => attr(n, "data-slot") === "menu-popup");
    await clickMore();
    try {
      const menu = await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-slot") === "menu-popup"),
        "more menu open",
      );
      // A menu collapsed by the 0x0 shadow host is a few px wide with wrapped items; a healthy
      // one is at least its 10rem minimum (160px, whatever the language) with one line per item.
      const { model: menuBox } = await probe.send("DOM.getBoxModel", { nodeId: menu.nodeId });
      expect(menuBox.width).toBeGreaterThanOrEqual(150);
      const items = (await shadowNodes()).filter((n) => attr(n, "data-slot") === "menu-item");
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const { model } = await probe.send("DOM.getBoxModel", { nodeId: item.nodeId });
        expect(model.height).toBeLessThan(40);
      }

      await clickMore();
      await waitFor(async () => !(await menuOpen()), "more menu closed on second trigger click");
    } finally {
      // Never leave the menu open for the next test: an open inner layer blocks its shortcuts.
      if (await menuOpen()) {
        await probe.send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await probe.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
      }
    }
  });

  it("focuses search on `/` but still lets `/` be typed into the search box", async () => {
    const pressKey = async (key: string, code: string, vk: number, text?: string) => {
      await probe.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
      });
      if (text) await probe.send("Input.dispatchKeyEvent", { type: "char", text });
      await probe.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
    };
    const input = await waitFor(
      async () => (await shadowNodes()).find((n) => n.nodeName === "INPUT"),
      "search input for slash",
    );
    const { object } = await probe.send("DOM.resolveNode", { nodeId: input.nodeId });
    const onInput = async (fn: string) =>
      (
        await probe.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: fn,
          returnByValue: true,
        })
      )?.result?.value;
    const state = () =>
      onInput(
        "function () { return { value: this.value, focused: this.getRootNode().activeElement === this }; }",
      );

    // Focus outside any field: `/` jumps to the search box without typing into it.
    await onInput("function () { this.blur(); }");
    expect(await state()).toEqual({ value: "alp", focused: false });
    await pressKey("/", "Slash", 191, "/");
    await waitFor(async () => (await state()).focused, "search focused by /");
    expect((await state()).value).toBe("alp");

    // Focus inside the search box: `/` is ordinary text.
    await onInput("function () { this.setSelectionRange(this.value.length, this.value.length); }");
    await pressKey("/", "Slash", 191, "/");
    await waitFor(async () => (await state()).value === "alp/", "slash typed into search");
    await pressKey("Backspace", "Backspace", 8);
    await waitFor(async () => (await state()).value === "alp", "slash removed again");
  });

  it("supports Esc back from SkillDetail and Esc to clear search before closing dialog", async () => {
    const pressEsc = async () => {
      await probe.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
      await probe.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
    };

    // Earlier test typed "alp" into search; Escape should clear search first while keeping dialog open.
    const input = await waitFor(
      async () => (await shadowNodes()).find((n) => n.nodeName === "INPUT"),
      "search input for Esc clear",
    );
    const { object } = await probe.send("DOM.resolveNode", { nodeId: input.nodeId });
    await probe.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { this.focus(); }",
    });
    await pressEsc();
    await waitFor(async () => {
      const v = await probe.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: "function () { return this.value; }",
        returnByValue: true,
      });
      return v?.result?.value === "";
    }, "search input cleared by Esc");
    expect((await shadowNodes()).some((n) => attr(n, "data-slot") === "dialog-popup")).toBe(true);

    // The list stays mounted behind the detail. Check the actual viewport and focus on return.
    await waitFor(async () => (await shadowText()).includes("e2e-skill-beta"), "full list after clearing");
    const row = await waitFor(
      async () => (await shadowNodes()).find((n) => attr(n, "aria-label") === "e2e-skill-alpha"),
      "first skill after filtering",
    );
    const { object: button } = await probe.send("DOM.resolveNode", { nodeId: row.nodeId });
    const listPosition = async () =>
      (
        await probe.send("Runtime.callFunctionOn", {
          objectId: button.objectId,
          functionDeclaration: `function () {
            return {
              top: this.closest('[data-slot="view-scroll"]').scrollTop,
              focused: this.getRootNode().activeElement === this,
              visible: this.getClientRects().length > 0
            };
          }`,
          returnByValue: true,
        })
      ).result.value;
    await probe.send("DOM.focus", { nodeId: row.nodeId });
    const before = await listPosition();
    expect(before.focused).toBe(true);
    expect(before.visible).toBe(true);
    await clickShadow("aria-label", "e2e-skill-alpha");
    await waitFor(
      async () => (await shadowNodes()).some((n) => attr(n, "data-slot") === "skill-detail"),
      "skill detail view",
    );
    await pressEsc();
    await waitFor(
      async () => !(await shadowNodes()).some((n) => attr(n, "data-slot") === "skill-detail"),
      "returned to skill stats list on Esc",
    );
    expect(await listPosition()).toEqual(before);
    expect((await shadowNodes()).some((n) => attr(n, "data-slot") === "dialog-popup")).toBe(true);
  });

  // Shared by the toolbar and list tests below.
  const descendants = (n: DomNode): DomNode[] => [n, ...(n.children ?? []).flatMap(descendants)];
  const bySlot = async (slot: string) => (await shadowNodes()).filter((n) => attr(n, "data-slot") === slot);
  const segment = async (slot: string, value: string) => {
    const [group] = await bySlot(slot);
    return group ? descendants(group).find((n) => attr(n, "data-value") === value) : undefined;
  };
  const pressed = async (slot: string, value: string) =>
    attr((await waitFor(() => segment(slot, value), `${slot}=${value}`)) as DomNode, "aria-pressed") ===
    "true";
  const listTab = async (value: string) =>
    textOf((await waitFor(() => segment("list-tabs", value), `${value} tab`)) as DomNode).trim();
  const resetButton = async () =>
    (await shadowNodes()).find((n) => ["Reset filters", "重置筛选"].includes(attr(n, "aria-label") ?? ""));
  const pressEscape = async () => {
    await probe.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await probe.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
  };

  it("allows keyboard inspection of daily chart values", async () => {
    const slider = async () => (await shadowNodes()).find((n) => attr(n, "type") === "range");
    const control = await waitFor(slider, "daily chart slider");
    await probe.send("DOM.focus", { nodeId: control.nodeId });
    const initial = attr(control, "aria-valuetext");
    expect(initial).toContain("Claude Code");
    for (const type of ["rawKeyDown", "keyUp"]) {
      await probe.send("Input.dispatchKeyEvent", {
        type,
        key: "ArrowLeft",
        code: "ArrowLeft",
        windowsVirtualKeyCode: 37,
      });
    }
    await waitFor(async () => {
      const next = await slider();
      return next && attr(next, "aria-valuetext") !== initial;
    }, "previous day selected");
    expect(attr((await slider()) as DomNode, "aria-valuetext")).toContain("Claude Code");

    // Keyboard focus stays put on resize. No pointer event will update a stale pixel offset.
    try {
      await probe.send("Emulation.setDeviceMetricsOverride", {
        width: 480,
        height: 860,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const [plot] = await bySlot("usage-chart");
      const tooltip = descendants(plot).find((n) => attr(n, "data-slot") === "chart-tooltip")!;
      const { model: plotBox } = await probe.send("DOM.getBoxModel", { nodeId: plot.nodeId });
      const { model: tipBox } = await probe.send("DOM.getBoxModel", { nodeId: tooltip.nodeId });
      expect(tipBox.border[0]).toBeGreaterThanOrEqual(plotBox.border[0] - 1);
      expect(tipBox.border[2]).toBeLessThanOrEqual(plotBox.border[2] + 1);
    } finally {
      await probe.send("Emulation.clearDeviceMetricsOverride");
      // Let the toolbar's ResizeObserver and sticky positioning settle before the next pointer test.
      await evalMain("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    }
  });

  it("keeps every filter in the toolbar: a source switch and one engine and trigger menu", async () => {
    // Summary cards and the chart legend only show numbers; nothing in them is clickable.
    const stats = await bySlot("stat");
    expect(stats).toHaveLength(4);
    for (const n of [...stats, ...(await bySlot("chart-legend"))]) {
      expect(descendants(n).some((d) => d.nodeName === "BUTTON")).toBe(false);
    }

    // Source: one switch for the whole page.
    expect(await pressed("source-filter", "all")).toBe(true);
    // Both e2e skills; waiting also lets the previous test's search reset finish reloading.
    const fullRanking = async () => /\b2$/.test(await listTab("ranking"));
    await waitFor(fullRanking, "full ranking");
    await realClick((await segment("source-filter", "plugin")) as DomNode);
    await waitFor(() => pressed("source-filter", "plugin"), "plugin source selected");
    // The invoked e2e skills are not installed (source unknown), so a plugin-only page has none.
    await waitFor(async () => /\b0$/.test(await listTab("ranking")), "ranking narrowed to plugins");
    expect(await listTab("unused")).toMatch(/\b1$/);
    await realClick((await waitFor(resetButton, "reset button")) as DomNode);
    await waitFor(() => pressed("source-filter", "all"), "all sources again");
    await waitFor(fullRanking, "ranking restored");

    // Engine and trigger share one menu; picking a trigger keeps it open and names it on the button.
    const button = async () => (await bySlot("engine-trigger-filter"))[0];
    const menuOpen = async () => (await bySlot("menu-popup")).length > 0;
    expect(textOf((await button()) as DomNode)).toMatch(/Engine · Trigger|引擎 · 触发/);
    await realClick((await button()) as DomNode);
    try {
      const items = await waitFor(async () => {
        const found = await bySlot("menu-radio-item");
        return found.length >= 5 && found;
      }, "engine and trigger options");
      const manual = items.find((n) => /^(Manual|手动)/.test(textOf(n).trim())) as DomNode;
      await realClick(manual);
      await waitFor(
        async () => /^(Manual|手动)$/.test(textOf((await button()) as DomNode).trim()),
        "button names the trigger",
      );
      expect(await menuOpen()).toBe(true);
      await pressEscape();
      await waitFor(async () => !(await menuOpen()), "filter menu closed");
    } finally {
      if (await menuOpen()) await pressEscape();
    }
    // The e2e invocations were all automatic.
    await waitFor(async () => /\b0$/.test(await listTab("ranking")), "ranking narrowed to manual");
    await realClick((await waitFor(resetButton, "reset button")) as DomNode);
    await waitFor(fullRanking, "ranking restored again");
    expect(textOf((await button()) as DomNode)).toMatch(/Engine · Trigger|引擎 · 触发/);
  });

  it("groups unused skills by source, with built-in skills collapsed", async () => {
    const groups = async () => (await bySlot("unused-group")).map((n) => attr(n, "data-source"));
    const toggle = async (source: string) => {
      const group = (await bySlot("unused-group")).find((n) => attr(n, "data-source") === source);
      return group ? descendants(group).find((n) => attr(n, "aria-expanded") !== undefined) : undefined;
    };

    await realClick((await segment("list-tabs", "unused")) as DomNode);
    await waitFor(async () => (await groups()).length === 3, "three unused groups");
    expect(await groups()).toEqual(["personal", "plugin", "system"]);
    let text = await shadowText();
    const totals = (await bySlot("stat")).map(textOf).join(" ");
    expect(totals).toMatch(/Personal 2 · Plugin 1 · Built-in 1|个人 2 · 插件 1 · 内置 1/);
    expect(text).toContain("idle-personal-a");
    expect(text).toContain("idle-plugin");
    expect(text).not.toContain("idle-system");
    expect(attr((await toggle("system")) as DomNode, "aria-expanded")).toBe("false");

    await realClick((await toggle("system")) as DomNode);
    await waitFor(async () => (await shadowText()).includes("idle-system"), "built-in group opened");

    // The choice survives a trip to another tab.
    await realClick((await segment("list-tabs", "ranking")) as DomNode);
    await waitFor(async () => !(await shadowText()).includes("idle-system"), "ranking shown");
    await realClick((await segment("list-tabs", "unused")) as DomNode);
    await waitFor(async () => (await shadowText()).includes("idle-system"), "built-in group still open");

    // A single group needs no toggle and is always open.
    await realClick((await segment("source-filter", "personal")) as DomNode);
    await waitFor(async () => (await groups()).join() === "personal", "personal group only");
    expect(await toggle("personal")).toBeUndefined();
    text = await shadowText();
    expect(text).toContain("idle-personal-b");
    expect(text).not.toContain("idle-plugin");
    await realClick((await segment("source-filter", "all")) as DomNode);
    await waitFor(async () => (await groups()).length === 3, "all groups again");
  });

  it("pins the toolbar and the list tabs to the top of the dialog while it scrolls", async () => {
    // A short window, so the unused list (built-in group still open) is taller than the dialog.
    await probe.send("Emulation.setDeviceMetricsOverride", {
      width: 800,
      height: 420,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      const [toolbar] = await bySlot("stats-toolbar");
      const { object } = await probe.send("DOM.resolveNode", { nodeId: toolbar.nodeId });
      const res = await probe.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        awaitPromise: true,
        returnByValue: true,
        functionDeclaration: `async function () {
          const toolbar = this;
          let scroller = toolbar.parentElement;
          while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
          const root = toolbar.getRootNode();
          const head = root.querySelector('[data-slot="stats-list-head"]');
          const card = root.querySelector('[data-slot="stats-list"]');
          const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const box = (el) => el.getBoundingClientRect();
          const measure = () => ({
            gap: box(toolbar).top - box(scroller).top,
            stuck: toolbar.hasAttribute("data-stuck"),
            headGap: box(head).top - box(toolbar).bottom,
            headStuck: head.hasAttribute("data-stuck"),
          });
          scroller.scrollTop = 0;
          await frames();
          const atTop = measure();
          // Scroll until the list card starts 24px above the toolbar's bottom edge.
          scroller.scrollTop += box(card).top - box(toolbar).bottom + 24;
          await frames();
          const scrolled = measure();
          scroller.scrollTop = 0;
          await frames();
          const back = measure();
          scroller.scrollTop = 80;
          return { atTop, scrolled, back };
        }`,
      });
      const { atTop, scrolled, back } = res.result.value;
      expect(atTop.stuck).toBe(false);
      expect(atTop.headStuck).toBe(false);
      // Pinned flush with the scroller's top edge: no strip of content shows above the toolbar.
      expect(scrolled.stuck).toBe(true);
      expect(Math.abs(scrolled.gap)).toBeLessThan(1);
      // The list tabs sit right below the toolbar, never under it.
      expect(scrolled.headStuck).toBe(true);
      expect(Math.abs(scrolled.headGap)).toBeLessThan(1);
      expect(back.stuck).toBe(false);

      await clickShadow("data-value", "about");
      await waitFor(async () => (await bySlot("about")).length, "settings tab");
      expect(await bySlot("view-scroll")).toHaveLength(1);
      await clickShadow("data-value", "skill-stats");
      const { result } = await probe.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: `function () { return this.closest('[data-slot="view-scroll"]').scrollTop; }`,
      });
      expect(result.value).toBe(80);
    } finally {
      await probe.send("Emulation.clearDeviceMetricsOverride");
    }
    await realClick((await segment("list-tabs", "ranking")) as DomNode);
  });

  // --- Session usage capsule (composer footer) and its popover ---
  const capsuleButton = async () =>
    (await shadowNodes()).find(
      (n) => n.nodeName === "BUTTON" && /^(Session usage|会话用量)/.test(attr(n, "aria-label") ?? ""),
    );
  const capsuleLabel = async () => attr((await capsuleButton()) ?? ({} as DomNode), "aria-label") ?? "";
  const capsuleParts = async () => {
    const button = await capsuleButton();
    return button ? descendants(button).flatMap((n) => attr(n, "data-part") ?? []) : [];
  };
  const popover = async () =>
    (await shadowNodes()).find((n) => attr(n, "data-t3host-usage-popover") !== undefined);
  const typeInto = async (node: DomNode, text: string) => {
    await probe.send("DOM.focus", { nodeId: node.nodeId });
    await probe.send("Input.insertText", { text });
  };
  const closeDialog = async () => {
    for (let i = 0; i < 4; i++) {
      if (!(await shadowNodes()).some((n) => attr(n, "data-t3host-dialog") !== undefined)) return;
      await pressEscape();
      await new Promise((r) => setTimeout(r, 300));
    }
  };

  it("shows a usage capsule left of the model picker for the thread on screen only", async () => {
    await closeDialog();
    // A desktop-sized window (cleared by the next test), so the composer has room for every part.
    await probe.send("Emulation.setDeviceMetricsOverride", {
      width: 1100,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    expect(await evalMain(`!!document.querySelector('[data-t3host-usage]')`)).toBe(false);
    await evalMain(`location.hash = '#/env-1/th-usage'`);
    await waitUntil(
      `!!document.querySelector('[data-chat-composer-footer-controls]')?.firstElementChild?.hasAttribute('data-t3host-usage')`,
    );
    expect(
      await evalMain(
        `document.querySelector('[data-t3host-usage]').nextElementSibling.hasAttribute('data-chat-provider-model-picker')`,
      ),
    ).toBe(true);
    // Its own closed shadow root: nothing for the page to read or restyle.
    expect(await evalMain(`document.querySelector('[data-t3host-usage]').shadowRoot`)).toBe(null);
    const label = await waitFor(async () => (await capsuleLabel()) || undefined, "capsule label");
    expect(label).toMatch(/Context 5%|上下文 5%/);
    expect(label).toMatch(/Last cache hit 75%|最近一轮缓存命中 75%/);
    // 2,000 output tokens over the 35 s the model worked: the 85 s of tools and approval are out.
    expect(label).toMatch(
      /Estimated output speed 57 tok\/s \(last measured turn\)|输出速度约 57 tok\/s（最近可测轮次）/,
    );
    // The GLM turn has no price, so the estimate is a floor ("+"), never a made-up $0.00.
    expect(label).toMatch(
      /Est\. cost \$0\.\d\d\+ \(some models unpriced\)|估算费用 \$0\.\d\d 起（部分模型未定价）/,
    );
    expect(await capsuleParts()).toEqual(["ctx", "tps", "cost", "ch"]);

    await evalMain(`location.hash = '#/env-1/draft-new-thread'`);
    await waitUntil(`!document.querySelector('[data-t3host-usage]')`);
    await evalMain(`location.hash = '#/env-1/th-usage'`);
    await waitUntil(`!!document.querySelector('[data-t3host-usage]')`);
  });

  it("keeps the capsule first through re-renders and gives up space before T3's controls", async () => {
    const firstIsCapsule = `document.querySelector('[data-chat-composer-footer-controls]').firstElementChild?.hasAttribute('data-t3host-usage')`;
    await evalMain(`(() => {
      const c = document.querySelector('[data-chat-composer-footer-controls]');
      c.append(c.querySelector('[data-t3host-usage]'));
    })()`);
    await waitUntil(firstIsCapsule);
    // React replacing the whole controls node.
    await evalMain(`(() => {
      const c = document.querySelector('[data-chat-composer-footer-controls]');
      const fresh = c.cloneNode(true);
      fresh.querySelector('[data-t3host-usage]')?.remove();
      c.replaceWith(fresh);
    })()`);
    await waitUntil(firstIsCapsule);
    expect(await evalMain(`document.querySelectorAll('[data-t3host-usage]').length`)).toBe(1);

    const picker = `document.querySelector('[data-chat-provider-model-picker] button')`;
    const fullPicker = await evalMain(`${picker}.getBoundingClientRect().width`);
    const seen: number[] = [];
    try {
      // Font metrics vary by OS. Leave only 12px beyond the native controls at the narrowest size.
      const tight = await evalMain(`(() => {
        const form = document.querySelector('[data-chat-composer-form]');
        const controls = document.querySelector('[data-chat-composer-footer-controls]');
        const more = controls.lastElementChild;
        return Math.ceil(form.getBoundingClientRect().width - controls.getBoundingClientRect().width
          + ${fullPicker} + more.getBoundingClientRect().width + 2 + 12);
      })()`);
      for (const width of [560, 420, 370, tight]) {
        await evalMain(`document.querySelector('[data-chat-composer-form]').style.width = '${width}px'`);
        await new Promise((r) => setTimeout(r, 200));
        // T3's model picker keeps its full width and an untruncated label.
        expect(await evalMain(`${picker}.getBoundingClientRect().width`)).toBeCloseTo(fullPicker, 0);
        expect(
          await evalMain(
            `(() => { const l = document.querySelector('[data-chat-provider-model-picker-label]'); return l.scrollWidth <= l.clientWidth; })()`,
          ),
        ).toBe(true);
        const hidden = await evalMain(
          `getComputedStyle(document.querySelector('[data-t3host-usage]')).display === 'none'`,
        );
        seen.push(hidden ? 0 : (await capsuleParts()).length);
      }
      await evalMain(`document.querySelector('[data-chat-composer-form]').style.width = ''`);
      await waitFor(async () => (await capsuleParts()).length === 4, "capsule restored");
    } finally {
      await evalMain(`document.querySelector('[data-chat-composer-form]').style.width = ''`);
      await probe.send("Emulation.clearDeviceMetricsOverride");
    }
    expect(seen[0]).toBeGreaterThanOrEqual(3);
    expect(seen.at(-1)).toBe(0);
    expect(seen.slice(1).every((n, i) => n <= (seen[i] as number))).toBe(true);
  });

  it("opens the usage popover from the capsule, and a custom price reprices it at once", async () => {
    await realClick((await waitFor(capsuleButton, "capsule")) as DomNode);
    await waitFor(popover, "usage popover", 20_000);
    const text = await shadowText();
    for (const re of [
      /Session usage|会话用量/,
      /Output speed|输出速度/,
      /57\s*tok\/s/,
      /Cache hit|缓存命中/,
      /40k \/ 828k/,
      /Hand-offs|引擎交接/,
      /Unpriced|未定价/,
    ]) {
      expect(text).toMatch(re);
    }
    for (const s of ["gemini-4-neon", "glm-5.4", "gpt-6.2-sol"]) {
      expect(text).toContain(s);
    }
    // Hand-offs read as engine icons in order; only the active engine is named.
    const handoffs = (await bySlot("usage-handoffs"))[0] as DomNode;
    expect(descendants(handoffs).flatMap((n) => attr(n, "data-provider") ?? [])).toEqual([
      "antigravity",
      "claude",
      "codex",
    ]);
    expect(textOf(handoffs)).toMatch(/Codex/);
    // Real keyboard navigation matters: the tooltip opens on focus-visible, not mouse focus.
    const [cost] = await bySlot("usage-cost");
    await probe.send("DOM.focus", { nodeId: cost.nodeId });
    for (const type of ["rawKeyDown", "keyUp"]) {
      await probe.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    }
    await waitFor(
      async () =>
        (await bySlot("tooltip-popup")).some(
          (tip) => /2,000.*35\s*(秒|s)/.test(textOf(tip)) && /85 秒|1 分 25 秒|1m 25s/.test(textOf(tip)),
        ),
      "speed breakdown on keyboard focus",
    );
    expect(attr((await capsuleButton()) as DomNode, "aria-expanded")).toBe("true");
    // A non-modal floating layer: T3's shortcuts stand back, the page stays usable.
    expect(await evalMain(`document.getElementById('t3host-root').getAttribute('role')`)).toBe("dialog");
    expect(
      await evalMain(`document.getElementById('t3host-root').hasAttribute('data-keybinding-capture')`),
    ).toBe(true);
    expect(await evalMain(`document.getElementById('t3host-root').hasAttribute('aria-modal')`)).toBe(false);

    const glmRow = () =>
      shadowNodes().then((nodes) => nodes.find((n) => attr(n, "data-model") === "glm-5.4"));
    const setPrice = descendants((await glmRow()) as DomNode).find(
      (n) => attr(n, "data-slot") === "set-price",
    );
    await realClick(setPrice as DomNode);
    const field = (key: string) =>
      waitFor(async () => (await shadowNodes()).find((n) => attr(n, "data-price-field") === key), key);
    await typeInto(await field("input"), "1");
    await typeInto(await field("output"), "4");
    await realClick(
      (await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-slot") === "save-price"),
        "save",
      )) as DomNode,
    );
    await waitFor(async () => attr((await glmRow()) as DomNode, "data-priced") === "true", "glm priced");
    await waitFor(
      async () => /(?:Est\. cost|估算费用) \$0\.\d\d(?!\+| 起)/.test(await capsuleLabel()),
      "capsule repriced",
    );
    const saved = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "t3host", "modules", "session-usage", "settings.json"), "utf8"),
    );
    expect(saved.prices["glm-5.4"]).toEqual({ input: 1, output: 4 });

    await pressEscape();
    await waitFor(async () => !(await popover()), "popover closed");
    await waitUntil(`!document.getElementById('t3host-root').hasAttribute('role')`);
    expect(attr((await capsuleButton()) as DomNode, "aria-expanded")).toBe("false");
  });

  it("shows live context without zero totals while the first turn is running", async () => {
    await evalMain(`location.hash = '#/env-1/th-first'`);
    await waitFor(
      async () => /(?:Context 19%|上下文 19%).*(?:running|运行中)/.test(await capsuleLabel()),
      "first context report",
    );
    expect(await capsuleParts()).toEqual(["ctx"]);
    await realClick(await waitFor(capsuleButton, "context capsule"));
    const panel = await waitFor(popover, "context-only popover");
    expect(textOf(panel)).toMatch(/157k \/ 828k/);
    expect(textOf(panel)).toMatch(/尚未上报|hasn't reported/);
    expect(await bySlot("usage-headline")).toHaveLength(0);
    expect(await bySlot("usage-tokens")).toHaveLength(0);
    await pressEscape();
    await waitFor(async () => !(await popover()), "closed context popover");
  });

  it("follows a running turn live, then stops when it settles", async () => {
    await evalMain(`location.hash = '#/env-1/th-live'`);
    await waitFor(
      async () => /(?:Context 10%|上下文 10%).*(?:running|运行中)/.test(await capsuleLabel()),
      "live capsule",
    );
    expect(await capsuleLabel()).toMatch(/Last cache hit 0%|最近一轮缓存命中 0%/);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(tmpDir, "statev2.sqlite"));
    try {
      db.prepare(
        `UPDATE orchestration_v2_projection_provider_turns SET payload_json = ? WHERE thread_id = 'th-live' AND status = 'running'`,
      ).run(
        JSON.stringify({
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 2_000,
            cachedInputTokens: 1_500,
            outputTokens: 50,
          },
        }),
      );
      await waitFor(
        async () => /Last cache hit 75%|最近一轮缓存命中 75%/.test(await capsuleLabel()),
        "live update",
        10_000,
      );
      db.prepare(
        `UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE thread_id = 'th-live'`,
      ).run();
      db.prepare(
        `UPDATE orchestration_v2_projection_provider_turns SET status = 'completed', completed_at = ? WHERE thread_id = 'th-live'`,
      ).run(new Date().toISOString());
      await waitFor(async () => !/running|运行中/.test(await capsuleLabel()), "turn settled", 10_000);
    } finally {
      db.close();
    }
  });

  it("guides Cage setup and separates login errors from real quota values", async () => {
    await closeDialog();
    await probe.send("Emulation.setDeviceMetricsOverride", {
      width: 1080,
      height: 940,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const click = async (key: string, attrName = "data-slot") =>
      realClick(
        (await waitFor(
          async () => (await shadowNodes()).find((n) => attr(n, attrName) === key),
          key,
        )) as DomNode,
      );
    const capture = async (name: string) => {
      if (!process.env.T3HOST_CAGE_SHOTS) return;
      await new Promise((resolve) => setTimeout(resolve, 350));
      const { data } = await probe.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(process.env.T3HOST_CAGE_SHOTS, name + ".png"), Buffer.from(data, "base64"));
    };
    try {
      await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
      await click("claude-cage", "data-value");
      await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-slot") === "cage-prepare"),
        "prepare action",
      );
      await capture("setup");
      await click("cage-prepare");
      await clickShadow("data-slot", "confirm");
      expect(cage.stage).toBe("launcher");
      await click("confirm");
      await waitFor(async () => (await shadowText()).includes("t3host-claude.exe"), "registration fields");
      await capture("registration");
      cage.stage = "check";
      await click("cage-refresh");
      await clickShadow("data-slot", "cage-check");
      expect(cageChecks).toBe(0);
      await click("cage-check");
      await waitFor(async () => /Sign-in required|需确认登录/.test(await shadowText()), "identity warning");
      await capture("identity");
      await click("cage-check");
      await waitFor(
        async () => (await shadowText()).includes("68%") && (await shadowText()).includes("52%"),
        "limits",
      );
      expect(cageChecks).toBe(2);
      // Opt-in remote/mobile probe refresh switch: enabling requires a trusted dialog confirm; disabling acts at once.
      const probeSwitch = async () =>
        (await shadowNodes()).find((n) => attr(n, "data-slot") === "cage-probe-refresh-switch");
      expect(attr((await probeSwitch()) as DomNode, "aria-checked")).toBe("false");
      await click("cage-probe-refresh-switch");
      await clickShadow("data-slot", "confirm");
      expect(cage.probeQuota?.enabled).toBe(false);
      await click("confirm");
      await waitFor(
        async () => attr((await probeSwitch()) as DomNode, "aria-checked") === "true",
        "probe refresh enabled",
      );
      expect(cage.probeQuota?.enabled).toBe(true);
      await click("cage-probe-refresh-switch");
      await waitFor(
        async () => attr((await probeSwitch()) as DomNode, "aria-checked") === "false",
        "probe refresh disabled",
      );
      expect(cage.probeQuota?.enabled).toBe(false);
      await capture("verified");
      // Hold the local RPC so a fast machine cannot hide a loading state on return.
      for (const reopen of [false, true]) {
        if (reopen) await closeDialog();
        else await click("about", "data-value");
        const reads = cageReads;
        let release!: () => void;
        holdCageStatus = new Promise<void>((resolve) => {
          release = resolve;
        });
        try {
          if (reopen) await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
          await click("claude-cage", "data-value");
          await waitFor(async () => cageReads > reads, "background status refresh");
          const nodes = await shadowNodes();
          expect(nodes.some((n) => attr(n, "data-slot") === "cage-checked-at")).toBe(true);
          const [panel] = nodes.filter((n) => attr(n, "data-slot") === "view-scroll");
          const content = descendants(panel);
          const view = content.find((n) => attr(n, "data-slot") === "cage-view")!;
          expect(attr(view, "aria-busy")).toBe("false");
          for (const slot of ["cage-refresh", "cage-check"]) {
            const button = content.find((n) => attr(n, "data-slot") === slot)!;
            expect(attr(button, "disabled")).toBeUndefined();
            expect(descendants(button).some((n) => attr(n, "class")?.includes("animate-spin"))).toBe(false);
          }
          expect(await shadowText()).toContain("68%");
          expect(await shadowText()).not.toMatch(/Ready to use|可以使用/);
          expect(cageChecks).toBe(2);
          if (reopen) cage.issue = "offline";
        } finally {
          holdCageStatus = undefined;
          release();
        }
        if (!reopen)
          await waitFor(async () => /Ready to use|可以使用/.test(await shadowText()), "renewed lease");
      }
      await waitFor(
        async () => /network check failed|网络未通过检查/.test(await shadowText()),
        "offline warning",
      );
      expect((await shadowNodes()).some((n) => attr(n, "data-slot") === "cage-check")).toBe(false);
      expect(await shadowText()).not.toContain("68%");
      await capture("offline");
      delete cage.issue;
      await click("cage-refresh");
      await click("cage-check");
      await waitFor(async () => (await shadowText()).includes("68%"), "verified again");
      await probe.send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 740,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await evalMain("document.documentElement.classList.add('dark')");
      await capture("narrow");
      const scroller = (await shadowNodes()).find((n) => attr(n, "data-slot") === "view-scroll")!;
      const { object } = await probe.send("DOM.resolveNode", { nodeId: scroller.nodeId });
      const { result } = await probe.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: "function(){return this.scrollWidth - this.clientWidth}",
      });
      expect(result.value).toBeLessThanOrEqual(1);
    } finally {
      await probe.send("Emulation.clearDeviceMetricsOverride");
      await evalMain("document.documentElement.classList.remove('dark')");
      await closeDialog();
    }
  });

  it("turns the capsule off and on from Settings, at once", async () => {
    await evalMain(`location.hash = '#/env-1/th-usage'`);
    await waitUntil(`!!document.querySelector('[data-t3host-usage]')`);
    await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
    await realClick(
      (await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-value") === "about"),
        "about tab",
      )) as DomNode,
    );
    const toggle = () =>
      waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-t3host-setting") === "capsule"),
        "capsule switch",
        20_000,
      );
    await realClick((await toggle()) as DomNode);
    await waitUntil(`!document.querySelector('[data-t3host-usage]')`);
    const settingsFile = path.join(tmpDir, "t3host", "modules", "session-usage", "settings.json");
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).capsule).toBe(false);
    await realClick((await toggle()) as DomNode);
    await waitUntil(`!!document.querySelector('[data-t3host-usage]')`);
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).capsule).toBe(true);
    await realClick(
      (await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-value") === "skill-stats"),
        "stats tab",
      )) as DomNode,
    );
    await closeDialog();
  });

  it("checks for updates and installs from Settings, only when asked", async () => {
    const dataDir = path.join(tmpDir, "t3host");
    const stateFile = path.join(dataDir, "update.json");
    fs.rmSync(stateFile, { force: true });
    await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
    await realClick(
      (await waitFor(
        async () => (await shadowNodes()).find((n) => attr(n, "data-value") === "about"),
        "about tab",
      )) as DomNode,
    );
    // Node ids go stale on every DOM snapshot: look a control up right before clicking it.
    const check = async () =>
      (await waitFor(async () => (await bySlot("update-check"))[0], "check button")) as DomNode;
    await check();
    // Opening the view checks nothing.
    expect(await bySlot("update-status")).toHaveLength(0);
    expect(fs.existsSync(stateFile)).toBe(false);
    const rowText = async () => textOf((await bySlot("update"))[0]);
    expect(await rowText()).toContain("GitHub Releases");
    expect(await bySlot("update-command")).toHaveLength(0);
    expect(await rowText()).not.toMatch(/checkout[\\/]|git remote|git 远端|git pull/);

    const status = async () => (await bySlot("update-status"))[0];
    const statusText = async () => {
      const node = await status();
      return node ? `${attr(node, "data-tone")}: ${textOf(node)}` : "";
    };
    await realClick(await check());
    await waitFor(
      async () => /^muted: .*GitHub Releases/.test(await statusText()),
      "checking GitHub Releases",
    );
    await waitFor(async () => /^info: .*0\.3\.0/.test(await statusText()), "update found");
    expect(await statusText()).toContain("GitHub Releases");
    expect(await bySlot("update-command")).toHaveLength(0);
    expect(await statusText()).toMatch(/just now|刚刚/);

    // The confirmation says what will run; cancelling installs nothing.
    const install = async () =>
      (await waitFor(async () => (await bySlot("update-install"))[0], "update button")) as DomNode;
    const confirmOpen = async () => /Update T3Host\?|更新 T3Host？/.test(await shadowText());
    await realClick(await install());
    await waitFor(confirmOpen, "confirm dialog");
    const confirmation = await shadowText();
    expect(confirmation).toContain("SHA-256");
    expect(confirmation).toMatch(/private copy|私有副本/);
    expect(confirmation).not.toMatch(/git pull|npm ci|npm run build/);
    const button = (label: RegExp) =>
      waitFor(
        async () =>
          (await shadowNodes()).find((n) => n.nodeName === "BUTTON" && label.test(textOf(n).trim())),
        String(label),
      ) as Promise<DomNode>;
    await realClick(await button(/^(Cancel|取消)$/));
    await waitFor(async () => !(await confirmOpen()), "confirm closed");
    expect(installsStarted).toBe(0);
    const checked = JSON.parse(fs.readFileSync(stateFile, "utf8")).job;
    expect(checked.kind).toBe("check");
    expect(checked.result.latest).toBe("0.3.0");

    await realClick(await install());
    await waitFor(confirmOpen, "confirm dialog");
    const confirm = (await waitFor(
      async () => (await shadowNodes()).find((n) => attr(n, "data-slot") === "confirm"),
      "confirm button",
    )) as DomNode;
    await realClick(confirm);
    await waitFor(async () => /^muted: .*GitHub Release v0\.3\.0/.test(await statusText()), "progress");
    expect(installsStarted).toBe(1);
    expect(await bySlot("update-check")).toHaveLength(0);

    // What the detached `t3host update` records once it has hot-swapped the bridge.
    const job = JSON.parse(fs.readFileSync(stateFile, "utf8")).job;
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        job: {
          ...job,
          finishedAt: new Date().toISOString(),
          result: { ...checked.result, updated: true, hotSwapped: true },
        },
      }),
    );
    await waitFor(
      async () =>
        /^success: (Updated to v?0\.3\.0 and switched over|已更新到 v?0\.3\.0，已切换)/.test(
          await statusText(),
        ),
      "update done",
    );
    expect((await bySlot("update-check")).length).toBe(1);
    await closeDialog();
  });

  it("follows T3's dark mode", async () => {
    await evalMain(`document.documentElement.classList.add('dark')`);
    await waitFor(
      async () =>
        (await shadowNodes()).some(
          (n) => attr(n, "data-t3host-theme") !== undefined && /\bdark\b/.test(attr(n, "class") ?? ""),
        ),
      "dark theme mirror",
    );
    await evalMain(`document.documentElement.classList.remove('dark')`);
  });

  it("ignores dispose events forged by page scripts", async () => {
    await evalMain(`document.dispatchEvent(new CustomEvent("t3host:dispose"))`);
    await new Promise((r) => setTimeout(r, 100));
    expect(await evalMain(`document.querySelectorAll('[data-t3host-btn]').length`)).toBe(1);
    expect(await evalMain(`!!document.getElementById('t3host-root')`)).toBe(true);
  });

  it("says on the footer button that an update from the app finished, once", async () => {
    const stateFile = path.join(tmpDir, "t3host", "update.json");
    const job = {
      kind: "install",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
    };
    fs.writeFileSync(stateFile, JSON.stringify({ job }));
    const tipText = () => evalMain(`document.querySelector('.t3host-tip[data-show]')?.textContent ?? ''`);
    const reload = async () => {
      const reads = updateReads;
      await probe.send("Page.enable");
      await evalMain("window.beforeUpdateReload = true");
      await probe.send("Page.reload", {});
      await waitUntil(`!window.beforeUpdateReload && !!document.querySelector('[data-t3host-btn="menu"]')`);
      // The new boot script must observe the job before the fixture marks it complete.
      await waitFor(async () => updateReads > reads, "update status after reload");
    };
    // A hot swap looks like this to the page: the new bridge injects the boot script again
    // while the update job is still finishing.
    await reload();
    expect(await tipText()).toBe("");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        job: {
          ...job,
          finishedAt: new Date().toISOString(),
          result: {
            channel: "copy",
            packageDir: path.join(tmpDir, "t3host", "app", "0.3.0"),
            current: "0.2.0",
            latest: "0.3.0",
            updateAvailable: true,
            updated: true,
            hotSwapped: true,
            command: "t3host update",
            ok: true,
          },
        },
      }),
    );
    await waitFor(
      async () => /^(T3Host updated to 0\.3\.0|T3Host 已更新到 0\.3\.0)$/.test(String(await tipText())),
      "update tip",
    );
    // A later reload says nothing.
    await reload();
    await new Promise((r) => setTimeout(r, 2500));
    expect(await tipText()).toBe("");
  });

  it("re-mounts after a reload without leaking into the main world", async () => {
    await probe.send("Page.enable");
    await probe.send("Page.reload", {});
    await new Promise((r) => setTimeout(r, 300));
    await waitUntil(`!!document.querySelector('[data-t3host-btn="menu"]')`);
    expect(await evalMain("typeof window.__t3hostBridge")).toBe("undefined");
    // The route survives the reload, and so does the capsule.
    await waitUntil(`!!document.querySelector('[data-t3host-usage]')`);
  });

  it("removes every trace when the bridge disposes it", async () => {
    const contexts: Array<{ id: number; name: string; auxData?: { frameId?: string } }> = [];
    probe.on("Runtime.executionContextCreated", (p) => contexts.push(p.context));
    await probe.send("Runtime.enable");
    const { frameTree } = await probe.send("Page.getFrameTree");
    // The world also exists in subframes (where the boot script exits early): pick the top frame.
    const world = await waitFor(
      async () => contexts.find((c) => c.name === "t3host" && c.auxData?.frameId === frameTree.frame.id),
      "private world",
    );
    await evalMain(`document.querySelector('[data-t3host-btn="menu"]').click()`);
    await waitUntil(`!!document.getElementById('t3host-root')`, 20_000);
    await probe.send("Runtime.evaluate", { expression: DISPOSE_EXPRESSION, contextId: world.id });
    await waitUntil(
      `!document.querySelector('[data-t3host-btn]') && !document.getElementById('t3host-root') && !document.querySelector('[data-t3host-usage]')`,
    );
    expect(await evalMain(`!!document.getElementById('t3host-properties')`)).toBe(false);
  });
});

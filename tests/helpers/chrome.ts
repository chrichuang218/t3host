// Locates and drives a local Chrome/Chromium for E2E tests (skipped gracefully when absent).

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listCdpTargets } from "../../src/cdp/targets";

export function findChrome(): string | null {
  if (process.env.T3HOST_E2E === "0") return null;
  const env = process.env.T3HOST_E2E_CHROME || process.env.CHROME_PATH;
  const candidates = env ? [env] : [];
  if (process.platform === "win32") {
    for (const base of [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ]) {
      if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    );
  }
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

export interface ChromeHandle {
  port: number;
  process: ChildProcess;
  close(): Promise<void>;
}

export async function launchChrome(exe: string, port: number, url: string): Promise<ChromeHandle> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-e2e-chrome-"));
  const args = [
    "--headless=new",
    "--window-size=1280,900",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    url,
  ];
  if (process.platform === "linux") args.unshift("--no-sandbox");
  const child = spawn(exe, args, { stdio: "ignore" });

  async function close() {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    }
    // Chrome helpers can still be flushing the profile after the parent exits.
    await fs.promises.rm(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }

  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await listCdpTargets(port, { timeoutMs: 800 })).some((t) => t.url.startsWith(url))) break;
    } catch {}
    if (Date.now() > deadline) {
      await close();
      throw new Error("Chrome did not expose the test page over CDP in time");
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  return {
    port,
    process: child,
    close,
  };
}

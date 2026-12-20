import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  execOpenCommand,
  openCommandSpec,
  openDirectoryWithSystem,
  openUrlWithSystem,
  WINDOWS_OPEN_OK,
} from "../../src/core/open";

describe("openCommandSpec", () => {
  it("opens long OAuth URLs on Windows via non-detached hidden PowerShell with a launch sentinel", () => {
    const padding = "a".repeat(420);
    const url = `http://127.0.0.1:43123/oauth/mcp/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Foauth%2Fcallback&code_challenge=${padding}&state=s$(whoami)&scope=orchestration%3Aread+orchestration%3Aoperate`;
    expect(url.length).toBeGreaterThan(500);
    const spec = openCommandSpec(url, "win32", {
      SystemRoot: "C:\\Windows",
    });
    expect(spec.cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(spec.detached).toBe(false);
    expect(spec.expectedStdout).toBe(WINDOWS_OPEN_OK);
    expect(spec.args.join(" ")).not.toContain(url);
    expect(spec.args.join(" ")).toContain("Remove-Item Env:T3HOST_OPEN_TARGET");
    expect(spec.args.join(" ")).toContain(WINDOWS_OPEN_OK);
    expect(spec.env.T3HOST_OPEN_TARGET).toBe(url);
  });

  it("uses open on macOS and xdg-open on Linux", () => {
    expect(openCommandSpec("http://127.0.0.1:9000", "darwin", {})).toMatchObject({
      cmd: "open",
      args: ["http://127.0.0.1:9000"],
      detached: true,
    });
    expect(openCommandSpec("http://127.0.0.1:9000", "linux", {})).toMatchObject({
      cmd: "xdg-open",
      args: ["http://127.0.0.1:9000"],
      detached: true,
    });
  });
});

describe("open target validation and error redaction", () => {
  it("rejects non-http(s) URLs and non-directory paths", async () => {
    for (const bad of [
      "file:///C:/Windows/System32/cmd.exe",
      "javascript:alert(1)",
      "calc.exe",
      "-NoExit",
      "http://127.0.0.1:9000/\nfoo",
      "http://127.0.0.1:9000/\tfoo",
      "http://127.0.0.1:9000/\u001ffoo",
      "http://127.0.0.1:9000/\u007ffoo",
    ]) {
      await expect(openUrlWithSystem(bad)).rejects.toThrow();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-open-val-"));
    try {
      const file = path.join(dir, "file.txt");
      fs.writeFileSync(file, "x");
      await expect(openDirectoryWithSystem(file)).rejects.toThrow("Target is not an existing directory.");
      const missing = path.join(dir, "missing-secret-folder");
      let missingErr: unknown;
      try {
        await openDirectoryWithSystem(missing);
      } catch (e) {
        missingErr = e;
      }
      expect(missingErr).toBeInstanceOf(Error);
      expect((missingErr as Error).message).toBe("Target is not an existing directory.");
      expect((missingErr as Error).message).not.toContain("missing-secret-folder");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects with a redacted error when the helper binary cannot be spawned", async () => {
    const missingRoot = path.join(os.tmpdir(), `t3host-no-root-${Date.now()}`);
    const secretUrl =
      "http://127.0.0.1:43123/oauth/mcp/authorize?state=super-secret-state&code_challenge=super-secret-challenge";
    let err: unknown;
    try {
      await openUrlWithSystem(secretUrl, {
        platform: "win32",
        baseEnv: { SystemRoot: missingRoot },
        timeoutMs: 3000,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).not.toContain("super-secret-state");
    expect(msg).not.toContain("super-secret-challenge");
    expect(msg).not.toContain("127.0.0.1");
  });

  it("rejects non-zero exit codes for detached non-Windows open handlers and resolves on clean exit or grace timeout", async () => {
    await expect(
      execOpenCommand(
        {
          cmd: process.execPath,
          args: ["-e", "process.exit(3)"],
          env: process.env,
          detached: true,
        },
        { timeoutMs: 5000, detachedGraceMs: 2000 },
      ),
    ).rejects.toThrow("System open handler did not confirm launch.");

    await expect(
      execOpenCommand(
        {
          cmd: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: process.env,
          detached: true,
        },
        { timeoutMs: 5000, detachedGraceMs: 2000 },
      ),
    ).resolves.toBeUndefined();

    // Long-lived helper (e.g. xdg-open keeping browser attached) settles after detachedGraceMs without hanging.
    await expect(
      execOpenCommand(
        {
          cmd: process.execPath,
          args: ["-e", "setTimeout(() => {}, 400)"],
          env: process.env,
          detached: true,
        },
        { timeoutMs: 5000, detachedGraceMs: 120 },
      ),
    ).resolves.toBeUndefined();
  });

  it.skipIf(process.platform !== "win32")(
    "actually invokes the Windows ShellExecute target without inheriting T3HOST_OPEN_TARGET",
    async () => {
      const csc = path.win32.join(
        process.env.SystemRoot || "C:\\Windows",
        "Microsoft.NET",
        "Framework64",
        "v4.0.30319",
        "csc.exe",
      );
      if (!fs.existsSync(csc)) return;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-open-win-"));
      try {
        const marker = path.join(dir, "invoked.txt");
        const src = path.join(dir, "probe.cs");
        const exe = path.join(dir, "probe.exe");
        fs.writeFileSync(
          src,
          `using System;
using System.IO;
static class Probe {
  static void Main() {
    var target = Environment.GetEnvironmentVariable("T3HOST_OPEN_TARGET") ?? "unset";
    File.WriteAllText(${JSON.stringify(marker)}, target);
  }
}
`,
        );
        execFileSync(csc, ["/nologo", "/target:winexe", `/out:${exe}`, src], { windowsHide: true });

        const spec = openCommandSpec(exe, "win32");
        await execOpenCommand(spec, { timeoutMs: 10_000 });
        await vi.waitFor(() => expect(fs.readFileSync(marker, "utf8")).toBe("unset"), { timeout: 5000 });

        const missingSpec = openCommandSpec(path.join(dir, "does-not-exist.exe"), "win32", process.env);
        await expect(execOpenCommand(missingSpec, { timeoutMs: 10_000 })).rejects.toThrow();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

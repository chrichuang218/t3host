import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../../src/core/exec";
import { redactDeep, redactText } from "../../src/core/redact";
import { createDialogs } from "../../src/host/dialogs";

describe("redaction", () => {
  it("removes home paths, user names, thread routes and secrets", () => {
    const opts = { home: "C:\\Users\\Alice", user: "Alice" };
    const text = redactText(
      'C:\\Users\\Alice\\.t3host\\x and C:/Users/Alice/y and D:\\alice\\z t3code://app/#/env-1/thread-9 "nonce": "abcdefghijklmnop" Bearer abcdefghijklmnop',
      opts,
    );
    expect(text).not.toMatch(/Alice/i);
    expect(text).toContain("~\\.t3host");
    expect(text).toContain("~/y");
    expect(text).toContain("t3code://app/#<route>");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(redactDeep({ nonce: "x", nested: ["C:\\Users\\Alice"] }, opts)).toEqual({
      nonce: "<redacted>",
      nested: ["~"],
    });
  });
});

describe("dialogs", () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runReturning =
    (result: { code: number; stdout?: string }, available: string[] = []): CommandRunner =>
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "sh") {
        const name = args[1].replace("command -v ", "");
        return {
          code: available.includes(name) ? 0 : 1,
          stdout: available.includes(name) ? `/usr/bin/${name}` : "",
          stderr: "",
        };
      }
      return { code: result.code, stdout: result.stdout ?? "", stderr: "" };
    };

  it("auto-confirms with --yes", async () => {
    const d = createDialogs({ assumeYes: true, log: () => {} });
    await expect(d.confirm({ message: "restart?" })).resolves.toBe(true);
  });

  it("uses a TopMost MessageBox on Windows", async () => {
    const d = createDialogs({
      interactive: false,
      platform: "win32",
      run: runReturning({ code: 0, stdout: "Yes\r\n" }),
    });
    await expect(d.confirm({ message: "restart?" })).resolves.toBe(true);
    const ps = calls.at(-1);
    const script = Buffer.from(ps?.args.at(-1) ?? "", "base64").toString("utf16le");
    expect(script).toContain("TopMost = $true");
    expect(script).toContain("'YesNo'");
    const no = createDialogs({
      interactive: false,
      platform: "win32",
      run: runReturning({ code: 0, stdout: "No" }),
    });
    await expect(no.confirm({ message: "restart?" })).resolves.toBe(false);
  });

  it("treats a cancelled macOS dialog as no", async () => {
    const d = createDialogs({ interactive: false, platform: "darwin", run: runReturning({ code: 1 }) });
    await expect(d.confirm({ message: "restart?" })).resolves.toBe(false);
  });

  it("never assumes yes on Linux without a dialog tool", async () => {
    const d = createDialogs({
      interactive: false,
      platform: "linux",
      run: runReturning({ code: 0 }, ["notify-send"]),
      log: () => {},
    });
    await expect(d.confirm({ message: "restart?" })).resolves.toBe(false);
    expect(calls.at(-1)?.cmd).toBe("notify-send");
    const z = createDialogs({
      interactive: false,
      platform: "linux",
      run: runReturning({ code: 0 }, ["zenity"]),
    });
    await expect(z.confirm({ message: "restart?" })).resolves.toBe(true);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFileLogger, rotateLog } from "../../src/core/log";

describe("log rotation", () => {
  it("moves an oversized log to .1 and keeps appending", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-log-"));
    try {
      const logPath = path.join(dir, "launch.log");
      fs.writeFileSync(logPath, "x".repeat(50));
      rotateLog(logPath, 10);
      expect(fs.existsSync(`${logPath}.1`)).toBe(true);
      expect(fs.existsSync(logPath)).toBe(false);
      const log = createFileLogger(logPath);
      log("hello", new Error("boom"));
      expect(fs.readFileSync(logPath, "utf8")).toMatch(/hello Error: boom/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

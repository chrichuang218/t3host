import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostLanguageForTests } from "../../src/core/i18n";
import { createStartupRecorder } from "../../src/core/startup-record";
import { type DoctorDeps, formatDiagnosticReport, formatDoctor, runDoctor } from "../../src/host/doctor";
import { createMockStateDb } from "../helpers/statedb";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-doctor-"));
  setHostLanguageForTests("en");
});
afterEach(() => {
  setHostLanguageForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const deps = (
  procs: Array<{ pid: number; ppid: number; commandLine: string }>,
  live: number[] = [],
): DoctorDeps => ({
  probe: {
    listT3MainProcesses: async () => procs,
    gracefulClose: async () => ({ requested: false, detail: "" }),
  },
  findExe: () => "/opt/t3code",
  cdpAlive: async (p) => live.includes(p),
});

describe("doctor", () => {
  it("explains a T3 Code that runs without T3Host and an unset install", async () => {
    const dbPath = path.join(dir, "statev2.sqlite");
    createMockStateDb(dbPath).close();
    const r = createStartupRecorder("launch", dir);
    r.stage("spawn", false, "child exited");
    r.finish("spawn-failed");

    const report = await runDoctor(deps([{ pid: 1, ppid: 0, commandLine: "/opt/t3code" }]), {
      dataDir: dir,
      dbPath,
    });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.install.status).toBe("warn");
    expect(byId["t3-app"].status).toBe("ok");
    expect(byId["t3-process"].status).toBe("warn");
    expect(byId.bridge.status).toBe("info");
    expect(byId.statedb.status).toBe("ok");
    expect(byId["data-dir"].status).toBe("ok");
    expect(byId["last-startup"]).toMatchObject({ status: "warn", detail: "spawn: child exited" });
    expect(formatDoctor(report)).toMatch(/warning/);
  });

  it("flags an incompatible database schema", async () => {
    const dbPath = path.join(dir, "statev2.sqlite");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE something_else (x)");
    db.close();
    const report = await runDoctor(deps([]), { dataDir: dir, dbPath });
    const statedb = report.checks.find((c) => c.id === "statedb");
    expect(statedb?.status).toBe("fail");
    expect(statedb?.detail).toContain("orchestration_v2_projection_threads");
  });

  it("writes a redacted diagnostic report", async () => {
    const report = await runDoctor(deps([]), { dataDir: dir, dbPath: path.join(dir, "missing.sqlite") });
    const md = formatDiagnosticReport(report);
    expect(md).toContain("T3Host diagnostic report");
    expect(md).not.toContain(os.homedir());
  });
});

import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireRuntimeLock,
  clearRuntimeDescriptor,
  newNonce,
  RUNTIME_SCHEMA_VERSION,
  type RuntimeDescriptor,
  readRuntimeDescriptor,
  runtimePaths,
  writeRuntimeDescriptor,
} from "../../src/core/runtime";
import {
  createStartupRecorder,
  MAX_STARTUP_RECORDS,
  readStartupRecords,
} from "../../src/core/startup-record";
import { tempDataDir } from "../helpers/fake-host";

let dir: string;
beforeEach(() => {
  dir = tempDataDir();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const desc = (pid: number): RuntimeDescriptor => ({
  schemaVersion: RUNTIME_SCHEMA_VERSION,
  pid,
  version: "t",
  startedAt: new Date().toISOString(),
  controlPort: 4000,
  nonce: newNonce(),
  phase: "running",
  mode: "launch",
  cdpPort: 9222,
  t3Exe: null,
});

describe("runtime lock", () => {
  it("is exclusive while the owner lives and is taken over once it is gone", () => {
    let alive = true;
    const isAlive = () => alive;
    const a = acquireRuntimeLock(dir, { isAlive, pid: 111 });
    expect(a).not.toBeNull();
    expect(acquireRuntimeLock(dir, { isAlive, pid: 222 })).toBeNull();
    alive = false;
    const b = acquireRuntimeLock(dir, { isAlive, pid: 222 });
    expect(b).not.toBeNull();
    // The previous owner must not delete the new owner's lock.
    a?.release();
    expect(fs.existsSync(runtimePaths(dir).lock)).toBe(true);
    b?.release();
    expect(fs.existsSync(runtimePaths(dir).lock)).toBe(false);
  });
});

describe("runtime descriptor", () => {
  it("round-trips, rejects malformed files and only clears its own entry", () => {
    writeRuntimeDescriptor(desc(10), dir);
    expect(readRuntimeDescriptor(dir)?.pid).toBe(10);
    if (process.platform !== "win32") {
      expect(fs.statSync(runtimePaths(dir).descriptor).mode & 0o777).toBe(0o600);
    }
    clearRuntimeDescriptor(11, dir);
    expect(readRuntimeDescriptor(dir)?.pid).toBe(10);
    clearRuntimeDescriptor(10, dir);
    expect(readRuntimeDescriptor(dir)).toBeNull();

    fs.writeFileSync(runtimePaths(dir).descriptor, JSON.stringify({ ...desc(1), nonce: "short" }));
    expect(readRuntimeDescriptor(dir)).toBeNull();
  });
});

describe("startup records", () => {
  it("keeps the newest records with timed stages", () => {
    let t = 0;
    for (let i = 0; i < MAX_STARTUP_RECORDS + 3; i++) {
      const r = createStartupRecorder("launch", dir, { now: () => new Date(1_700_000_000_000 + t++ * 10) });
      r.stage("lock");
      r.stage("spawn", false, `#${i}`);
      r.finish("spawn-failed");
    }
    const records = readStartupRecords(dir);
    expect(records).toHaveLength(MAX_STARTUP_RECORDS);
    expect(records[0].stages[1]).toMatchObject({
      name: "spawn",
      ok: false,
      detail: `#${MAX_STARTUP_RECORDS + 2}`,
    });
    expect(records[0].stages[1].ms).toBeGreaterThan(0);
  });
});

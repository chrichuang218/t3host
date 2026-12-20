// Single-instance runtime descriptor (`~/.t3host/runtime.json`) and launcher lock.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFileAtomic } from "./json-file";
import { defaultDataDir } from "./paths";
import { isPidAlive } from "./process";

export const RUNTIME_SCHEMA_VERSION = 1;

export type RuntimePhase = "starting" | "waiting-for-t3" | "running" | "observing" | "stopping";

export interface RuntimeDescriptor {
  schemaVersion: number;
  pid: number;
  version: string;
  startedAt: string;
  /** Loopback control endpoint of the bridge process (`status`, `focus`, `stop`). */
  controlPort: number;
  /** Bearer secret for the control endpoint; the file is created with mode 0600. */
  nonce: string;
  phase: RuntimePhase;
  mode: "launch" | "attach";
  cdpPort: number | null;
  t3Exe: string | null;
  /** Serve options a hot replacement (`attach --replace`, `t3host update`) carries over. */
  dbPath?: string | null;
  allowUrlPrefixes?: string[];
}

export function runtimePaths(dataDir?: string | null) {
  const dir = dataDir || defaultDataDir();
  return { dir, descriptor: path.join(dir, "runtime.json"), lock: path.join(dir, "runtime.lock") };
}

export const newNonce = () => crypto.randomBytes(24).toString("base64url");

export function isValidDescriptor(value: unknown): value is RuntimeDescriptor {
  const d = value as RuntimeDescriptor;
  return (
    Boolean(d) &&
    d.schemaVersion === RUNTIME_SCHEMA_VERSION &&
    Number.isInteger(d.pid) &&
    Number.isInteger(d.controlPort) &&
    d.controlPort > 0 &&
    typeof d.nonce === "string" &&
    d.nonce.length >= 16
  );
}

export function readRuntimeDescriptor(dataDir?: string | null): RuntimeDescriptor | null {
  const value = readJsonFile(runtimePaths(dataDir).descriptor);
  return isValidDescriptor(value) ? value : null;
}

export function writeRuntimeDescriptor(desc: RuntimeDescriptor, dataDir?: string | null): void {
  writeJsonFileAtomic(runtimePaths(dataDir).descriptor, desc, 0o600);
}

/** Removes the descriptor only if it still belongs to `pid` (never clobbers a newer bridge). */
export function clearRuntimeDescriptor(pid: number, dataDir?: string | null): void {
  const { descriptor } = runtimePaths(dataDir);
  const current = readJsonFile<RuntimeDescriptor>(descriptor);
  if (current && current.pid !== pid) return;
  try {
    fs.rmSync(descriptor, { force: true });
  } catch {}
}

export interface LockInfo {
  pid: number;
  acquiredAt: string;
}

export interface RuntimeLock {
  path: string;
  release(): void;
}

/**
 * Exclusive launcher/bridge lock (`wx` create). A lock whose owner pid is gone is stale and
 * is taken over. Returns null while a live process holds it.
 */
export function acquireRuntimeLock(
  dataDir?: string | null,
  { isAlive = isPidAlive, pid = process.pid }: { isAlive?: (pid: number) => boolean; pid?: number } = {},
): RuntimeLock | null {
  const { dir, lock } = runtimePaths(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      const info: LockInfo = { pid, acquiredAt: new Date().toISOString() };
      fs.writeSync(fd, JSON.stringify(info));
      fs.closeSync(fd);
      return {
        path: lock,
        release() {
          const owner = readJsonFile<LockInfo>(lock);
          if (owner && owner.pid !== pid) return;
          try {
            fs.rmSync(lock, { force: true });
          } catch {}
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = readJsonFile<LockInfo>(lock);
      if (owner && isAlive(owner.pid)) return null;
      // Stale (owner exited or file unreadable): take it over once.
      try {
        fs.rmSync(lock, { force: true });
      } catch {}
    }
  }
  return null;
}

export function readLockInfo(dataDir?: string | null): LockInfo | null {
  return readJsonFile<LockInfo>(runtimePaths(dataDir).lock);
}

/** Forcibly drops a lock held by a hung or recycled pid (only after a failed control ping). */
export function breakRuntimeLock(dataDir?: string | null): void {
  try {
    fs.rmSync(runtimePaths(dataDir).lock, { force: true });
  } catch {}
}

// Locating and opening T3 Code's statev2.sqlite. Every module reads it strictly read-only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function stateDbCandidates(dbPathOverride?: string | null): string[] {
  const candidates: string[] = [];
  if (dbPathOverride) candidates.push(dbPathOverride);
  if (process.env.T3CODE_STATE_DB) candidates.push(process.env.T3CODE_STATE_DB);
  if (process.env.T3CODE_DATA_DIR) candidates.push(path.join(process.env.T3CODE_DATA_DIR, "statev2.sqlite"));
  const home = os.homedir();
  candidates.push(path.join(home, ".t3", "userdata", "statev2.sqlite"));
  candidates.push(path.join(home, ".t3code", "userdata", "statev2.sqlite"));
  if (process.platform === "darwin") {
    candidates.push(
      path.join(home, "Library", "Application Support", "T3 Code", "userdata", "statev2.sqlite"),
    );
  }
  return candidates;
}

export function resolveStateDbPath({ dbPathOverride }: { dbPathOverride?: string | null } = {}): string {
  if (dbPathOverride) return path.resolve(dbPathOverride);
  const candidates = stateDbCandidates();
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
    } catch {}
  }
  return candidates[0] || path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");
}

export function openStateDbReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
  } catch {}
  return db;
}

/** Names of the tables present in an open state database. */
export function stateTables(db: DatabaseSync): Set<string> {
  return new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: unknown }[]).map(
      (r) => String(r.name),
    ),
  );
}

/** Which of `tables` the database at `dbPath` lacks (empty = compatible). */
export function missingTables(dbPath: string, tables: readonly string[]): string[] {
  const db = openStateDbReadOnly(dbPath);
  try {
    const present = stateTables(db);
    return tables.filter((t) => !present.has(t));
  } finally {
    db.close();
  }
}

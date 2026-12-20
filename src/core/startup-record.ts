// Persistent record of the last launches (`~/.t3host/startup.json`) for `doctor` and bug reports.

import path from "node:path";
import { VERSION } from "../version";
import { readJsonFile, writeJsonFileAtomic } from "./json-file";
import { defaultDataDir } from "./paths";

export const MAX_STARTUP_RECORDS = 10;

export interface StartupStage {
  name: string;
  ok: boolean;
  at: string;
  /** Milliseconds since the launch started. */
  ms: number;
  detail?: string;
}

export interface StartupRecord {
  id: string;
  version: string;
  command: string;
  platform: string;
  node: string;
  startedAt: string;
  finishedAt?: string;
  outcome?: string;
  error?: string;
  stages: StartupStage[];
}

interface StartupFile {
  schemaVersion: 1;
  records: StartupRecord[];
}

export const startupRecordPath = (dataDir?: string | null) =>
  path.join(dataDir || defaultDataDir(), "startup.json");

export function readStartupRecords(dataDir?: string | null): StartupRecord[] {
  const file = readJsonFile<StartupFile>(startupRecordPath(dataDir));
  return Array.isArray(file?.records) ? file.records : [];
}

export interface StartupRecorder {
  readonly record: StartupRecord;
  stage(name: string, ok?: boolean, detail?: string): void;
  finish(outcome: string, error?: string): void;
}

export function createStartupRecorder(
  command: string,
  dataDir?: string | null,
  { now = () => new Date() }: { now?: () => Date } = {},
): StartupRecorder {
  const started = now();
  const record: StartupRecord = {
    id: `${started.getTime().toString(36)}-${process.pid}`,
    version: VERSION,
    command,
    platform: `${process.platform}-${process.arch}`,
    node: process.versions.node,
    startedAt: started.toISOString(),
    stages: [],
  };
  const file = startupRecordPath(dataDir);

  const persist = () => {
    try {
      const records = readStartupRecords(dataDir).filter((r) => r.id !== record.id);
      records.unshift(record);
      writeJsonFileAtomic(file, { schemaVersion: 1, records: records.slice(0, MAX_STARTUP_RECORDS) });
    } catch {}
  };

  return {
    record,
    stage(name, ok = true, detail) {
      const at = now();
      record.stages.push({ name, ok, at: at.toISOString(), ms: at.getTime() - started.getTime(), detail });
      persist();
    },
    finish(outcome, error) {
      record.finishedAt = now().toISOString();
      record.outcome = outcome;
      if (error) record.error = error;
      persist();
    },
  };
}

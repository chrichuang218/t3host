// `host:*` RPC methods shared by the in-app bridge and the standalone web dashboard.

import fs from "node:fs";
import { openWithSystem } from "../core/open";
import { type DoctorDeps, formatDiagnosticReport, ISSUES_URL, runDoctor } from "./doctor";
import { readStatus } from "./flows";
import { readInstallInfo } from "./install";
import type { HostMethod } from "./rpc";
import { runUpdate } from "./update";
import {
  type CheckRunner,
  type InstallSpawner,
  readUpdateInfo,
  startUpdateCheck,
  startUpdateInstall,
} from "./update-job";

/** The only URLs the UI may ask the host to open (never caller-supplied). */
export const EXTERNAL_LINKS: Record<string, string> = {
  issues: ISSUES_URL,
  repo: "https://github.com/chrichuang218/t3host",
  security: "https://github.com/chrichuang218/t3host/blob/main/SECURITY.md",
};

export interface CommonHostMethodOptions {
  dataDir: string;
  dbPath?: string | null;
  doctorDeps: DoctorDeps;
  open?: (target: string) => void;
  /** Tests replace the network-facing parts of in-app updates. */
  update?: { check?: CheckRunner; spawnUpdate?: InstallSpawner; runningDir?: string };
}

export function commonHostMethods(opts: CommonHostMethodOptions): Record<string, HostMethod> {
  const { dataDir, doctorDeps, open = openWithSystem } = opts;
  // `opts.dbPath` is read lazily: the bridge learns it only when it starts serving.
  const doctor = () =>
    runDoctor(doctorDeps, {
      dataDir,
      dbPath: opts.dbPath,
      appPath: readInstallInfo(dataDir)?.appPath ?? null,
    });
  return {
    doctor,
    async diagnosticReport() {
      return { markdown: formatDiagnosticReport(await doctor()) };
    },
    async status() {
      return readStatus(dataDir);
    },
    async openExternal(params) {
      const target = typeof params.target === "string" ? params.target : "";
      const url = Object.hasOwn(EXTERNAL_LINKS, target) ? EXTERNAL_LINKS[target] : undefined;
      if (!url) throw new Error(`Unknown link: ${target}`);
      open(url);
      return { opened: true };
    },
    /** How to update this installation and the latest update job. Never goes online. */
    async updateInfo() {
      return readUpdateInfo(dataDir, { runningDir: opts.update?.runningDir });
    },
    /** The user asked to check for updates: only GitHub Releases is contacted, through gh. */
    async checkUpdate() {
      startUpdateCheck(
        dataDir,
        opts.update?.check ?? (() => runUpdate({ dataDir, print: () => {} }, { check: true })),
      );
      return readUpdateInfo(dataDir, { runningDir: opts.update?.runningDir });
    },
    /** Installs the latest version in the background (confirmed in the UI first). */
    async installUpdate(params) {
      if (params.confirmed !== true)
        throw new Error("Installing an update must be confirmed by the user first.");
      startUpdateInstall(dataDir, {
        spawnUpdate: opts.update?.spawnUpdate,
        runningDir: opts.update?.runningDir,
      });
      return readUpdateInfo(dataDir, { runningDir: opts.update?.runningDir });
    },
    async openDataDir() {
      fs.mkdirSync(dataDir, { recursive: true });
      open(dataDir);
      return { opened: true };
    },
  };
}

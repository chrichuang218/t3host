import os from "node:os";
import path from "node:path";

/** Root of all T3Host state (`~/.t3host`, overridable with `T3HOST_DIR`). */
export function defaultDataDir(): string {
  return process.env.T3HOST_DIR || path.join(os.homedir(), ".t3host");
}

/** Private data directory of one module (`~/.t3host/modules/<id>`). */
export function moduleDataDir(moduleId: string, dataDir?: string | null): string {
  return path.join(dataDir || defaultDataDir(), "modules", moduleId);
}

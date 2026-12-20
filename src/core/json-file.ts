import fs from "node:fs";
import path from "node:path";

/** Reads and parses a JSON file; returns null when missing or malformed. */
export function readJsonFile<T = unknown>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Writes JSON via a temp file + rename so readers never observe a half-written file. */
export function writeJsonFileAtomic(filePath: string, data: unknown, mode = 0o600, durable = false): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode, flush: durable });
    fs.renameSync(tmp, filePath);
    if (durable && process.platform !== "win32") {
      const fd = fs.openSync(path.dirname(filePath), "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

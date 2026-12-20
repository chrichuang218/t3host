import fs from "node:fs";
import path from "node:path";

export function sameFileIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  // On Windows Node 22.13 lstat reports dev=0 even when fstat returns the volume serial.
  const missingVolume = process.platform === "win32" && a.dev === 0n && a.ino !== 0n;
  return (a.dev === b.dev || missingVolume) && a.ino === b.ino;
}

export function isSafeDir(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function lstatBigIntIfExists(file: string): fs.BigIntStats | null | "invalid" {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return "invalid";
    return stat;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "invalid";
  }
}

export function readSafeFile(file: string, maxBytes: number, tail = false): string | null {
  if (!isSafeDir(path.dirname(file))) return null;
  const before = lstatBigIntIfExists(file);
  if (!before || before === "invalid") return null;
  const fd = fs.openSync(file, "r");
  try {
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (!fstat.isFile() || fstat.nlink !== 1n || !sameFileIdentity(before, fstat)) return null;
    const size = Number(fstat.size);
    if (!Number.isSafeInteger(size) || size <= 0) return "";
    if (size > maxBytes && !tail) return null;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const n = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    // Drop the leading partial line (or split multi-byte UTF-8 sequence) when slicing from the middle.
    if (start > 0) {
      const nl = text.indexOf("\n");
      return nl < 0 ? "" : text.slice(nl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

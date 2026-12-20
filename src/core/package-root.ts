import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

/** Root of the installed t3host package (works from dist/cli.mjs and from src/ under tests). */
export function packageRoot(): string {
  if (cached) return cached;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkg = path.join(dir, "package.json");
    try {
      if (JSON.parse(fs.readFileSync(pkg, "utf8")).name === "t3host") {
        cached = dir;
        return dir;
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cached = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return cached;
}

/** Stable CLI entry (`bin/cli.mjs`) that shortcuts and helpers should invoke. */
export function cliEntryPath(): string {
  return path.join(packageRoot(), "bin", "cli.mjs");
}

#!/usr/bin/env node
// Thin launcher shim: keeps `bin/cli.mjs` stable for shortcuts and SKILL.md while the real
// CLI is bundled into dist/. It has no dependencies so it can explain what is missing.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`[t3host] Node.js >= 22.13 is required (found ${process.versions.node}).`);
  process.exit(1);
}

const entry = new URL("../dist/cli.mjs", import.meta.url);
if (!existsSync(fileURLToPath(entry))) {
  console.error("[t3host] dist/ is missing. In a git checkout run: npm ci && npm run build");
  process.exit(1);
}

await import(entry.href);

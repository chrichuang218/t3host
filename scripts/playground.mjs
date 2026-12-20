#!/usr/bin/env node
// `npm run playground [-- --dark --port 4780 --no-open --db PATH]`
// Bundles scripts/playground-server.ts on the fly (dev only) and runs it.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const outdir = path.join(root, "node_modules", ".cache", "t3host-playground");
mkdirSync(outdir, { recursive: true });
const outfile = path.join(outdir, "server.mjs");
await build({
  absWorkingDir: root,
  entryPoints: ["scripts/playground-server.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  define: { __T3HOST_VERSION__: JSON.stringify("playground") },
  logLevel: "warning",
});
process.chdir(root);
await import(pathToFileURL(outfile).href);

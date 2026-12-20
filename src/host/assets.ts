// Renderer bundles built by scripts/build.mjs (dist/renderer-boot.js, dist/renderer-app.js).

import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../core/package-root";

export type RendererAsset = "renderer-boot.js" | "renderer-app.js";

const cache = new Map<RendererAsset, { mtimeMs: number; source: string }>();

export function rendererAssetPath(name: RendererAsset): string {
  return path.join(packageRoot(), "dist", name);
}

/** Reads a bundle (cached; re-read after a rebuild, which also lets `t3host update` hot-swap). */
export function readRendererAsset(name: RendererAsset): string {
  const file = rendererAssetPath(name);
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    throw new Error(`T3Host renderer bundle missing: ${file}. Run "npm run build" in the t3host folder.`);
  }
  const hit = cache.get(name);
  if (hit && hit.mtimeMs === mtimeMs) return hit.source;
  const source = fs.readFileSync(file, "utf8");
  cache.set(name, { mtimeMs, source });
  return source;
}

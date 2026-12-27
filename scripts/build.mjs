#!/usr/bin/env node
// Builds every distributable artifact into dist/ with esbuild. Nothing in dist/ has runtime
// dependencies: renderer bundles are self-contained IIFEs (React, Base UI and the compiled
// Tailwind CSS are bundled at build time).
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile, optimize } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const outdir = path.join(root, "dist");
const define = { __T3HOST_VERSION__: JSON.stringify(pkg.version) };

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
for (const name of ["t3host.ico", "t3host.icns", "t3host.png"]) {
  copyFileSync(path.join(root, "assets", name), path.join(outdir, name));
}

const common = {
  absWorkingDir: root,
  bundle: true,
  define,
  legalComments: "eof",
  logLevel: "warning",
  charset: "utf8",
  metafile: true,
};

// Third-party packages that end up inside dist/ (their licenses ship in THIRD_PARTY_LICENSES.txt).
const bundled = new Map();
function collect(result) {
  for (const input of Object.keys(result.metafile.inputs)) {
    const matches = [...input.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)];
    const last = matches.at(-1);
    if (!last) continue;
    bundled.set(last[1], path.join(root, input.slice(0, last.index + last[0].length - 1)));
  }
  return result;
}

const started = Date.now();

// A standalone native provider. Setup compiles the Windows launcher and fills in the
// macOS script. The normal T3Host runtime has no compiler dependency.
await build({
  ...common,
  entryPoints: {
    "claude-bridge": "src/modules/claude-bridge/main.ts",
    "claude-guest": "src/modules/claude-bridge/guest.ts",
  },
  outdir,
  outExtension: { ".js": ".cjs" },
  platform: "node",
  format: "cjs",
  target: "node22",
  minify: true,
});
for (const file of ["windows/launcher.cs", "macos/launcher.sh"]) {
  const source = path.join(root, "src/modules/claude-bridge", file);
  copyFileSync(source, path.join(outdir, `claude-${path.basename(file)}`));
}

collect(
  await build({
    ...common,
    entryPoints: { cli: "src/cli/main.ts", "sync-worker": "src/modules/skill-stats/backend/sync-worker.ts" },
    outdir,
    outExtension: { ".js": ".mjs" },
    platform: "node",
    format: "esm",
    target: "node22",
    banner: { js: `// t3host v${pkg.version} — https://github.com/chrichuang218/t3host (MIT)` },
  }),
);

async function buildCss() {
  const entry = path.join(root, "src/renderer/app/styles.css");
  const compiler = await compile(readFileSync(entry, "utf8"), {
    base: path.dirname(entry),
    onDependency() {},
  });
  const scanner = new Scanner({ sources: compiler.sources });
  const css = compiler.build(scanner.scan());
  const out = optimize(css, { minify: true });
  return typeof out === "string" ? out : out.code;
}

const browser = {
  ...common,
  outdir,
  platform: "browser",
  format: "iife",
  target: ["chrome120"],
  minify: true,
  jsx: "automatic",
};

collect(
  await build({
    ...browser,
    entryPoints: { "renderer-boot": "src/renderer/boot/index.ts" },
  }),
);

const css = await buildCss();
collect(
  await build({
    ...browser,
    entryPoints: { "renderer-app": "src/renderer/app/main.tsx" },
    define: {
      ...define,
      __T3HOST_APP_CSS__: JSON.stringify(css),
      "process.env.NODE_ENV": JSON.stringify("production"),
    },
  }),
);
// The compiled stylesheet contains Tailwind CSS's preflight and utilities.
bundled.set("tailwindcss", path.join(root, "node_modules", "tailwindcss"));

function writeThirdPartyLicenses() {
  const sections = [...bundled.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, dir]) => {
      const meta = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      const file = existsSync(dir) && readdirSync(dir).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
      const text = file ? readFileSync(path.join(dir, file), "utf8").trim() : `License: ${meta.license}`;
      return `${"=".repeat(72)}\n${name}@${meta.version} (${meta.license})\n${"=".repeat(72)}\n\n${text}\n`;
    });
  writeFileSync(
    path.join(outdir, "THIRD_PARTY_LICENSES.txt"),
    `T3Host v${pkg.version} bundles the following third-party packages into dist/.\n` +
      "See NOTICE for code adapted from T3 Code (MIT).\n\n" +
      sections.join("\n"),
  );
}
writeThirdPartyLicenses();

const size = (f) => `${(statSync(path.join(outdir, f)).size / 1024).toFixed(0)} KB`;
console.log(
  `[build] dist/ ready in ${Date.now() - started} ms (cli ${size("cli.mjs")}, boot ${size("renderer-boot.js")}, app ${size("renderer-app.js")}, css ${(css.length / 1024).toFixed(0)} KB)`,
);

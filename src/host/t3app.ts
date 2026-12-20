// Locating the official, untouched T3 Code desktop executable.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PRODUCT_NAMES = ["T3 Code (Beta)", "T3 Code (Alpha)", "T3 Code"];

export function t3ExecutableCandidates(overridePath?: string | null): string[] {
  const candidates: string[] = [];
  if (overridePath) candidates.push(overridePath);
  if (process.env.T3HOST_APP) candidates.push(process.env.T3HOST_APP);

  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    for (const dir of [
      path.join(localAppData, "Programs", "t3code"),
      path.join(localAppData, "Programs", "T3 Code"),
      path.join(progFiles, "t3code"),
      path.join(progFiles, "T3 Code"),
    ]) {
      for (const name of PRODUCT_NAMES) candidates.push(path.join(dir, `${name}.exe`));
    }
  } else if (process.platform === "darwin") {
    for (const base of ["/Applications", path.join(home, "Applications")]) {
      for (const name of PRODUCT_NAMES)
        candidates.push(path.join(base, `${name}.app`, "Contents", "MacOS", name));
    }
  } else {
    candidates.push("/usr/bin/t3code", "/opt/T3 Code/t3code", "/opt/t3code/t3code");
    candidates.push(
      path.join(home, ".local", "bin", "t3code"),
      path.join(home, "Applications", "t3code.AppImage"),
    );
  }
  return candidates;
}

export function findT3CodeExecutable(overridePath?: string | null): string | null {
  for (const c of t3ExecutableCandidates(overridePath)) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
    } catch {}
  }
  return null;
}

/** `/Applications/T3 Code (Beta).app` for a macOS executable inside a bundle, else null. */
export function macAppBundleOf(exe: string): string | null {
  const m = exe.match(/^(.*?\.app)\/Contents\/MacOS\//);
  return m ? m[1] : null;
}

/** Product version of the installed T3 Code (Windows file version / macOS Info.plist). */
export async function readT3Version(
  exe: string,
  run?: import("../core/exec").CommandRunner,
): Promise<string | null> {
  try {
    if (process.platform === "darwin") {
      const bundle = macAppBundleOf(exe);
      if (!bundle) return null;
      const plist = fs.readFileSync(path.join(bundle, "Contents", "Info.plist"), "utf8");
      return plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? null;
    }
    if (process.platform === "win32") {
      const { psQuote, runPowerShell } = await import("../core/exec");
      const res = await runPowerShell(
        `(Get-Item -LiteralPath ${psQuote(exe)}).VersionInfo.ProductVersion`,
        run,
        15_000,
      );
      return res.stdout.trim() || null;
    }
    // Linux packages ship resources/app.asar; its version is not cheaply readable without parsing.
    return null;
  } catch {
    return null;
  }
}

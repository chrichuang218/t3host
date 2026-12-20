import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { tr } from "../../core/i18n";
import { readJsonFile, writeJsonFileAtomic } from "../../core/json-file";
import { packageRoot } from "../../core/package-root";
import {
  CageError,
  executable,
  type Identity,
  instanceId,
  type Pin,
  profileDirectory,
  validHash,
} from "./contract";
import { eligibleAccounts, readAccounts, readAdmission } from "./guard";

export function providerSettings(root: string) {
  return {
    driver: "claudeAgent",
    displayName: "Claude · Cage",
    enabled: true,
    usageAccess: "denied",
    config: { binaryPath: path.join(root, executable), homePath: path.join(root, profileDirectory) },
  };
}

// A native .exe keeps quoting and teardown under T3's Windows launcher.
// csc ships with the .NET Framework on supported Windows desktops.
export async function buildLauncher(template: string, folder: string) {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new CageError("unsupported");
  const compiler = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const input = path.join(folder, "launcher.cs");
  fs.writeFileSync(
    input,
    template.replace("__T3HOST_NODE_PATH__", () => process.execPath),
    { flag: "wx" },
  );
  try {
    await promisify(execFile)(
      compiler,
      ["/nologo", "/target:exe", "/optimize+", "/out:" + path.join(folder, executable), input],
      { cwd: folder, windowsHide: true, timeout: 30000 },
    );
  } catch {
    throw new Error(
      tr(
        "无法创建 Windows 启动器，请检查 .NET Framework 4.x。",
        "Cannot build the Windows launcher. Check .NET Framework 4.x.",
      ),
    );
  } finally {
    fs.unlinkSync(input);
  }
}

export function launcherPlan(dataDir: string, account: Identity) {
  const pin: Pin = {
    account: account.id,
    settings: path.join(os.homedir(), ".t3", "userdata", "settings.json"),
  };
  const assets = path.join(packageRoot(), "dist");
  const source = fs.readFileSync(path.join(assets, "claude-launcher.cs"), "utf8");
  const files = ["claude-bridge.cjs", "claude-guest.cjs"];
  // Immutable deployments keep an in-flight session on its original code.
  const hash = createHash("sha256").update(JSON.stringify(pin)).update(process.execPath).update(source);
  for (const name of files) hash.update(fs.readFileSync(path.join(assets, name)));
  const root = path.resolve(dataDir, "claude-native", hash.digest("hex").slice(0, 16));
  const profile = path.join(root, "profile.json");
  return { pin, assets, source, files, root, profile };
}

export function verifyLauncher({ pin, assets, files, root, profile }: ReturnType<typeof launcherPlan>) {
  const saved = readJsonFile<Pin>(profile);
  if (
    !saved ||
    !validHash(saved.account) ||
    saved.account !== pin.account ||
    saved.settings !== pin.settings ||
    !fs.lstatSync(root).isDirectory() ||
    !fs.lstatSync(path.join(root, executable)).isFile() ||
    !fs.lstatSync(path.join(root, profileDirectory)).isDirectory() ||
    files.some(
      (name) => !fs.readFileSync(path.join(root, name)).equals(fs.readFileSync(path.join(assets, name))),
    )
  )
    throw new CageError("settings");
}

export async function installBridge(dataDir: string, accountNumber: string | null, check: boolean) {
  const accounts = eligibleAccounts(await readAccounts());
  const selected = accountNumber
    ? accounts.filter((a) => a.name === accountNumber.padStart(2, "0"))
    : accounts;
  if (selected.length !== 1)
    throw new Error(
      tr("用 --account 选择一个可用的 Cage 账号。", "Choose a Cage account with --account.") +
        " " +
        accounts.map((a) => a.name).join(", "),
    );
  const account = selected[0];
  const plan = launcherPlan(dataDir, account);
  const { pin, assets, source, files, root, profile } = plan;
  if (check && !fs.existsSync(profile))
    throw new Error(tr("请先运行 claude-setup。", "Run claude-setup first."));
  if (!fs.existsSync(root)) {
    const parent = path.dirname(root);
    fs.mkdirSync(parent, { recursive: true });
    const stage = fs.mkdtempSync(path.join(parent, ".setup-"));
    try {
      await buildLauncher(source, stage);
      for (const name of files) fs.copyFileSync(path.join(assets, name), path.join(stage, name));
      fs.mkdirSync(path.join(stage, profileDirectory));
      writeJsonFileAtomic(path.join(stage, "profile.json"), pin);
      fs.renameSync(stage, root);
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  verifyLauncher(plan);
  const result = { instanceId, account: account.name, provider: providerSettings(root) };
  if (!check) return result;
  const snapshot = await readAdmission(pin, root);
  return {
    ...result,
    sharedProjects: snapshot.projects.length,
    expiresAt: new Date(snapshot.lease).toISOString(),
  };
}

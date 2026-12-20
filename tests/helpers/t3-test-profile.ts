// T3 enables Codex and Claude when omitted. Build a fresh profile before
// launching even a UI-only test, so startup probes cannot use those defaults.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const builtins = ["codex", "claudeAgent", "antigravity", "cursor", "fx", "kiro", "muse", "opencode", "pi"];

export function disabledTestProviders(root: string): Record<string, unknown> {
  // T3 resolves these paths during adapter construction, even when disabled.
  // Pin them to nonexistent files in the disposable home instead of PATH.
  return Object.fromEntries(
    builtins.map((driver) => [
      driver,
      {
        driver,
        enabled: false,
        usageAccess: "denied",
        ...(driver === "codex" || driver === "claudeAgent"
          ? {
              config: {
                binaryPath: path.join(root, "disabled", driver + ".exe"),
                homePath: path.join(root, "disabled", driver),
              },
            }
          : {}),
      },
    ]),
  );
}

export function testEnvironment(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "PROGRAMDATA",
    "COMSPEC",
    "PATHEXT",
    "SystemDrive",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
    "LANG",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const tmp = path.join(root, "Temp");
  const local = path.join(root, "AppData", "Local");
  const roaming = path.join(root, "AppData", "Roaming");
  for (const dir of [tmp, local, roaming]) fs.mkdirSync(dir, { recursive: true });
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    PATH:
      process.platform === "win32"
        ? path.join(process.env.SystemRoot || "C:\\Windows", "System32")
        : "/usr/bin:/bin",
    T3CODE_HOME: path.join(root, ".t3"),
    T3HOST_DIR: path.join(root, ".t3host"),
    T3CODE_LAN: "false",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    T3CODE_TELEMETRY_ENABLED: "false",
    DO_NOT_TRACK: "1",
    T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3host.qa." + randomUUID(),
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost,::1",
    NODE_USE_ENV_PROXY: "1",
  };
}

export function prepareDesktopTest(replayScript?: string) {
  const fixture = replayScript === undefined ? undefined : fs.realpathSync(replayScript);
  if (fixture !== undefined && (!/\.(?:[cm]?js|mts)$/.test(fixture) || !fs.statSync(fixture).isFile())) {
    throw new Error("Expected a local Node replay fixture.");
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3host-qa-")));
  const env = testEnvironment(root);
  const home = path.join(root, ".t3");
  const settings = path.join(home, "userdata", "settings.json");
  const providerInstances = disabledTestProviders(root);
  if (fixture)
    providerInstances.devReplay = {
      driver: "acpRegistry",
      enabled: true,
      usageAccess: "denied",
      displayName: "QA Local Replay",
      config: { source: "local", commandPath: process.execPath, commandArgs: [fixture] },
    };
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(
    settings,
    JSON.stringify({
      providerInstances,
      projectSettingsOverrides: {},
      enableProviderUpdateChecks: false,
      providerHealthRefreshInterval: 0,
      fallbackModelSelection: null,
      defaultRuntimeMode: "approval-required",
      ...(fixture ? { defaultModelSelection: { instanceId: "devReplay", model: "default" } } : {}),
    }),
    { flag: "wx", mode: 0o600 },
  );
  const args = [
    "--user-data-dir=" + path.join(root, "desktop"),
    "--disable-background-networking",
    "--no-first-run",
    "--no-default-browser-check",
  ];
  return { root, home, settings, env, args };
}

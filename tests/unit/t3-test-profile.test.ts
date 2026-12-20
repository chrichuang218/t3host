import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { prepareDesktopTest } from "../helpers/t3-test-profile";

function read(home: string) {
  return JSON.parse(fs.readFileSync(path.join(home, "userdata/settings.json"), "utf8"));
}

it("starts each suite with T3's built-in providers explicitly disabled", () => {
  const home = process.env.T3CODE_HOME;
  if (!home) throw Error("Missing test profile");
  expect(home).not.toBe(path.join(os.homedir(), ".t3"));
  const settings = read(home);
  expect(settings).toMatchObject({
    providerHealthRefreshInterval: 0,
    enableProviderUpdateChecks: false,
    fallbackModelSelection: null,
    projectSettingsOverrides: {},
  });
  for (const id of [
    "claudeAgent",
    "codex",
    "cursor",
    "antigravity",
    "opencode",
    "fx",
    "kiro",
    "pi",
    "muse",
  ]) {
    expect(settings.providerInstances[id]).toMatchObject({
      driver: id,
      enabled: false,
      usageAccess: "denied",
    });
  }
  expect(Object.values(settings.providerInstances).every((p: any) => p.enabled === false)).toBe(true);
});

it("allows only the requested local replay fixture in an isolated desktop home", () => {
  const fixture = path.resolve("scripts/build.mjs");
  const profile = prepareDesktopTest(fixture);
  try {
    const config = read(profile.home);
    expect(profile.env.T3CODE_HOME).not.toBe(process.env.T3CODE_HOME);
    expect(profile.env.USERPROFILE).toBe(profile.root);
    expect(profile.env.HOME).toBe(profile.root);
    expect(profile.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(profile.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(profile.env.CODEX_HOME).toBeUndefined();
    expect(profile.args).toContain("--user-data-dir=" + path.join(profile.root, "desktop"));
    expect(
      Object.keys(config.providerInstances).filter((id) => config.providerInstances[id].enabled !== false),
    ).toEqual(["devReplay"]);
    expect(config.providerInstances.devReplay.config).toEqual({
      source: "local",
      commandPath: process.execPath,
      commandArgs: [fs.realpathSync(fixture)],
    });
    expect(config.defaultModelSelection.instanceId).toBe("devReplay");
    expect(config.providerInstances.claudeAgent.enabled).toBe(false);
    expect(config.providerInstances.codex.enabled).toBe(false);
    for (const driver of ["claudeAgent", "codex"]) {
      const binary = config.providerInstances[driver].config.binaryPath;
      expect(binary).toBe(path.join(profile.root, "disabled", driver + ".exe"));
      expect(fs.existsSync(binary)).toBe(false);
    }
  } finally {
    fs.rmSync(profile.root, { recursive: true, force: true });
  }
});

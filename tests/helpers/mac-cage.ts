// The Claude · Cage provider as it runs on macOS, in a disposable home. Works on macOS and on
// Linux, where the bundles are built as if they ran on a Mac.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { quoted } from "../../src/modules/claude-bridge/host-path";
import { cageFixture } from "./claude-bridge";
import { disabledTestProviders, type prepareDesktopTest } from "./t3-test-profile";

const exec = promisify(execFile);

/** The package as setup installs it on a Mac. Returns its CLI. */
export async function macPackage(dir: string) {
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t3host" }));
  fs.copyFileSync("src/modules/claude-bridge/macos/launcher.sh", path.join(dist, "claude-launcher.sh"));
  const common = { bundle: true, platform: "node", target: "node22", outdir: dist } as const;
  const define = { "process.platform": '"darwin"', __T3HOST_VERSION__: '"0.0.0"' };
  const program = { ...common, format: "cjs", outExtension: { ".js": ".cjs" } } as const;
  await Promise.all([
    build({ ...program, define, entryPoints: { "claude-bridge": "src/modules/claude-bridge/main.ts" } }),
    // This one runs in the VM, which is Linux everywhere.
    build({ ...program, entryPoints: { "claude-guest": "src/modules/claude-bridge/guest.ts" } }),
    build({
      ...common,
      define,
      entryPoints: { cli: "src/cli/main.ts" },
      format: "esm",
      outExtension: { ".js": ".mjs" },
    }),
  ]);
  return path.join(dist, "cli.mjs");
}

export async function macCage({ root, settings, env }: ReturnType<typeof prepareDesktopTest>) {
  const cli =
    process.platform === "darwin"
      ? path.resolve("bin/cli.mjs")
      : await macPackage(path.join(root, "package"));
  const profile = path.join(root, ".claude-cage");
  const app = path.join(root, "Applications/Cage.app/Contents/Resources");
  for (const dir of [profile, app]) fs.mkdirSync(dir, { recursive: true });
  const stub = path.resolve("tests/fixtures/mac-cage/cage.cjs");
  fs.writeFileSync(
    path.join(app, "cage"),
    `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(stub)} "$@"\n`,
    {
      mode: 0o755,
    },
  );
  const { status, proxy, registry } = cageFixture();
  const setProjects = (projects: string[]) =>
    fs.writeFileSync(
      path.join(profile, "fixture.json"),
      JSON.stringify({ status: { ...status, projects }, proxy }),
    );
  setProjects([]);
  fs.writeFileSync(path.join(profile, "claude-accounts.json"), JSON.stringify(registry));

  const dataDir = path.join(root, ".t3host");
  const host = async (...args: string[]) => {
    const { stdout } = await exec(process.execPath, ["--no-warnings", cli, ...args, "--json"], {
      env: { ...env, T3HOST_DIR: dataDir, LANG: "en_US.UTF-8" },
      timeout: 30_000,
    });
    return JSON.parse(stdout);
  };
  const { provider } = await host("claude-setup", "--account", "01");
  const launcher: string = provider.config.binaryPath;
  if (!launcher.startsWith(dataDir + path.sep) || !fs.statSync(launcher).isFile())
    throw Error("Expected the isolated test launcher");
  const config = JSON.parse(fs.readFileSync(settings, "utf8"));
  config.providerInstances = {
    ...disabledTestProviders(root),
    "claude-cage": provider,
  };
  fs.writeFileSync(settings, JSON.stringify(config));

  const running = new Map<ChildProcess, Promise<number | null>>();
  async function close() {
    for (const [child, exit] of running) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    }
  }

  /** Starts the launcher like T3 does on macOS: through a shell, in the folder's real path. */
  function start(cwd: string, args: string[], threadId?: string) {
    const child = spawn(
      "/bin/sh",
      ["-c", 'cd -P -- "$1" || exit 125\nshift\nexec "$@"', "t3", cwd, launcher, ...args],
      {
        detached: true,
        env: {
          ...env,
          LANG: "en_US.UTF-8",
          // None of these may reach the bridge.
          NODE_OPTIONS: "--require=/nonexistent/hook.cjs",
          ANTHROPIC_API_KEY: "host-secret",
          HTTPS_PROXY: "http://127.0.0.1:9",
          ...(threadId ? { T3CODE_THREAD_ID: threadId } : {}),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    const exit = new Promise<number | null>((resolve) =>
      child.once("close", (code) => {
        running.delete(child);
        resolve(code);
      }),
    );
    running.set(child, exit);
    return { child, exit, stdout: () => stdout, stderr: () => stderr };
  }

  async function chat(cwd: string, threadId: string, prompt: string, extra: string[] = []) {
    const run = start(
      cwd,
      [
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--model",
        "claude-opus-5-5",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        "default",
        "--add-dir",
        cwd,
        "--add-dir",
        path.join(path.dirname(settings), "attachments"),
        "--session-id",
        "00000000-0000-4000-8000-000000000000",
        ...extra,
      ],
      threadId,
    );
    const send = (message: object) => run.child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      type: "control_request",
      request_id: "init",
      request: { subtype: "initialize", appendSystemPrompt: `Project: ${cwd}` },
    });
    send({ type: "user", message: { role: "user", content: prompt } });
    const frames = () =>
      run
        .stdout()
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line));
    return { ...run, frames };
  }

  const events = () => {
    const file = path.join(profile, "events.ndjson");
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  return { host, launcher, dataDir, profile, start, chat, events, setProjects, close };
}

// Only a disposable server started by the caller is allowed. No desktop
// settings, auth tokens or pairing links are read from the user's T3 home.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { allocateLoopbackPort } from "../../src/host/launcher";
import { findT3CodeExecutable } from "../../src/host/t3app";
import { cageInstallation } from "../../src/modules/claude-bridge/guard";
import { launcherFile } from "../../src/modules/claude-bridge/host-path";
import { buildLauncher } from "../../src/modules/claude-bridge/install";
import { cageFixture } from "./claude-bridge";
import { isolatedPrograms } from "./claude-guest";
import { macPackage } from "./mac-cage";
import { disabledTestProviders, type prepareDesktopTest } from "./t3-test-profile";

const exec = promisify(execFile);
const save = (file: string, obj: unknown) => fs.writeFileSync(file, JSON.stringify(obj), { flag: "wx" });
export async function waitFor<T>(
  description: string,
  read: () => T | undefined,
  timeout = 35000,
): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const result = read();
    if (result !== undefined) return result;
    await delay(150);
  } while (Date.now() < end);
  throw Error("Timed out waiting for " + description);
}

const windows = process.platform === "win32";

/** The server inside T3 Desktop, or a standalone `t3` executable named by T3HOST_E2E_T3. */
function t3Server() {
  const standalone = process.env.T3HOST_E2E_T3;
  if (standalone) return { exe: standalone, entry: [] };
  const exe = findT3CodeExecutable();
  if (!exe || process.platform === "linux")
    throw Error("Needs T3 Desktop on Windows or macOS, or T3HOST_E2E_T3");
  const archive = windows ? "resources/server.asar" : "../Resources/app.asar";
  return { exe, entry: [path.join(path.dirname(exe), archive, "apps/server/dist/bin.mjs")] };
}

/** The real Cage. Linux can only run the guest side, from a terminal inside a Cage VM. */
function guestCommand(root: string) {
  if (process.platform !== "linux") return cageInstallation();
  if (!fs.existsSync("/etc/workbench/environment")) throw Error("Needs a Cage VM");
  const exe = path.join(root, "guest-run");
  fs.writeFileSync(exe, '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  return { exe, env: { PATH: "/usr/bin:/bin" } };
}

export async function nativeLab({ root, home, settings, env }: ReturnType<typeof prepareDesktopTest>) {
  const { exe, entry } = t3Server();
  // Below its own folder, because the home folder itself can never be trusted.
  const project = path.join(root, "code", "demo project");
  const controller = path.join(
    root,
    windows ? "AppData/Local/Programs/Cage/resources" : "Applications/Cage.app/Contents/Resources",
  );
  const fakeConfig = path.join(root, ".claude-cage");
  for (const folder of [project, path.dirname(settings), controller, fakeConfig])
    fs.mkdirSync(folder, { recursive: true });
  const options = {
    windowsHide: true,
    cwd: project,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1" },
  };
  const t3 = async (...args: string[]) => {
    try {
      return (
        await exec(exe, [...entry, ...args, "--base-dir", home], { ...options, timeout: 35000 })
      ).stdout.trim();
    } catch {
      throw Error("Temporary T3 CLI failed: " + args[0]);
    }
  };
  await buildLauncher(fs.readFileSync(`dist/claude-launcher.${windows ? "cs" : "sh"}`, "utf8"), root);
  const fake = (folder: string, binary: string, program: string) => {
    fs.mkdirSync(folder, { recursive: true });
    const target = path.join(folder, windows ? `${binary}.exe` : binary);
    fs.copyFileSync(launcherFile(root), target);
    fs.copyFileSync(path.join("tests/fixtures/native-t3", program), path.join(folder, "claude-bridge.cjs"));
    return target;
  };
  const providers = disabledTestProviders(root);
  for (const driver of ["codex", "antigravity"]) {
    const dir = path.join(root, driver);
    const binaryPath = fake(dir, driver === "codex" ? "codex" : "agy", "agent.cjs");
    providers[driver] = {
      driver,
      enabled: true,
      usageAccess: "denied",
      config: { binaryPath, ...(driver === "codex" ? { homePath: dir, setupMode: "existing" } : {}) },
    };
  }
  fs.writeFileSync(
    settings,
    JSON.stringify({
      environmentName: "T3Host test",
      enableProviderUpdateChecks: false,
      providerHealthRefreshInterval: 0,
      defaultRuntimeMode: "approval-required",
      defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
      fallbackModelSelection: null,
      providerInstances: providers,
    }),
  );
  const fixture = cageFixture();
  fixture.status.projects = [project];
  save(path.join(fakeConfig, "claude-accounts.json"), fixture.registry);
  fake(controller, "cage", "controller.cjs");
  const cli =
    process.platform === "linux" ? await macPackage(path.join(root, "package")) : path.resolve("bin/cli.mjs");
  const host = async (...args: string[]) => {
    const { stdout } = await exec(
      process.execPath,
      ["--no-warnings", cli, ...args, "--data-dir", path.join(root, ".t3host"), "--json"],
      { env, windowsHide: true, timeout: 35000 },
    );
    return JSON.parse(stdout);
  };
  const { provider, instanceId } = await host("claude-setup", "--account", "01");
  const installed = path.dirname(provider.config.binaryPath);
  if (!installed.startsWith(root + path.sep) || instanceId !== "claude-cage")
    throw Error("Unexpected test setup path");
  const cage = guestCommand(root);
  const vmHome = "/tmp/t3host-native-" + randomUUID();
  save(path.join(controller, "fixture.json"), {
    file: path.join(fakeConfig, "config.json"),
    status: fixture.status,
    proxy: fixture.proxy,
    cageExe: cage.exe,
    cageEnv: cage.env,
    root: installed,
    mapped: fixture.inspect().projects[0].guest,
    home: vmHome,
    ...isolatedPrograms(vmHome),
  });
  const port = await allocateLoopbackPort();
  const server = spawn(
    exe,
    [
      ...entry,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
      "--auto-bootstrap-project-from-cwd",
      project,
    ],
    { ...options, stdio: "ignore" },
  );
  const exited = once(server, "close");
  let socket: WebSocket | undefined;
  const close = async () => {
    socket?.close();
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await exited;
  };
  try {
    const runtime = path.join(home, "userdata/server-runtime.json");
    const origin = "http://127.0.0.1:" + port;
    await waitFor("sandbox server", () => {
      if (server.exitCode !== null) throw Error("Temporary T3 server exited");
      if (!fs.existsSync(runtime)) return;
      const record = JSON.parse(fs.readFileSync(runtime, "utf8"));
      if (record.pid !== server.pid || record.origin !== origin) throw Error("Wrong test server");
      return true;
    });
    const [thread] = JSON.parse(await t3("thread", "list", "--json"));
    if (thread.providerInstanceId !== "codex") throw Error("Wrong test thread");
    const token = await t3(
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--scope",
      "orchestration:operate",
      "--scope",
      "providers:manage",
      "--ttl",
      "4m",
      "--token-only",
    );
    const ticket = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(6000),
    });
    if (!ticket.ok) throw Error("Temporary T3 session unavailable");
    const ws = new WebSocket(
      origin.replace("http:", "ws:") +
        "/ws?orchestrationProtocol=2&wsTicket=" +
        encodeURIComponent((await ticket.json()).ticket),
    );
    socket = ws;
    const pending = new Map<string, (reply: any) => void>();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      else pending.get(String(m.requestId))?.(m);
    };
    await once(ws, "open", { signal: AbortSignal.timeout(8000) });
    const rpc = <T = void>(tag: string, payload: unknown) =>
      new Promise<T>((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => reject(Error("RPC timeout: " + tag)), 20000);
        pending.set(id, (reply) => {
          pending.delete(id);
          clearTimeout(timer);
          if (reply.exit?._tag !== "Success") reject(Error("Sandbox RPC failed: " + tag));
          else resolve(reply.exit.value);
        });
        ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
    const configure = (operation: "create" | "remove") =>
      rpc("server.updateSettings", {
        patch: {},
        providerInstanceMutation: {
          instanceId,
          operation,
          ...(operation === "create" ? { instance: provider } : {}),
        },
      });
    const command = (data: object) =>
      rpc("orchestration.dispatchCommand", { commandId: randomUUID(), threadId: thread.threadId, ...data });
    const refreshClaude = async () => {
      // The settings mutation returns before the instance registry publishes its snapshot.
      type Config = { providers: { instanceId: string; status: string; version?: string }[] };
      const read = async () =>
        (await rpc<Config>("server.getConfig", {})).providers.find((p) => p.instanceId === instanceId);
      const end = Date.now() + 20_000;
      while (!(await read())) {
        if (Date.now() > end) throw Error("Test provider registration did not propagate");
        await delay(200);
      }
      await rpc("server.refreshProviders", { instanceId, fresh: true });
      await rpc("server.refreshProviders", { instanceId, fresh: true, limitsOnly: true });
      return read();
    };
    return {
      threadId: thread.threadId as string,
      project,
      controller,
      settings,
      configure,
      command,
      refreshClaude,
      host,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

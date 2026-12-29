import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { safeProjectLabel } from "./audit";
import {
  type Admission,
  array,
  CageError,
  type CageSafety,
  type Identity,
  type Issue,
  instanceId,
  object,
  type Pin,
  type Project,
  profileDirectory,
  type SafetyCheckItem,
  safetyCheckIds,
  string,
  validHash,
  validId,
} from "./contract";
import { below, hostPath, launcherFile, physical } from "./host-path";
import { reportedQuota } from "./quota";

const execute = promisify(execFile);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function expandIpv6(value: string): string[] | null {
  const lower = value.toLowerCase();
  const [headPart, tailPart, extra] = lower.split("::");
  if (extra !== undefined) return null;
  const parsePart = (part: string): string[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return null;
        const octets = token.split(".").map(Number);
        out.push(((octets[0] << 8) | octets[1]).toString(16));
        out.push(((octets[2] << 8) | octets[3]).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16).toString(16));
      }
    }
    return out;
  };
  const head = parsePart(headPart);
  if (!head) return null;
  if (tailPart === undefined) return head.length === 8 ? head : null;
  const tail = parsePart(tailPart);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<string>(missing).fill("0"), ...tail];
}

export function maskExitIp(raw: unknown): string | undefined {
  const value = string(raw);
  if (!value) return undefined;
  const family = isIP(value);
  if (family === 4) {
    const octets = value.split(".");
    return `${Number(octets[0])}.${Number(octets[1])}.*.*`;
  }
  if (family === 6) {
    const groups = expandIpv6(value);
    if (!groups) return undefined;
    return `${groups[0]}:${groups[1]}::*`;
  }
  return undefined;
}

export function sharedRoot(guestCwd: string, projects: Project[]): Project | undefined {
  return projects
    .filter((p) => guestCwd === p.guest || guestCwd.startsWith(p.guest + "/"))
    .sort((a, b) => b.guest.length - a.guest.length)[0];
}

interface GateEvaluation {
  safety: CageSafety;
  gatePass: boolean;
  routePass: boolean;
  lease: number;
  gateRunId: string;
  gateConfig: string;
  proxyRevision: string;
  proxyRoute: unknown[];
  nodeName: string;
  projects: Project[];
}

function evaluateCageGate(status: unknown, proxy: unknown, now = Date.now()): GateEvaluation | null {
  if (!status || typeof status !== "object" || Array.isArray(status)) return null;
  const s = object(status);
  const p = object(proxy);
  const safety = object(s.safety);
  const gate = object(safety.gate);
  const report = object(gate.report);
  const outerReport = object(safety.report);

  const gateRunId = string(gate.run_id);
  const gateConfig = string(gate.configuration);
  const reportId = string(report.id);
  const reportMatched =
    !!gateRunId &&
    !!gateConfig &&
    !!reportId &&
    report.run_id === gate.run_id &&
    report.configuration === gate.configuration &&
    report.id === outerReport.id &&
    outerReport.run_id === gate.run_id &&
    outerReport.configuration === gate.configuration &&
    Array.isArray(report.checks) &&
    report.checks.length > 0 &&
    Array.isArray(outerReport.checks) &&
    outerReport.checks.length > 0;

  const innerChecks = reportMatched ? array(report.checks).map(object) : [];
  const outerChecks = reportMatched ? array(outerReport.checks).map(object) : [];
  const combinedChecks = [...innerChecks, ...outerChecks];

  const checks: SafetyCheckItem[] = safetyCheckIds.map((id) => {
    const passedInner = innerChecks.some((c) => c.id === id && c.critical === true && c.state === "passed");
    const passedOuter = outerChecks.some((c) => c.id === id && c.critical === true && c.state === "passed");
    const failedAny = combinedChecks.some((c) => c.id === id && c.state !== "passed");
    return { id, passed: reportMatched && passedInner && passedOuter && !failedAny };
  });

  const extraCriticalFailed = combinedChecks.some((c) => c.critical === true && c.state !== "passed");
  const until = Date.parse(string(gate.until));
  const leaseValid = Number.isFinite(until) && until > now;
  const exitIpMasked = maskExitIp(safety.exit_ip);

  const gatePass =
    reportMatched &&
    gate.mode === "open" &&
    gate.policy_verified === true &&
    !gate.fault &&
    !safety.error &&
    leaseValid &&
    !!string(safety.exit_ip) &&
    !!exitIpMasked &&
    !extraCriticalFailed &&
    checks.every((c) => c.passed);

  const selected = p.selected;
  const nodes = array(p.sources)
    .flatMap((src) => array(object(src).nodes))
    .map(object);
  const node = nodes.find((n) => n.id === selected);
  const proxyRevision = string(p.revision);
  const proxyRoute = array(p.route);
  const udpBlocked = p.udp_blocked === true;
  const ipv6Blocked = p.ipv6_blocked === true;
  const routePass =
    validId(selected) &&
    !!node &&
    !node.blocked_reason &&
    !!string(node.name) &&
    p.running === true &&
    p.active === true &&
    p.network_open === true &&
    p.state === "ready" &&
    udpBlocked &&
    ipv6Blocked &&
    !p.route_error &&
    !!proxyRevision &&
    proxyRoute.length > 0 &&
    proxyRoute.every((id) => validId(id)) &&
    proxyRoute.at(-1) === selected;

  const projects = array(s.projects).flatMap(sharedProject);
  const seen = new Set<string>();
  const projectNames: string[] = [];
  for (const project of projects) {
    const name = safeProjectLabel(project.guest);
    if (!seen.has(name)) {
      seen.add(name);
      projectNames.push(name);
    }
  }

  return {
    safety: {
      checks,
      gateOpen: gatePass,
      ...(exitIpMasked ? { exitIpMasked } : {}),
      udpBlocked,
      ipv6Blocked,
      routeLocked: routePass,
      projectNames,
    },
    gatePass,
    routePass,
    lease: until,
    gateRunId,
    gateConfig,
    proxyRevision,
    proxyRoute,
    nodeName: node ? string(node.name).slice(0, 100) : "",
    projects,
  };
}

export function extractSafety(status: unknown, proxy: unknown, now = Date.now()): CageSafety | undefined {
  return evaluateCageGate(status, proxy, now)?.safety;
}

// Never trust a project path coming back from the renderer. Only offer existing
// grants. Cage uses the Git Bash spelling of Windows drive paths in Debian and
// mounts a Mac folder under its own path.
export function sharedProject(raw: unknown): Project[] {
  if (typeof raw !== "string" || raw.length > 1024 || /\p{Cc}/u.test(raw)) return [];
  const windows = /^[a-zA-Z]:[\\/]/.test(raw);
  const guest = windows ? "/" + raw[0].toLowerCase() + raw.slice(2).replaceAll("\\", "/") : raw;
  if (
    !guest.startsWith("/") ||
    guest.startsWith("//") ||
    guest === "/" ||
    guest.split("/").some((p) => p === ".." || p === ".") ||
    (windows && guest.length <= 3)
  )
    return [];
  const normalized = guest.replace(/\/{2,}/g, "/").replace(/\/$/, "");
  if (!normalized || (windows && normalized.length <= 2)) return [];
  return [{ name: raw, guest: normalized }];
}

export function eligibleAccounts(registry: unknown): Identity[] {
  // Reading the saved roster is intentional. The agent's claude-accounts.get
  // can initiate a login discovery. No CLI or login probe runs on inspection.
  const roster = array(object(registry).accounts).map(object);
  const ready = roster.filter((a) => a.status === "ready" && !a.code_unlinked);
  const accounts = ready.flatMap((a) => {
    if (
      a.proxy_node_id ||
      a.desktop_dedicated_network ||
      a.source !== "managed" ||
      !validId(a.id) ||
      !string(a.email) ||
      !Number.isSafeInteger(a.number)
    )
      return [];
    const profile = a.profile_id ?? a.id;
    if (!validId(profile)) return [];
    const subject = digest(string(a.email).toLowerCase() + "\n" + string(a.organization));
    return [
      { id: digest(a.id + profile + subject), name: String(a.number).padStart(2, "0"), profile, subject },
    ];
  });
  if (!accounts.length) {
    if (ready.some((a) => a.proxy_node_id || a.desktop_dedicated_network)) throw new CageError("dedicated");
    if (
      roster.some(
        (a) =>
          a.source === "managed" &&
          !a.code_unlinked &&
          a.status === "signed_out" &&
          a.usage_status === "identity_changed",
      )
    )
      throw new CageError("identity");
    throw new CageError("no-account");
  }
  return accounts;
}

export function inspectCage(
  accountId: string,
  status: unknown,
  proxy: unknown,
  registry: unknown,
  now = Date.now(),
): Admission {
  const s = object(status);
  if (s.account_locked === true) throw new CageError("locked");
  if (
    s.local_vm_storage !== true ||
    s.vm_running !== true ||
    s.ready !== true ||
    s.network_open !== true ||
    s.network_paused !== false ||
    s.network_error ||
    s.environment_update_required !== false
  )
    throw new CageError("offline");

  const evaluated = evaluateCageGate(status, proxy, now);
  if (!evaluated?.gatePass) throw new CageError("unsafe");
  if (!evaluated.routePass) throw new CageError("route");

  const account = eligibleAccounts(registry).find((a) => a.id === accountId);
  if (!account) throw new CageError("no-account");
  // An empty allowlist still permits guest-only chats. Each project invocation
  // must independently resolve its cwd against this exact set of grants.
  // The selected account and directory are pinned separately. Adding an
  // unrelated project must not terminate somebody's running turn.
  const revision = digest(
    JSON.stringify([
      evaluated.gateRunId,
      evaluated.gateConfig,
      evaluated.proxyRevision,
      evaluated.proxyRoute,
    ]),
  );
  return {
    account,
    reported: reportedQuota(registry, account, now),
    projects: evaluated.projects,
    lease: evaluated.lease,
    revision,
    node: evaluated.nodeName,
    ...(evaluated.safety.exitIpMasked ? { exitIpMasked: evaluated.safety.exitIpMasked } : {}),
  };
}

// Do not search the project-controlled PATH for an alternate Cage installation.
export function cageExecutable() {
  const home = os.homedir();
  let files: string[] = [];
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    files = [path.join(local, "Programs", "Cage", "resources", "cage.exe")];
  } else if (process.platform === "darwin") {
    files = [home, "/"].map((dir) => path.join(dir, "Applications/Cage.app/Contents/Resources/cage"));
  }
  return files.find((file) => fs.existsSync(file)) ?? null;
}

const inheritedEnv = {
  win32: [
    "SystemRoot",
    "WINDIR",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "HOMEPATH",
    "HOMEDRIVE",
    "TEMP",
    "TMP",
    "USERNAME",
    // Cage's bundled Windows OpenSSH requires PROGRAMDATA even for a local guest.
    "PROGRAMDATA",
  ],
  darwin: ["USER", "LOGNAME", "TMPDIR", "LANG"],
};

export function cageInstallation() {
  const home = os.homedir();
  const exe = cageExecutable();
  const platform = process.platform;
  if (platform !== "win32" && platform !== "darwin") throw new CageError("unsupported");
  if (!exe) throw new CageError("not-installed");
  const config = path.join(home, ".claude-cage", "config.json");
  const env: NodeJS.ProcessEnv = { CLAUDE_CAGE_CONFIG: config };
  // Cage runs the system's ssh on a Mac and finds its profile through HOME.
  if (platform === "darwin") Object.assign(env, { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
  for (const key of inheritedEnv[platform]) env[key] = process.env[key];
  return { exe, config, env };
}

async function readConfig(file: string, missing: Issue, signal?: AbortSignal) {
  try {
    return JSON.parse(await fs.promises.readFile(file, { encoding: "utf8", signal }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError)
      throw new CageError(missing);
    throw error;
  }
}

export async function readCageStatus(op: "status" | "proxy.status", signal?: AbortSignal) {
  return callCage(op, signal);
}

export async function refreshCageAccount(id: string, signal?: AbortSignal, timeout = 25000) {
  if (!validId(id)) throw new CageError("no-account");
  return callCage("claude-accounts.change", signal, { action: "refresh", id }, timeout);
}

// Cage mounts this folder next to the existing ones and answers once the guest
// can read it. `add` remembers the grant. Without `activate`, Cage keeps its
// current project and does not restart the plugins that follow it.
export async function openCageProject(workspace: string, signal?: AbortSignal) {
  return string(
    (await callCage("project.open", signal, { workspace, add: true, activate: false }, 40000)).workspace,
  );
}

async function callCage(
  op: "status" | "proxy.status" | "claude-accounts.change" | "project.open",
  signal?: AbortSignal,
  input?: Record<string, unknown>,
  timeout = 6000,
) {
  const { exe, config, env } = cageInstallation();
  const command = execute(exe, ["agent", "call", op, ...(input ? ["--input", "-"] : [])], {
    env,
    signal,
    windowsHide: true,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
  if (input) {
    const stdin = command.child.stdin;
    stdin?.once("error", () => command.child.kill());
    stdin?.end(JSON.stringify(input) + "\n");
  }
  const { stdout } = await command;
  const result = JSON.parse(stdout);
  if (
    result.protocol !== 1 ||
    result.status !== "completed" ||
    !result.config_path ||
    path.relative(config, path.resolve(result.config_path)) !== ""
  )
    throw new CageError("unavailable");
  return object(result.data);
}

export async function readAccounts(signal?: AbortSignal) {
  const { config } = cageInstallation();
  return readConfig(path.join(path.dirname(config), "claude-accounts.json"), "no-account", signal);
}

export function checkProviders(settings: unknown, root: string) {
  const data = object(settings);
  const instances = object(data.providerInstances);
  const provider = object(instances[instanceId]);
  const config = object(provider.config);
  const matches = (value: unknown, file: string) =>
    typeof value === "string" && below(physical(file), physical(value)) === "";
  if (
    object(instances.claudeAgent).enabled !== false ||
    Object.entries(instances).some(
      ([id, v]) => id !== instanceId && object(v).driver === "claudeAgent" && object(v).enabled !== false,
    )
  )
    throw new CageError("local-claude");
  if (
    provider.driver !== "claudeAgent" ||
    provider.enabled !== true ||
    !matches(config.binaryPath, launcherFile(root)) ||
    !matches(config.homePath, hostPath(root).join(root, profileDirectory)) ||
    string(config.launchArgs) ||
    provider.usageAccess === "allowed" ||
    (provider.environment != null &&
      (!Array.isArray(provider.environment) || provider.environment.length > 0)) ||
    data.fallbackModelSelection != null
  )
    throw new CageError("settings");
  for (const entry of Object.values(object(data.projectSettingsOverrides))) {
    for (const [id, v] of Object.entries(object(object(entry).providerInstances))) {
      if (
        id === instanceId ||
        (object(v).enabled !== false &&
          (id === "claudeAgent" ||
            object(instances[id]).driver === "claudeAgent" ||
            object(v).driver === "claudeAgent"))
      )
        throw new CageError("local-claude");
    }
  }
}

export async function readAdmission(pin: Pin, root: string, signal?: AbortSignal): Promise<Admission> {
  if (!validHash(pin.account) || !path.isAbsolute(pin.settings)) throw new CageError("settings");
  checkProviders(await readConfig(pin.settings, "settings", signal), root);
  const [status, proxy, registry] = await Promise.all([
    readCageStatus("status", signal),
    readCageStatus("proxy.status", signal),
    readAccounts(signal),
  ]);
  return inspectCage(pin.account, status, proxy, registry);
}

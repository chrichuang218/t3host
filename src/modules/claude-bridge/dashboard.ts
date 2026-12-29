import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFile } from "../../core/json-file";
import type { BackendModule } from "../types";
import { appendAuditAsync, auditFilePath, readAudit } from "./audit";
import {
  type AuditEntry,
  CageError,
  type CageSafety,
  freshDiagnosis,
  type Identity,
  type Issue,
  instanceId,
  object,
  validId,
} from "./contract";
import {
  type CachedDiagnosis,
  clearDiagnosis,
  diagnosisKey,
  restoreDiagnosis,
  sameKey,
  saveDiagnosis,
} from "./diagnosis-cache";
import { type Diagnosis, diagnoseProvider, type QuotaReading, reportedQuota } from "./diagnostic";
import {
  cageExecutable,
  checkProviders,
  eligibleAccounts,
  extractSafety,
  inspectCage,
  readAccounts,
  readCageStatus,
  refreshCageAccount,
} from "./guard";
import { installBridge, launcherPlan, providerSettings, verifyLauncher } from "./install";
import {
  acquireQuotaLock,
  type ProbeQuotaPolicy,
  type QuotaLock,
  readProbeQuotaPolicy,
  recordQuotaAttempt,
  setProbeQuotaEnabled,
} from "./probe-refresh";
import { accountRow, quotaFreshMs } from "./quota";

export interface CageStatus {
  checkedAt: number;
  accounts: string[];
  account?: string;
  expiresAt?: number;
  projects?: number;
  stage: "cage" | "safety" | "launcher" | "provider" | "check";
  issue?: Issue | "fallback" | "disabled" | "damaged" | "build";
  paths?: { binaryPath: string; homePath: string };
  diagnosis?: Diagnosis;
  diagnosisCheckedAt?: number;
  quotaCheckedAt?: number;
  safety?: CageSafety;
  audit?: AuditEntry[];
  probeQuota?: ProbeQuotaPolicy;
}

interface SnapshotMeta {
  status: CageStatus;
  revision?: string;
  reported?: QuotaReading;
  // Cage's internal ID never crosses the renderer RPC boundary.
  targetId?: string;
}

export interface CageModuleDeps {
  refreshQuota?: (id: string) => Promise<unknown>;
  snapshot?: (dataDir: string, selected?: string) => Promise<SnapshotMeta>;
  diagnose?: (dataDir: string, account: string) => Promise<Diagnosis>;
}

function issue(error: unknown): Issue {
  return error instanceof CageError ? error.issue : "unavailable";
}

function inspectSetupInternal(
  dataDir: string,
  selected: string | undefined,
  settings: unknown,
  registry: unknown,
  status: unknown,
  proxy: unknown,
): SnapshotMeta {
  const safety = extractSafety(status, proxy);
  const result: CageStatus = {
    checkedAt: Date.now(),
    accounts: [],
    stage: "cage",
    ...(safety ? { safety } : {}),
  };
  let accounts: Identity[];
  try {
    accounts = eligibleAccounts(registry);
  } catch (error) {
    return { status: { ...result, issue: issue(error) } };
  }
  result.accounts = accounts.map((a) => a.name);
  const data = object(settings);
  const instances = object(data.providerInstances);
  const provider = object(instances[instanceId]);
  const current = object(provider.config).binaryPath;
  // Derive paths from the roster and this installation, never from a renderer.
  const account = selected
    ? accounts.find((a) => a.name === selected)
    : (accounts.find((a) => providerSettings(launcherPlan(dataDir, a).root).config.binaryPath === current) ??
      (accounts.length === 1 ? accounts[0] : undefined));
  result.account = account?.name;
  // Existing providers stay on their status screen when Cage goes offline.
  const plan = launcherPlan(dataDir, account ?? accounts[0]);
  const { root } = plan;
  const desired = providerSettings(root);
  const registered = account && instances[instanceId] && current === desired.config.binaryPath;
  let revision: string | undefined;
  try {
    if (!status || !proxy) throw new CageError("unavailable");
    const admission = inspectCage(plan.pin.account, status, proxy, registry);
    result.expiresAt = admission.lease;
    result.projects = admission.projects.length;
    revision = admission.revision;
  } catch (error) {
    result.issue = issue(error);
    if (!registered) return { status: result };
  }
  result.stage = "safety";
  if (!settings) return { status: { ...result, issue: "settings" } };
  if (data.fallbackModelSelection != null) return { status: { ...result, issue: "fallback" } };
  // Apply the launcher's own admission rules to the proposed registration before offering setup.
  try {
    checkProviders({ ...data, providerInstances: { ...instances, [instanceId]: desired } }, root);
  } catch (error) {
    return { status: { ...result, issue: issue(error) } };
  }
  result.stage = "launcher";
  if (!account || !fs.existsSync(root)) return { status: result };
  try {
    verifyLauncher(plan);
  } catch {
    return { status: { ...result, issue: "damaged" } };
  }
  result.paths = desired.config;
  result.stage = "provider";
  if (!instances[instanceId]) return { status: result };
  if (provider.enabled === false) return { status: { ...result, issue: "disabled" } };
  try {
    checkProviders(data, root);
  } catch (error) {
    return { status: { ...result, issue: issue(error) } };
  }
  const targetId = accountRow(registry, account)?.id;
  const probeQuota = readProbeQuotaPolicy(path.join(dataDir, "claude-native"));
  return {
    status: { ...result, stage: "check", probeQuota },
    revision,
    targetId: validId(targetId) ? targetId : undefined,
    reported: reportedQuota(registry, account, result.checkedAt),
  };
}

export function inspectSetup(
  dataDir: string,
  selected: string | undefined,
  settings: unknown,
  registry: unknown,
  status: unknown,
  proxy: unknown,
): CageStatus {
  return inspectSetupInternal(dataDir, selected, settings, registry, status, proxy).status;
}

function desktopSettings() {
  return readJsonFile(path.join(os.homedir(), ".t3", "userdata", "settings.json"));
}

async function snapshotWithMeta(dataDir: string, selected?: string): Promise<SnapshotMeta> {
  const audit = readAudit(auditFilePath(dataDir), 30);
  const empty: CageStatus = { checkedAt: Date.now(), stage: "cage", accounts: [], audit };
  if (!cageExecutable()) return { status: { ...empty, issue: "not-installed" } };
  try {
    const [registry, network] = await Promise.all([
      readAccounts(),
      // Keep the registered account visible when the management service is unavailable.
      Promise.all([readCageStatus("status"), readCageStatus("proxy.status")]).catch(() => null),
    ]);
    const settings = desktopSettings();
    const inspected = inspectSetupInternal(dataDir, selected, settings, registry, network?.[0], network?.[1]);
    return { ...inspected, status: { ...inspected.status, audit } };
  } catch (error) {
    return { status: { ...empty, issue: issue(error) } };
  }
}

function numberParam(value: unknown): string {
  if (typeof value !== "string" || !/^\d{2,10}$/.test(value)) throw new CageError("no-account");
  return value;
}

async function defaultDiagnose(dataDir: string, account: string): Promise<Diagnosis> {
  const identity = eligibleAccounts(await readAccounts()).find((a) => a.name === account);
  if (!identity) throw new CageError("no-account");
  const plan = launcherPlan(dataDir, identity);
  verifyLauncher(plan);
  return diagnoseProvider(plan.pin, plan.root, plan.assets);
}

function previousReading(entry: CachedDiagnosis, now: number) {
  const d = entry.diagnosis;
  if (!d.login) return;
  const reading = d.issue ? d.previous : { checkedAt: entry.checkedAt, session: d.session, weekly: d.weekly };
  if (reading && freshDiagnosis(reading.checkedAt, now)) return reading;
}

export function createCageModule(deps: CageModuleDeps = {}): BackendModule {
  const readSnapshot = deps.snapshot ?? snapshotWithMeta;
  const runDiagnose = deps.diagnose ?? defaultDiagnose;
  const refreshQuota = deps.refreshQuota ?? refreshCageAccount;
  let refreshing: { id: string; revision: string; result: Promise<string> } | undefined;
  async function syncLimits(dataDir: string, force: boolean) {
    // Opening T3's limits must not start Cage on machines without this provider.
    if (!deps.snapshot) {
      const instances = object(object(desktopSettings()).providerInstances);
      const provider = object(instances[instanceId]);
      if (provider.driver !== "claudeAgent" || provider.enabled !== true) return "inactive";
    }
    const before = await readSnapshot(dataDir);
    const now = Date.now();
    const key = diagnosisKey(before.status, before.revision, now);
    const id = before.targetId;
    if (!key || !id) return "failed";
    if (refreshing)
      return refreshing.id === id && refreshing.revision === key.revision ? refreshing.result : "failed";
    const prior = before.reported;
    if (!force && prior?.session && prior.weekly && now - prior.checkedAt < quotaFreshMs) return "recent";

    const result = (async () => {
      const nativeDir = path.join(dataDir, "claude-native");
      let waitedForLock = false;
      let lock: QuotaLock | null = acquireQuotaLock(nativeDir, now);
      if (!lock) {
        waitedForLock = true;
        // Another process (such as a usage-only launcher probe) is refreshing.
        // Wait briefly for it to finish, then re-verify admission before proceeding.
        const deadline = Date.now() + 10_000;
        while (!lock && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          lock = acquireQuotaLock(nativeDir);
        }
        if (!lock) return "failed";
      }
      try {
        if (waitedForLock) {
          const waited = await readSnapshot(dataDir);
          const waitedNow = Date.now();
          const waitedKey = diagnosisKey(waited.status, waited.revision, waitedNow);
          // Re-verify live admission and account binding before issuing any Cage refresh.
          if (!waitedKey || !sameKey(key, waitedKey) || waited.targetId !== id) {
            return "failed";
          }
          const waitedNext = waited.reported;
          if (
            !force &&
            waitedNext?.session &&
            waitedNext.weekly &&
            waitedNow - waitedNext.checkedAt < quotaFreshMs
          ) {
            return prior && waitedNext.checkedAt > prior.checkedAt ? "updated" : "recent";
          }
        }
        // Record attempt time before calling Cage so a subsequent native replay click
        // (even after a failed refresh) stays within the launcher's probe cooldown.
        recordQuotaAttempt(nativeDir, { countTowardsCap: false });
        // A completed command may have returned only cached data. Re-read the
        // bound roster and live gate before asking T3 to consume the sample.
        await refreshQuota(id);
        const after = await readSnapshot(dataDir);
        const current = diagnosisKey(after.status, after.revision, Date.now());
        const next = after.reported;
        if (
          !current ||
          !sameKey(key, current) ||
          after.targetId !== id ||
          !next ||
          next.checkedAt < Math.floor(now / 1000) * 1000 ||
          (prior && next.checkedAt <= prior.checkedAt)
        )
          return "failed";
        return next.session && next.weekly ? "updated" : "partial";
      } finally {
        lock.release();
      }
    })();
    refreshing = { id, revision: key.revision, result };
    try {
      return await result;
    } finally {
      refreshing = undefined;
    }
  }
  let generation = 0;
  let cached: (CachedDiagnosis & { gen: number }) | null = null;
  let pending: ReturnType<typeof diagnosisKey> = null;
  let restored = false;
  let checking = 0;
  const invalidate = (dataDir: string) => {
    generation++;
    cached = null;
    pending = null;
    restored = true;
    clearDiagnosis(dataDir);
  };

  async function buildStatus(account: unknown, dataDir: string): Promise<CageStatus> {
    const seenGen = generation;
    const { status, revision, reported } = await readSnapshot(
      dataDir,
      account == null ? undefined : numberParam(account),
    );
    if (seenGen !== generation) return status;
    const now = Date.now();
    const key = diagnosisKey(status, revision, now);
    // A lapse or change while a check runs means its result cannot be trusted.
    if (key ? pending && !sameKey(key, pending) : checking > 0) {
      invalidate(dataDir);
      return status;
    }
    // A transient lapse (a failed or slow Cage read, a late renewal, a network
    // blip) only hides the result. The same account, launcher and gate run bring
    // it back; a different one revokes it below.
    if (!key) return status;
    if (!restored) {
      restored = true;
      const entry = restoreDiagnosis(dataDir, now);
      if (entry) cached = { ...entry, gen: generation };
      else clearDiagnosis(dataDir);
    }
    if (!cached) return status;
    // The gate renews independently. Only its live lease authorizes this
    // snapshot. Reading status must never extend the diagnosis TTL.
    if (!sameKey(cached, key) || !freshDiagnosis(cached.checkedAt, now)) {
      invalidate(dataDir);
      return status;
    }
    // Keep sign-in verification separate from the time of the quota sample.
    if (
      cached.diagnosis.login &&
      reported &&
      reported.checkedAt > cached.checkedAt &&
      reported.session &&
      reported.weekly
    ) {
      return {
        ...status,
        diagnosis: { login: true, issue: null, session: reported.session, weekly: reported.weekly },
        diagnosisCheckedAt: cached.checkedAt,
        quotaCheckedAt: reported.checkedAt,
      };
    }
    return { ...status, diagnosis: cached.diagnosis, diagnosisCheckedAt: cached.checkedAt };
  }

  return {
    id: "claude-cage",
    methods: {
      refreshLimits: {
        dangerous: true,
        async handler({ force }, { dataDir, log }) {
          try {
            return await syncLimits(dataDir, force === true);
          } catch (error) {
            log("Cage quota refresh failed", issue(error));
            return "failed";
          }
        },
      },
      setProbeRefresh: {
        dangerous: true,
        async handler({ enabled }, { dataDir }) {
          if (typeof enabled !== "boolean") throw new CageError("settings");
          const probeQuota = setProbeQuotaEnabled(path.join(dataDir, "claude-native"), enabled);
          const status = await buildStatus(undefined, dataDir);
          return { ...status, probeQuota };
        },
      },
      status: {
        handler: async ({ account }, { dataDir }) => buildStatus(account, dataDir),
      },
      prepare: {
        dangerous: true,
        async handler({ account }, { dataDir }) {
          const number = numberParam(account);
          invalidate(dataDir);
          const { status } = await readSnapshot(dataDir, number);
          if (status.stage !== "launcher" || status.account !== number || status.issue) return status;
          try {
            await installBridge(dataDir, number, false);
          } catch {
            return { ...status, issue: "build" };
          }
          return (await readSnapshot(dataDir, number)).status;
        },
      },
      check: {
        dangerous: true,
        async handler({ account }, { dataDir }) {
          checking++;
          try {
            return await runCheck(account, dataDir);
          } finally {
            checking--;
          }
        },
      },
    },
  };

  async function runCheck(account: unknown, dataDir: string): Promise<CageStatus> {
    const number = numberParam(account);
    const prior = restored ? cached : restoreDiagnosis(dataDir, Date.now());
    invalidate(dataDir);
    const myGen = generation;
    const before = await readSnapshot(dataDir, number);
    const startedAt = Date.now();
    const startKey = diagnosisKey(before.status, before.revision, startedAt);
    if (myGen !== generation || !startKey || startKey.account !== number) return before.status;
    pending = startKey;
    const auditPath = auditFilePath(dataDir);
    let diagnosis: Diagnosis;
    try {
      diagnosis = await runDiagnose(dataDir, number);
    } catch (error) {
      diagnosis = { login: false, issue: issue(error) };
    }
    const checkedAt = Date.now();
    const durationMs = Math.max(0, checkedAt - startedAt);
    const after = await readSnapshot(dataDir, number);

    const outcome = diagnosis.login
      ? diagnosis.issue && diagnosis.issue !== "unsupported"
        ? "terminated"
        : "completed"
      : "blocked";
    const auditIssue = diagnosis.login ? (diagnosis.issue ?? undefined) : diagnosis.issue;
    await appendAuditAsync(auditPath, {
      at: checkedAt,
      outcome,
      mode: "probe",
      account: number,
      ...(after.status.safety?.exitIpMasked
        ? { exitIpMasked: after.status.safety.exitIpMasked }
        : before.status.safety?.exitIpMasked
          ? { exitIpMasked: before.status.safety.exitIpMasked }
          : {}),
      ...(auditIssue ? { issue: auditIssue } : {}),
      durationMs,
    });
    const freshAudit = readAudit(auditPath, 30);
    const now = Date.now();
    const afterKey = diagnosisKey(after.status, after.revision, now);

    // If superseded by a newer check/invalidation, never overwrite cache or return stale/pre-check diagnosis.
    if (myGen !== generation) {
      if (
        cached &&
        cached.gen > myGen &&
        afterKey &&
        sameKey(cached, afterKey) &&
        freshDiagnosis(cached.checkedAt, now)
      ) {
        return {
          ...after.status,
          diagnosis: cached.diagnosis,
          diagnosisCheckedAt: cached.checkedAt,
          audit: freshAudit,
        };
      }
      return { ...after.status, audit: freshAudit };
    }

    if (!afterKey || !sameKey(startKey, afterKey) || !freshDiagnosis(checkedAt, now)) {
      invalidate(dataDir);
      return { ...after.status, audit: freshAudit };
    }
    pending = null;
    // A failed refresh can show a dated reading, never restore a successful verdict.
    if (diagnosis.login && (diagnosis.issue === "unavailable" || diagnosis.issue === "timeout")) {
      const local = prior && sameKey(prior, afterKey) ? previousReading(prior, now) : undefined;
      const previous =
        after.reported && (!local || after.reported.checkedAt > local.checkedAt) ? after.reported : local;
      if (previous) diagnosis = { ...diagnosis, previous };
    }
    cached = { gen: myGen, ...afterKey, diagnosis, checkedAt };
    saveDiagnosis(dataDir, cached);
    return {
      ...after.status,
      diagnosis,
      diagnosisCheckedAt: checkedAt,
      audit: freshAudit,
    };
  }
}

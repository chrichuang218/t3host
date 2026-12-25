export const issues = [
  "unsupported",
  "not-installed",
  "unavailable",
  "locked",
  "offline",
  "unsafe",
  "route",
  "local-claude",
  "no-account",
  "dedicated",
  "no-project",
  "changed",
  "identity",
  "project",
  "command",
  "settings",
  "guest",
  "timeout",
  "protocol",
  "disconnected",
] as const;

export type Issue = (typeof issues)[number];

const issueSet: ReadonlySet<string> = new Set(issues);
export const isIssue = (v: unknown): v is Issue => typeof v === "string" && issueSet.has(v);

export const safetyCheckIds = [
  "egress_policy",
  "proxy_transport",
  "dns_transport",
  "guest_settings",
  "browser_settings",
  "filesystem_boundary",
  "management_boundary",
  "fail_closed",
  "udp_policy",
  "ipv6_policy",
  "exit_consistency",
] as const;

export type SafetyCheckId = (typeof safetyCheckIds)[number];

export interface SafetyCheckItem {
  id: SafetyCheckId;
  passed: boolean;
}

export interface CageSafety {
  checks: SafetyCheckItem[];
  gateOpen: boolean;
  exitIpMasked?: string;
  udpBlocked: boolean;
  ipv6Blocked: boolean;
  routeLocked: boolean;
  projectNames: string[];
}

export class CageError extends Error {
  /** `detail` is shown to the user and may name the folder they chose. */
  constructor(
    readonly issue: Issue,
    readonly detail?: string,
  ) {
    super(issue);
  }
}

export type Json = Record<string, unknown>;
export const object = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
export const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const string = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export const validId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{24}$/.test(v);
export const validHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const isThreadId = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 256 &&
  !v.includes("..") &&
  /^\w/.test(v) &&
  /^(?:[\w.:-]|%[0-9A-Fa-f]{2})+$/.test(v);
export const leaseLimit = 15000;
// A sign-in check holds while the account, launcher and Cage network stay the
// same; every chat launch re-verifies the guest account on its own. Quota
// readings stay visible as long, but are marked out of date sooner.
export const diagnosisTtlMs = 24 * 60 * 60 * 1000;
export const quotaStaleMs = 30 * 60 * 1000;
export function freshDiagnosis(checkedAt: number | undefined, now: number) {
  return checkedAt !== undefined && checkedAt > 0 && checkedAt <= now && now - checkedAt < diagnosisTtlMs;
}
export const instanceId = "claude-cage";
export const executable = "t3host-claude.exe";
export const profileDirectory = "desktop-config";

export interface Identity {
  id: string;
  name: string;
  profile: string;
  subject: string;
}
export interface Project {
  name: string;
  guest: string;
}
export interface Admission {
  account: Identity;
  reported?: import("./quota").QuotaReading;
  projects: Project[];
  lease: number;
  revision: string;
  node: string;
  exitIpMasked?: string;
}
export interface Pin {
  account: string;
  settings: string;
}
export const modes = ["version", "status", "probe", "chat", "text"] as const;
export type Mode = (typeof modes)[number];
export type AuditOutcome = "started" | "completed" | "blocked" | "terminated";
export type AuditMode = Mode | "unknown";
export interface AuditEntry {
  at: number;
  outcome: AuditOutcome;
  mode: AuditMode;
  account?: string;
  project?: string;
  exitIpMasked?: string;
  issue?: Issue;
  durationMs?: number;
}
export interface Invocation {
  mode: Mode;
  args: string[];
  // Only shared folders have a host ↔ guest path mapping.
  cwd: string | null;
  // Owner of the guest working directory. Delegates keep their own threadId.
  scratchThreadId?: string;
  threadId?: string;
}
export interface Start extends Invocation {
  profile: string;
  subject: string;
}

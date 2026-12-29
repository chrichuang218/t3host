import {
  CheckIcon,
  CircleCheckIcon,
  CircleXIcon,
  ClipboardCopyIcon,
  FolderIcon,
  GaugeIcon,
  GlobeIcon,
  HistoryIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  UserRoundIcon,
} from "lucide-react";
import { use, useEffect, useState } from "react";
import type { AuditEntry, AuditOutcome, CageSafety } from "../../../../modules/claude-bridge/contract";
import type { CageStatus } from "../../../../modules/claude-bridge/dashboard";
import type { Limit } from "../../../../modules/claude-bridge/diagnostic";
import { ProviderIcon } from "../../icons/providers";
import { cn } from "../../lib/cn";
import { formatDateTime, formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { ViewActiveContext } from "../../shell/store";
import { Badge, type BadgeTone } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Card, Skeleton } from "../../ui/card";
import { Disclosure } from "../../ui/disclosure";
import { Switch } from "../../ui/switch";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useToast } from "../shared/toast";
import { auditModeLabel, auditOutcomeLabel, guidance, issueLabel, safetyCheckCopy } from "./copy";
import { displayLimits, isExpiredLimit, isStaleReading } from "./limits";
import type { useCageStatus } from "./useCageStatus";

type Tone = "success" | "warning" | "destructive" | "muted";

const DOT: Record<Tone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  muted: "bg-muted-foreground/48",
};

const iso = (ms: number) => new Date(ms).toISOString();

/** Re-renders its subtree every half minute so relative times stay honest. */
function useTick(ms = 30_000) {
  const visible = use(ViewActiveContext);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [visible, ms]);
}

function Ago({ at }: { at: number }) {
  return (
    <time dateTime={iso(at)} title={formatDateTime(iso(at))} className="tabular-nums">
      {formatRelative(iso(at))}
    </time>
  );
}

function LiveAgo({ at }: { at: number }) {
  useTick();
  return <Ago at={at} />;
}

function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return t(`${minutes} 分 ${seconds} 秒`, `${minutes}m ${seconds}s`);
}

function CopyField({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.show(t("请选中内容手动复制。", "Select the value to copy it manually."), "error");
    }
  }
  return (
    <div className="grid min-w-0 grid-cols-[8.5rem_minmax(0,1fr)_auto] items-center gap-3 py-1.5 ps-3 pe-1.5 max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-2 max-sm:gap-y-0.5">
      <span className="text-muted-foreground max-sm:col-span-2">{label}</span>
      <code className="min-w-0 select-text break-all font-mono text-foreground text-xs leading-5">
        {value}
      </code>
      <Button variant="ghost" size="icon-xs" aria-label={t(`复制${label}`, `Copy ${label}`)} onClick={copy}>
        {copied ? <CheckIcon className="text-success-foreground" /> : <ClipboardCopyIcon />}
      </Button>
    </div>
  );
}

function Registration({ paths }: { paths: NonNullable<CageStatus["paths"]> }) {
  const toast = useToast();
  const fields = [
    [t("显示名称", "Display name"), "Claude · Cage"],
    [t("实例 ID", "Instance ID"), "claude-cage"],
    [t("可执行文件路径", "Executable path"), paths.binaryPath],
    [t("配置目录", "Config directory"), paths.homePath],
  ];
  async function copyAll() {
    try {
      await navigator.clipboard.writeText(fields.map(([name, value]) => name + "\t" + value).join("\r\n"));
      toast.show(
        t(
          "已复制四项，可先粘贴到文本编辑器，再打开 T3 设置。",
          "Copied all four fields. Paste them into a text editor before opening T3 settings.",
        ),
      );
    } catch {
      toast.show(t("请选中内容手动复制。", "Select the values to copy them manually."), "error");
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-2.5 text-xs leading-relaxed">
      <p className="text-muted-foreground">
        {t(
          "进入 T3「设置 → 智能体提供方」，选择本机与所有项目。添加 Claude 或编辑现有 Claude · Cage，保存前填好以下四项。",
          "In T3 Settings → Agent providers, select this computer and all projects. Add Claude or edit Claude · Cage. Fill in these four fields before saving.",
        )}
      </p>
      <div className="min-w-0 divide-y divide-border/70 rounded-lg border bg-background/60 dark:bg-input/16">
        {fields.map(([label, value]) => (
          <CopyField key={label} label={label} value={value} />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button variant="outline" size="xs" onClick={copyAll}>
          <ClipboardCopyIcon />
          {t("复制全部", "Copy all")}
        </Button>
        <p className="min-w-0 flex-1 basis-60 text-muted-foreground">
          {t(
            "启动参数和环境变量留空，关闭用量访问。登录和更新 Claude Code 都在 Cage 内操作。",
            "Leave arguments and environment variables empty. Keep usage access off. Sign in and update Claude Code inside Cage.",
          )}
        </p>
      </div>
    </div>
  );
}

function LimitRow({
  label,
  limit,
  now,
  stale,
}: {
  label: string;
  limit: Limit;
  now: number;
  stale: boolean;
}) {
  if (isExpiredLimit(limit, now)) {
    return (
      <div className="grid gap-1.5" data-limit-state="expired">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
          <span className="text-muted-foreground">{label}</span>
          <span className="font-medium text-muted-foreground">
            {t("已到重置时间，等待最新额度", "Reset time passed · waiting for updated quota")}
          </span>
          {limit.resetsAt ? (
            <span className="ms-auto text-2xs text-muted-foreground tabular-nums">
              {t("上一周期", "Previous window")} {formatDateTime(limit.resetsAt)}
            </span>
          ) : null}
        </div>
      </div>
    );
  }
  const remaining = Math.min(100, Math.max(0, 100 - limit.used));
  const shown = Number(remaining.toFixed(1));
  const low = remaining < 20;
  return (
    <div className="grid gap-1.5" data-limit-state={stale ? "stale" : "active"}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span
          className={cn(
            "font-medium tabular-nums",
            stale ? "text-muted-foreground" : low && "text-warning-foreground",
          )}
        >
          {t(`剩余 ${shown}%`, `${shown}% left`)}
        </span>
        {limit.resetsAt ? (
          <span className="ms-auto text-2xs text-muted-foreground">
            {t("重置于", "Resets")} {formatDateTime(limit.resetsAt)}
          </span>
        ) : null}
      </div>
      <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/12">
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-500",
            stale ? "bg-muted-foreground/40" : low ? "bg-warning" : "bg-[#d97757]/80",
          )}
          style={{ width: `${remaining}%` }}
        />
      </div>
    </div>
  );
}

function passedCount(safety: CageSafety) {
  return safety.checks.filter((c) => c.passed).length;
}

interface Verdict {
  ok: boolean;
  tone: Tone;
  /** The short status in the row's badge. */
  label: string;
  /** What to do about it, shown inside the opened row when something is wrong. */
  detail?: string;
}

/** The safety gate in one badge: quiet when everything passed, specific when it did not. */
function safetyVerdict(
  safety: CageSafety,
  expired: boolean,
  refreshing: boolean,
  unavailable: boolean,
): Verdict {
  const total = safety.checks.length;
  const passed = passedCount(safety);
  const ok = !expired && safety.gateOpen && safety.routeLocked && passed === total;
  if (refreshing) return { ok, tone: "muted", label: t("刷新中…", "Refreshing…") };
  if (expired)
    return {
      ok,
      tone: "muted",
      label: t("已过期", "Expired"),
      detail: t("刷新后重新读取 Cage 安全报告。", "Refresh to read a current safety report from Cage."),
    };
  if (ok)
    return unavailable
      ? { ok, tone: "muted", label: t(`上次 ${passed}/${total}`, `Last ${passed}/${total}`) }
      : { ok, tone: "success", label: t(`${passed}/${total} 通过`, `${passed}/${total} passed`) };
  if (!safety.gateOpen)
    return {
      ok,
      tone: "warning",
      label: t("安全闸未开启", "Gate closed"),
      detail: t("安全闸关闭时 Claude 不会联网。", "Claude stays offline while the safety gate is closed."),
    };
  if (!safety.routeLocked)
    return {
      ok,
      tone: "warning",
      label: t("线路未锁定", "Route not locked"),
      detail: t("在 Cage 中确认代理线路。", "Check the proxy route in Cage."),
    };
  return {
    ok,
    tone: "warning",
    label: t(`${passed}/${total} 通过`, `${passed}/${total} passed`),
    detail: t("未通过的防线排在最前。", "Failed checks are listed first."),
  };
}

const VERDICT_BADGE: Record<Tone, BadgeTone> = {
  success: "success",
  warning: "warning",
  destructive: "destructive",
  muted: "default",
};

function Checklist({ safety }: { safety: CageSafety }) {
  // Failures first, so a problem is the first thing an opened row shows.
  const checks = [...safety.checks].sort((a, b) => Number(a.passed) - Number(b.passed));
  return (
    <ul className="grid gap-x-6 gap-y-px sm:grid-cols-2" data-slot="cage-safety-checks">
      {checks.map((check) => {
        const [name, description] = safetyCheckCopy(check.id);
        return (
          <li
            key={check.id}
            data-check={check.id}
            data-passed={check.passed}
            title={check.id}
            className="flex min-w-0 items-start gap-2.5 py-1.5"
          >
            {check.passed ? (
              <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success-foreground" />
            ) : (
              <CircleXIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 font-medium text-[13px] text-foreground leading-5">
                {name}
                {check.passed ? null : <Badge tone="destructive">{t("未通过", "Failed")}</Badge>}
              </p>
              <p className="text-muted-foreground text-xs leading-5">{description}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ProjectList({ names }: { names?: string[] }) {
  return (
    <div className="grid gap-2.5">
      {names?.length ? (
        <ul className="flex min-w-0 flex-wrap gap-1.5" data-slot="cage-projects">
          {names.map((name) => (
            <li
              key={name}
              className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md border bg-background/60 px-2 text-foreground dark:bg-input/24"
            >
              <FolderIcon className="size-3.5 shrink-0 text-icon-muted" />
              <span className="truncate font-mono text-xs">{name}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p>
        {t(
          "「无项目」为每个主会话保留独立的客机目录。同一工作区的委派任务共用这个目录。修改共享文件会直接写回本机原文件。不同工作树需分别共享。",
          "In “No project”, each main thread has its own VM folder. Delegated tasks in the same workspace use that folder too. Edits to shared files change the originals on this computer. Share each worktree separately.",
        )}
      </p>
    </div>
  );
}

const OUTCOME_TONE: Record<AuditOutcome, BadgeTone> = {
  started: "info",
  completed: "success",
  blocked: "destructive",
  terminated: "warning",
};

function AuditLog({ entries }: { entries: AuditEntry[] }) {
  useTick();
  if (!entries.length)
    return (
      <div className="flex flex-col items-center gap-1.5 px-6 py-7 text-center">
        <span className="mb-1 grid size-9 place-items-center rounded-md border bg-card text-icon-muted shadow-sm/5">
          <HistoryIcon className="size-4.5" />
        </span>
        <p className="font-medium text-foreground text-sm">{t("还没有审计记录", "No audit entries yet")}</p>
        <p className="max-w-sm text-balance">
          {t(
            "每次经 Cage 启动、检查或拦截 Claude 时，都会在本机记一条脱敏记录。",
            "Each time Cage starts, checks or blocks Claude, a redacted entry is kept on this computer.",
          )}
        </p>
      </div>
    );
  const seen = new Map<string, number>();
  return (
    <ol
      className="scrollbar-thin max-h-96 divide-y divide-border/60 overflow-y-auto overscroll-contain border-t"
      data-slot="cage-audit"
    >
      {entries.map((entry) => {
        const base = `${entry.at}-${entry.outcome}-${entry.mode}-${entry.issue ?? ""}-${entry.durationMs ?? ""}`;
        const seq = (seen.get(base) ?? 0) + 1;
        seen.set(base, seq);
        return (
          <li
            key={`${base}#${seq}`}
            data-outcome={entry.outcome}
            className="grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-x-3 px-4 py-2 max-[440px]:grid-cols-[minmax(0,1fr)_auto]"
          >
            <Badge tone={OUTCOME_TONE[entry.outcome]} dot className="mt-px justify-self-start">
              {auditOutcomeLabel(entry.outcome)}
            </Badge>
            <div className="min-w-0 max-[440px]:col-span-2 max-[440px]:row-start-2">
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-foreground leading-5">
                <span className="font-medium">{auditModeLabel(entry.mode)}</span>
                {entry.account ? (
                  <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
                    <UserRoundIcon className="size-3" />
                    {t(`账号 ${entry.account}`, `Account ${entry.account}`)}
                  </span>
                ) : null}
                {entry.project ? (
                  <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
                    <FolderIcon className="size-3 shrink-0" />
                    <span className="truncate font-mono">{entry.project}</span>
                  </span>
                ) : null}
              </p>
              {entry.issue || entry.exitIpMasked || entry.durationMs !== undefined ? (
                <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs leading-4">
                  {entry.issue ? (
                    <span
                      className={cn(
                        entry.outcome === "blocked"
                          ? "text-destructive-foreground"
                          : "text-warning-foreground",
                      )}
                    >
                      {issueLabel(entry.issue)}
                    </span>
                  ) : null}
                  {entry.exitIpMasked ? (
                    <span className="inline-flex items-center gap-1">
                      <GlobeIcon className="size-3" />
                      <span className="font-mono">{entry.exitIpMasked}</span>
                    </span>
                  ) : null}
                  {entry.durationMs !== undefined ? (
                    <span className="tabular-nums">
                      {t("耗时", "Took")} {duration(entry.durationMs)}
                    </span>
                  ) : null}
                </p>
              ) : null}
            </div>
            <span className="whitespace-nowrap pt-0.5 text-end text-2xs max-[440px]:col-start-2 max-[440px]:row-start-1">
              <Ago at={entry.at} />
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function AuditMeta({ entries }: { entries: AuditEntry[] }) {
  // A block is Cage doing its job, so it is counted, not raised as an alarm.
  const blocked = entries.filter((e) => e.outcome === "blocked").length;
  if (!entries.length) return <span>{t("无记录", "Empty")}</span>;
  return (
    <span className="tabular-nums">
      {t(`最近 ${entries.length} 条`, `Last ${entries.length}`)}
      {blocked ? t(` · 拦截 ${blocked} 次`, ` · ${blocked} blocked`) : null}
    </span>
  );
}

const STEPS = () => [
  [
    t("准备 Cage", "Prepare Cage"),
    t(
      "启动本地客机，在 Cage 内登录受管账号并确认联网检查通过。「无项目」无需共享文件夹。",
      "Start the local VM, sign in to a managed account inside Cage and verify networking. You can use No project without sharing a folder.",
    ),
  ],
  [
    t("关闭本机 Claude", "Disable local Claude"),
    t(
      "在 T3 设置中停用本机 Claude，移除项目覆盖并清除备用模型。",
      "In T3 settings, turn off local Claude and remove project overrides and fallback models.",
    ),
  ],
  [
    t("生成启动器", "Create launcher"),
    t(
      "在 T3Host 数据目录生成专用启动器，无需终端。",
      "Create a dedicated launcher in the T3Host folder without a terminal.",
    ),
  ],
  [
    t("添加提供方", "Add provider"),
    t(
      "填写专用启动器路径，保存后返回这里检查登录与额度。",
      "Set the launcher paths, save, then return here to check sign-in and limits.",
    ),
  ],
];

function LoadingCard() {
  return (
    <Card className="grid gap-4 p-4" aria-busy="true">
      <div className="flex items-center gap-3">
        <Skeleton className="size-10 rounded-xl" />
        <div className="grid flex-1 gap-2">
          <Skeleton className="h-4 w-48 max-w-full" />
          <Skeleton className="h-3 w-72 max-w-full" />
        </div>
      </div>
      <Skeleton className="h-16" />
    </Card>
  );
}

export function CageView({
  state,
  busy,
  error,
  expired,
  revalidating,
  request,
  setProbeRefresh,
}: ReturnType<typeof useCageStatus>) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [confirmProbeRefresh, setConfirmProbeRefresh] = useState(false);
  if (!state)
    return error ? (
      <Card className="flex flex-wrap items-center gap-3 p-4 text-sm">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-warning-surface text-warning-foreground">
          <ShieldAlertIcon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">{t("无法读取 Cage 状态。", "Could not read Cage status.")}</span>
        <Button size="sm" variant="outline" onClick={() => request("status")}>
          <RefreshCwIcon />
          {t("重试", "Retry")}
        </Button>
      </Card>
    ) : (
      <LoadingCard />
    );
  const d = state.diagnosis;
  const ready = state.stage === "check";
  const awaitingLease = revalidating && expired && !state.issue;
  const [headline, hint] = awaitingLease
    ? [
        t("正在刷新 Cage 状态…", "Refreshing Cage status…"),
        t("正在确认当前网络和安全租约。", "Verifying the current network and safety lease."),
      ]
    : guidance(state, expired);
  const warning = !!((expired && !awaitingLease) || state.issue || d?.issue);
  const account = state.account;
  const checking = busy === "check";
  const pending = awaitingLease ? t("刷新中…", "Refreshing…") : t("待检查", "Not checked");
  const canCheck = ready && !expired && !state.issue;
  // Limits are shown only after a verified sign-in. Anything else is a status, never a 0%.
  const now = Date.now();
  const limits = !checking && !expired ? displayLimits(d, now) : null;
  const previousAt = limits && "checkedAt" in limits ? limits.checkedAt : undefined;
  const checkedAt =
    !checking && d ? (previousAt ?? state.quotaCheckedAt ?? state.diagnosisCheckedAt) : undefined;
  // An old reading stays visible, greyed, instead of falling back to "not checked".
  const stale = !!limits && isStaleReading(checkedAt, now);
  const limitStatus = checking
    ? t("检查中…", "Checking…")
    : expired || !d
      ? pending
      : !d.login
        ? d.issue === "identity"
          ? t("需确认登录", "Sign-in required")
          : t("登录未验证，未查询", "Not queried before sign-in")
        : d.issue
          ? previousAt
            ? t("更新失败", "Refresh failed")
            : t("暂不可用", "Unavailable")
          : stale
            ? t("读数较旧，可重新检查", "Out of date · check again to update")
            : null;
  const verified = ready && !checking && !warning && !!d?.login;
  const tone: Tone =
    checking || awaitingLease ? "muted" : warning ? "warning" : verified ? "success" : "muted";
  const safety = state.safety;
  const audit = state.audit;
  const verdict = safety ? safetyVerdict(safety, expired, awaitingLease, !!state.issue) : null;
  const projectNames = safety?.projectNames;
  const projectCount = projectNames?.length ?? state.projects;
  const current = ["cage", "safety", "launcher", "provider"].indexOf(state.stage);
  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="cage-view" aria-busy={!!busy}>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start gap-x-3.5 gap-y-3 px-4 py-4">
          <span className="relative grid size-10 shrink-0 place-items-center rounded-xl border border-border/80 bg-background shadow-xs/5 dark:bg-input/32">
            <ProviderIcon provider="claude" className="size-5" />
            <span
              aria-hidden="true"
              className={cn(
                "absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card",
                DOT[tone],
                checking && "motion-safe:animate-status-pulse",
              )}
            />
          </span>
          <div className="min-w-0 flex-1 basis-56">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <h2 aria-live="polite" className="font-semibold text-base leading-6">
                {checking ? t("正在检查客机…", "Checking guest…") : headline}
              </h2>
              {/* A cached verdict is never re-announced as current: the badge waits for the
                  quiet status read on return, then fades in instead of swapping labels. */}
              {verified && !revalidating ? (
                <Badge tone="success" dot className="motion-safe:animate-rise">
                  {t("可以使用", "Ready to use")}
                </Badge>
              ) : null}
            </div>
            <p
              className={cn(
                "mt-1 text-pretty text-[13px] leading-relaxed",
                warning ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {hint}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 max-[480px]:basis-full">
            {canCheck ? (
              <Button
                data-slot="cage-check"
                size="sm"
                disabled={!!busy}
                onClick={(e) => {
                  if (e.nativeEvent.isTrusted) void request("check", account);
                }}
              >
                {checking ? <LoaderCircleIcon className="animate-spin" /> : null}
                {d ? t("重新检查", "Check again") : t("检查登录与额度", "Check sign-in & limits")}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size={canCheck ? "icon-sm" : "sm"}
              data-slot="cage-refresh"
              disabled={!!busy}
              aria-label={t("刷新本地配置", "Refresh local setup")}
              title={t("刷新本地配置", "Refresh local setup")}
              onClick={() => request("status")}
            >
              <RefreshCwIcon className={cn(busy === "status" && "animate-spin")} />
              {!canCheck ? t("刷新", "Refresh") : null}
            </Button>
          </div>
        </div>
        {ready ? (
          <div className="grid gap-3 border-t px-4 py-3.5" data-slot="cage-limits">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
              <span className="flex min-w-0 items-center gap-2.5">
                <GaugeIcon className="size-4 shrink-0 text-icon-muted" />
                {t("订阅限额", "Subscription limits")}
                {account ? (
                  <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
                    <UserRoundIcon className="size-3" />
                    {t(`账号 ${account}`, `Account ${account}`)}
                  </span>
                ) : null}
              </span>
              <span className="ms-auto flex flex-wrap items-center justify-end gap-x-1.5 text-muted-foreground text-xs">
                {checking ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : null}
                {limitStatus ? <span>{limitStatus}</span> : null}
                {limitStatus && checkedAt ? <span aria-hidden="true">·</span> : null}
                {checkedAt ? (
                  <span data-slot="cage-checked-at">
                    {previousAt
                      ? t("上次成功读取于", "Last successful reading")
                      : t("上次检查于", "Last checked")}{" "}
                    <LiveAgo at={checkedAt} />
                  </span>
                ) : null}
              </span>
            </div>
            {limits ? (
              limits.session || limits.weekly ? (
                <div className="grid gap-3 sm:grid-cols-2 sm:gap-6">
                  {limits.session ? (
                    <LimitRow label={t("5 小时", "5 hours")} limit={limits.session} now={now} stale={stale} />
                  ) : null}
                  {limits.weekly ? (
                    <LimitRow label={t("每周", "Weekly")} limit={limits.weekly} now={now} stale={stale} />
                  ) : null}
                </div>
              ) : (
                <p className="text-muted-foreground text-xs">
                  {t("客机没有返回限额窗口。", "The guest returned no limit windows.")}
                </p>
              )
            ) : null}
            {state.probeQuota ? (
              <div
                className="flex min-w-0 items-start justify-between gap-3 border-t border-border/60 pt-3"
                data-slot="cage-probe-refresh"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium text-foreground">
                    <span>
                      {t("远程 / 手机端用量按需刷新", "On-demand refresh for remote & mobile limits")}
                    </span>
                    {state.probeQuota.autoDisabled ? (
                      <Badge tone="warning">{t("已自动停用", "Auto-disabled")}</Badge>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-2xs text-muted-foreground leading-relaxed">
                    {state.probeQuota.autoDisabled
                      ? t(
                          "检测到探针行为变更已自动停用。确认 T3 版本兼容后可重新开启。",
                          "Auto-disabled after an unexpected settings probe. Re-enable once T3 compatibility is verified.",
                        )
                      : t(
                          "仅在收到 T3 限额探针时同步拉取 Cage 额度（60 秒冷却、每小时上限 20 次），跳过定时健康检查。如手机添加了 T3 用量小组件，App 在前台时每 5 分钟也可能触发。",
                          "Refreshes Cage limits only on T3 usage-only probes (60s cooldown, 20/hr cap), skipping periodic health checks. Mobile usage widgets may still trigger every 5 minutes while T3 is in the foreground.",
                        )}
                  </p>
                </div>
                <Switch
                  data-slot="cage-probe-refresh-switch"
                  aria-label={t("远程 / 手机端用量按需刷新", "On-demand refresh for remote & mobile limits")}
                  checked={state.probeQuota.enabled && !state.probeQuota.autoDisabled}
                  disabled={!!busy}
                  onCheckedChange={(checked) => {
                    if (checked) {
                      setConfirmProbeRefresh(true);
                      return;
                    }
                    void setProbeRefresh(false).then((ok) => {
                      if (!ok) {
                        toast.show(
                          t("保存设置失败，请重试。", "Could not save this setting. Try again."),
                          "error",
                        );
                      }
                    });
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <ol className="border-t py-1.5" data-slot="cage-steps">
            {STEPS().map(([title, description], i, all) => (
              <li
                key={title}
                aria-current={i === current ? "step" : undefined}
                className={cn(
                  "relative flex items-start gap-3 px-4 py-2.5",
                  i < all.length - 1 &&
                    "before:absolute before:start-[1.625rem] before:top-8 before:-bottom-2 before:w-px before:bg-border",
                  i < current && "before:bg-success/40",
                )}
              >
                <span
                  className={cn(
                    "relative inline-flex size-5 shrink-0 items-center justify-center rounded-full font-medium text-2xs tabular-nums",
                    i < current
                      ? "bg-success-surface text-success-foreground"
                      : i === current
                        ? "bg-primary text-primary-foreground shadow-primary/24 shadow-xs"
                        : "border border-border bg-card text-muted-foreground",
                  )}
                >
                  {i < current ? <CheckIcon className="size-3" /> : i + 1}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2 pt-px">
                  <h3
                    className={cn(
                      "flex items-center gap-2 font-medium text-sm leading-5",
                      i > current && "text-muted-foreground",
                    )}
                  >
                    {title}
                    {i < current ? (
                      <span className="font-normal text-2xs text-success-foreground">
                        {t("已完成", "Done")}
                      </span>
                    ) : null}
                  </h3>
                  {i === current && i !== 3 ? (
                    <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>
                  ) : null}
                  {i === 2 && current >= 2 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-2 text-muted-foreground text-xs">
                        {t("Cage 账号", "Cage account")}
                        <select
                          className="h-7 cursor-pointer rounded-md border border-input bg-background px-2 text-foreground text-xs shadow-xs/5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 disabled:cursor-default disabled:opacity-64 dark:bg-input/32"
                          disabled={!!busy}
                          value={account ?? ""}
                          onChange={(e) => request("status", e.target.value)}
                        >
                          {!account ? (
                            <option value="" disabled>
                              {t("选择账号", "Select account")}
                            </option>
                          ) : null}
                          {state.accounts.map((value) => (
                            <option value={value} key={value}>
                              {value}
                            </option>
                          ))}
                        </select>
                      </label>
                      {current === 2 ? (
                        <Button
                          data-slot="cage-prepare"
                          size="sm"
                          disabled={!!busy || !account || expired || state.issue === "damaged"}
                          onClick={() => setConfirm(true)}
                        >
                          {busy === "prepare" ? <LoaderCircleIcon className="animate-spin" /> : null}
                          {title}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  {i === 3 && state.paths ? <Registration paths={state.paths} /> : null}
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>
      {/* Details stay one quiet row each until opened; a failing safety check opens its own row. */}
      <Card className="divide-y divide-border/70 overflow-hidden">
        {safety && verdict ? (
          <Disclosure
            slot="cage-safety"
            open={verdict.tone === "warning" || undefined}
            icon={
              verdict.tone === "warning" ? (
                <ShieldAlertIcon className="text-warning-foreground" />
              ) : (
                <ShieldCheckIcon />
              )
            }
            title={t("安全检查", "Safety checks")}
            meta={
              <>
                {safety.exitIpMasked ? (
                  <span
                    className="inline-flex items-center gap-1 font-mono max-[440px]:hidden"
                    title={t("出口 IP（脱敏）", "Exit IP (masked)")}
                  >
                    <GlobeIcon className="size-3 text-icon-muted" />
                    {safety.exitIpMasked}
                  </span>
                ) : null}
                <Badge tone={VERDICT_BADGE[verdict.tone]}>{verdict.label}</Badge>
              </>
            }
          >
            {verdict.detail ? (
              <p className={cn("mb-2", verdict.tone === "warning" && "text-warning-foreground")}>
                {verdict.detail}
              </p>
            ) : null}
            <Checklist safety={safety} />
          </Disclosure>
        ) : null}
        <Disclosure
          slot="cage-shared"
          icon={<FolderIcon />}
          title={t("共享项目", "Shared projects")}
          meta={
            projectCount === undefined ? null : (
              <span className="tabular-nums">{t(`${projectCount} 个`, `${projectCount}`)}</span>
            )
          }
        >
          <ProjectList names={projectNames} />
        </Disclosure>
        {audit ? (
          <Disclosure
            slot="cage-audit-log"
            icon={<HistoryIcon />}
            title={t("审计记录", "Audit log")}
            meta={<AuditMeta entries={audit} />}
            flush
          >
            <AuditLog entries={audit} />
          </Disclosure>
        ) : null}
        {ready && state.paths ? (
          <Disclosure
            slot="cage-provider"
            icon={<Settings2Icon />}
            title={t("提供方配置与停用", "Provider setup & removal")}
          >
            <div className="grid gap-3">
              <Registration paths={state.paths} />
              <p className="border-t pt-3">
                {t(
                  "升级后如提示重新配置，生成启动器并在原提供方更新两条路径。停用前切换到其他模型，再到 T3 智能体提供方停用或移除 Claude · Cage。仅关闭 T3Host 不会停用它。",
                  "After an upgrade, regenerate the launcher if prompted and replace both paths on the same provider. To disable, switch to a different model, then turn off or remove Claude · Cage in Agent providers. Closing T3Host alone does not disable it.",
                )}
              </p>
            </div>
          </Disclosure>
        ) : null}
      </Card>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("生成 Claude · Cage 启动器？", "Create the Claude · Cage launcher?")}
        description={t(
          `为账号 ${account} 在 T3Host 数据目录生成启动器。不会修改 T3 设置，也不会登录或发送消息。`,
          `Create a launcher for account ${account} in the T3Host folder. This does not change T3 settings, sign in or send messages.`,
        )}
        confirmLabel={t("生成启动器", "Create launcher")}
        onConfirm={() => request("prepare", account)}
      />
      <ConfirmDialog
        open={confirmProbeRefresh}
        onOpenChange={setConfirmProbeRefresh}
        title={t("开启远程 / 手机端用量按需刷新？", "Enable on-demand refresh for remote & mobile limits?")}
        description={t(
          "开启后，T3 收到仅限额探针时将在初始化窗口内同步刷新 Cage 额度（跳过定时健康检查，附带 60 秒冷却、每小时上限 20 次与异常自动停用保护）。注意：若手机添加了 T3 用量小组件，App 在前台时每 5 分钟也可能触发。",
          "When enabled, T3 usage-only probes refresh Cage limits synchronously during initialize (skipping periodic health checks, with a 60s cooldown, 20/hr cap and auto-disable tripwire). Note: if you install the T3 mobile usage widget, foreground widget updates may also trigger every 5 minutes.",
        )}
        confirmLabel={t("开启", "Enable")}
        onConfirm={async () => {
          const ok = await setProbeRefresh(true);
          if (!ok) throw new Error(t("保存设置失败，请重试。", "Could not save this setting. Try again."));
        }}
      />
    </div>
  );
}

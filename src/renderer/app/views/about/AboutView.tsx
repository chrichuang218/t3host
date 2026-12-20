// Settings: the version and its updates, the capsule settings, then diagnostics that stay folded
// while everything works. Each fact appears once; problems are the only thing shown unasked.
import {
  ArrowRightIcon,
  BugIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleXIcon,
  ClipboardCopyIcon,
  FolderOpenIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { DoctorCheck, DoctorReport } from "../../../../host/doctor";
import { T3HostMark } from "../../icons/providers";
import { cn } from "../../lib/cn";
import { formatDateTime, formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { type RpcCall, useHost } from "../../lib/rpc";
import { useAsync } from "../../lib/use-async";
import { Badge, type BadgeTone } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Card, CardHeader, KeyValue, Skeleton } from "../../ui/card";
import { Disclosure } from "../../ui/disclosure";
import { SessionUsageCard } from "../session-usage/SessionUsageCard";
import { useToast } from "../shared/toast";
import { UpdateRow } from "./UpdateRow";

const STATUS_ICON: Record<DoctorCheck["status"], ReactNode> = {
  ok: <CircleCheckIcon className="size-4 text-success-foreground" />,
  warn: <CircleAlertIcon className="size-4 text-warning-foreground" />,
  fail: <CircleXIcon className="size-4 text-destructive-foreground" />,
  info: <CircleDotIcon className="size-4 text-icon-muted" />,
};

type Tone = "success" | "warning" | "destructive" | "muted";

const DOT: Record<Tone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  muted: "bg-muted-foreground/48",
};

const isProblem = (check: DoctorCheck) => check.status === "fail" || check.status === "warn";

function CheckRow({ check }: { check: DoctorCheck }) {
  return (
    <li data-status={check.status} className="flex gap-3 px-4 py-2.5">
      <span className="mt-0.5 shrink-0">{STATUS_ICON[check.status]}</span>
      <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
        <div className="text-foreground leading-5">{check.title}</div>
        {check.detail ? (
          <div className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-normal">
            {check.detail}
          </div>
        ) : null}
        {check.hint ? (
          <div className="flex items-start gap-1 text-info-foreground text-xs leading-normal">
            <ArrowRightIcon className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0 break-words">{check.hint}</span>
          </div>
        ) : null}
      </div>
    </li>
  );
}

const cachedDoctorReports = new WeakMap<RpcCall, DoctorReport>();

export function AboutView() {
  const { rpc, version, mode } = useHost();
  const toast = useToast();
  const [nonce, setNonce] = useState(0);
  const doctor = useAsync(() => rpc<DoctorReport>("host:doctor"), String(nonce));
  // Only cache results accepted by useAsync, never a superseded background read.
  useEffect(() => {
    if (doctor.data) cachedDoctorReports.set(rpc, doctor.data);
  }, [rpc, doctor.data]);
  const report = doctor.data ?? cachedDoctorReports.get(rpc);
  const loading = doctor.loading && (!report || nonce > 0);
  const bridge = report?.bridge ?? null;
  const [copied, setCopied] = useState(false);
  const copyReport = async () => {
    try {
      const { markdown } = await rpc<{ markdown: string }>("host:diagnosticReport");
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast.show(t("已复制脱敏诊断报告", "Redacted diagnostic report copied"));
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const checks = report?.checks ?? [];
  const problems = checks.filter(isProblem);
  const others = checks.filter((c) => !isProblem(c));
  const failing = problems.filter((c) => c.status === "fail").length;
  const warnings = problems.length - failing;
  const mounted = bridge?.windows.filter((w) => w.renderer).length ?? 0;
  const [statusTone, statusText]: [Tone, string] = doctor.error
    ? ["warning", t("无法读取运行状态", "Could not read the status")]
    : failing
      ? [
          "destructive",
          t(`${failing} 个问题需要处理`, `${failing} problem${failing === 1 ? "" : "s"} to fix`),
        ]
      : warnings
        ? ["warning", t(`${warnings} 个提醒`, `${warnings} warning${warnings === 1 ? "" : "s"}`)]
        : bridge
          ? ["success", t("运行正常", "Running normally")]
          : mode === "web"
            ? ["muted", t("独立仪表盘（浏览器）", "Standalone dashboard (browser)")]
            : ["muted", t("桥接没有在运行", "The bridge is not running")];
  const launch = report?.lastStartup;
  const launchTone: BadgeTone =
    launch?.outcome === "ready" || launch?.outcome === "focused" ? "success" : "warning";

  return (
    <div className="flex flex-col gap-4" data-slot="about">
      <Card className="overflow-hidden">
        <div className="flex min-w-0 items-center gap-3.5 px-4 py-4">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-border/80 bg-background shadow-xs/5 dark:bg-input/32">
            <T3HostMark className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-base tracking-tight">T3Host</h2>
              <Badge className="font-mono">v{version}</Badge>
              {report?.t3Version ? (
                <Badge tone="info" className="font-mono">
                  T3 Code {report.t3Version}
                </Badge>
              ) : null}
            </div>
            {report || doctor.error ? (
              <p
                className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs leading-5"
                data-slot="about-status"
              >
                <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", DOT[statusTone])} />
                <span
                  className={cn(
                    statusTone === "destructive" ? "text-destructive-foreground" : "text-muted-foreground",
                  )}
                >
                  {statusText}
                </span>
                {bridge ? (
                  <span className="text-muted-foreground">
                    ·{" "}
                    {t(
                      `已接入 ${mounted}/${bridge.windows.length} 个 T3 Code 窗口`,
                      `In ${mounted} of ${bridge.windows.length} T3 Code window${bridge.windows.length === 1 ? "" : "s"}`,
                    )}
                  </span>
                ) : null}
              </p>
            ) : (
              <Skeleton className="mt-1.5 h-3.5 w-40" />
            )}
          </div>
        </div>
        <UpdateRow />
      </Card>

      <SessionUsageCard />

      <Card className="overflow-hidden" data-slot="diagnostics">
        <CardHeader
          icon={<StethoscopeIcon />}
          title={t("诊断", "Diagnostics")}
          description={
            doctor.error
              ? undefined
              : !report
                ? t("正在检查…", "Checking…")
                : problems.length
                  ? [
                      failing && t(`${failing} 个错误`, `${failing} error${failing === 1 ? "" : "s"}`),
                      warnings && t(`${warnings} 个提醒`, `${warnings} warning${warnings === 1 ? "" : "s"}`),
                    ]
                      .filter(Boolean)
                      .join(t("，", ", "))
                  : t(`${checks.length} 项检查全部正常`, `All ${checks.length} checks passed`)
          }
          actions={
            <Button size="xs" variant="outline" onClick={() => setNonce((n) => n + 1)} disabled={loading}>
              <RefreshCwIcon className={cn(loading && "animate-spin")} />
              {t("重新检查", "Re-run")}
            </Button>
          }
        />
        {doctor.error ? (
          <div role="alert" className="flex items-center justify-between gap-3 border-t px-4 py-3 text-xs">
            <span className="min-w-0 break-words text-destructive-foreground">{doctor.error}</span>
            <Button size="xs" variant="outline" onClick={doctor.reload}>
              {t("重试", "Retry")}
            </Button>
          </div>
        ) : !report ? (
          <div className="grid gap-2 border-t px-4 py-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-5" />
            ))}
          </div>
        ) : (
          <>
            {problems.length ? (
              <ul className="divide-y divide-border/60 border-t" data-slot="doctor-problems">
                {problems.map((c) => (
                  <CheckRow key={c.id} check={c} />
                ))}
              </ul>
            ) : null}
            <div className="border-t">
              <Disclosure
                slot="doctor-details"
                title={t("详细信息", "Details")}
                meta={
                  problems.length
                    ? t(`其余 ${others.length} 项检查 · 运行信息`, `${others.length} more checks · Runtime`)
                    : t(`${others.length} 项检查 · 运行信息`, `${others.length} checks · Runtime`)
                }
                flush
              >
                <ul className="divide-y divide-border/60 border-t" data-slot="doctor-checks">
                  {others.map((c) => (
                    <CheckRow key={c.id} check={c} />
                  ))}
                </ul>
                <dl className="divide-y divide-border/60 border-t py-1" data-slot="about-runtime">
                  {bridge ? (
                    <>
                      <KeyValue label={t("桥接进程", "Bridge process")} mono>
                        pid {bridge.pid} · {bridge.phase}
                      </KeyValue>
                      <KeyValue label={t("调试端口", "Debug port")} mono>
                        127.0.0.1:{bridge.cdpPort ?? "—"}
                      </KeyValue>
                      <KeyValue label={t("启动于", "Started")}>
                        <span title={formatDateTime(bridge.startedAt)}>
                          {formatRelative(bridge.startedAt)}
                        </span>
                      </KeyValue>
                    </>
                  ) : null}
                  <KeyValue label="Node.js" mono>
                    {report.node}
                  </KeyValue>
                  <KeyValue label={t("平台", "Platform")} mono>
                    {report.platform}
                  </KeyValue>
                </dl>
                {launch ? (
                  <div className="border-t" data-slot="about-launch">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3 pb-1.5">
                      <span className="font-medium text-foreground text-sm">
                        {t("最近一次启动", "Last launch")}
                      </span>
                      <Badge tone={launchTone} dot>
                        {launch.outcome ?? t("进行中", "running")}
                      </Badge>
                      <span className="ms-auto text-2xs tabular-nums">
                        {formatDateTime(launch.startedAt)}
                      </span>
                      <code className="basis-full break-all font-mono text-2xs">{launch.command}</code>
                    </div>
                    <ol className="pb-2">
                      {launch.stages.map((stage) => (
                        <li
                          key={`${stage.name}-${stage.ms}`}
                          className="grid min-w-0 grid-cols-[auto_minmax(6rem,auto)_minmax(0,1fr)_auto] items-center gap-x-2.5 px-4 py-1 text-sm max-sm:grid-cols-[auto_minmax(0,1fr)_auto]"
                        >
                          {stage.ok ? (
                            <CheckIcon className="size-3.5 shrink-0 text-success-foreground" />
                          ) : (
                            <CircleXIcon className="size-3.5 shrink-0 text-destructive-foreground" />
                          )}
                          <span className="truncate font-mono text-foreground text-xs">{stage.name}</span>
                          <span className="min-w-0 truncate text-xs max-sm:hidden">{stage.detail}</span>
                          <span className="shrink-0 text-end font-mono text-2xs tabular-nums">
                            +{stage.ms} ms
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : null}
              </Disclosure>
            </div>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3" data-slot="about-actions">
          <Button size="sm" variant="outline" onClick={copyReport}>
            {copied ? <CheckIcon className="text-success-foreground" /> : <ClipboardCopyIcon />}
            {t("复制诊断报告", "Copy diagnostic report")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => rpc("host:openExternal", { target: "issues" })}>
            <BugIcon />
            {t("报告问题", "Report a bug")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => rpc("host:openDataDir")}>
            <FolderOpenIcon />
            {t("打开数据目录", "Open data folder")}
          </Button>
          <span className="ms-auto text-pretty text-2xs text-muted-foreground max-sm:basis-full">
            {t(
              "报告已脱敏，可直接附在问题反馈中。",
              "The report is redacted and safe to attach to an issue.",
            )}
          </span>
        </div>
      </Card>

      <footer className="grid gap-1 px-1 text-2xs text-muted-foreground leading-normal">
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-success-foreground" />
          <span>
            {t(
              "零遥测 · 不修改 T3 Code 安装文件 · 只读打开它的数据库 · 调试端口只监听 127.0.0.1",
              "Zero telemetry · T3 Code's installation unchanged · Its database opened read-only · Debug port on 127.0.0.1 only",
            )}
          </span>
          <button
            type="button"
            className="cursor-pointer rounded-sm text-info-foreground underline-offset-2 outline-none hover:underline focus-visible:underline"
            onClick={() => rpc("host:openExternal", { target: "security" })}
          >
            {t("安全说明", "Security details")}
          </button>
        </p>
        <p className="text-pretty">
          {t(
            "T3Host 是社区项目，与 T3 Tools 无关。T3 Code 是其各自所有者的商标。",
            "T3Host is a community project, not affiliated with T3 Tools. T3 Code is a trademark of its owners.",
          )}
        </p>
      </footer>
    </div>
  );
}

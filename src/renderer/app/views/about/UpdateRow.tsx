// Settings -> the update row under the version. Checking and installing start only from its buttons.
// Both run as jobs on the host; the row polls the job while one runs and stops afterwards.
import {
  CheckIcon,
  CircleAlertIcon,
  CircleArrowUpIcon,
  CircleCheckIcon,
  ClipboardCopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { type ReactNode, use, useEffect, useState } from "react";
import type { UpdateInfo } from "../../../../host/update-job";
import { cn } from "../../lib/cn";
import { formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useHost } from "../../lib/rpc";
import { ViewActiveContext } from "../../shell/store";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useToast } from "../shared/toast";

const POLL_MS = 1000;

/** Checks and installs only ever contact this source, named in the row so it is never a surprise. */
const releases = (info: UpdateInfo) => t(`GitHub Releases（${info.repo}）`, `GitHub Releases (${info.repo})`);

type Tone = "muted" | "success" | "info" | "warning";

interface Status {
  tone: Tone;
  text: string;
  /** When the job finished. */
  at?: string;
  /** Offer to install. */
  install?: boolean;
  /** A second line under the status. */
  hint?: string;
  /** Offer to open the folder with the install log. */
  log?: boolean;
}

const ICONS: Record<Tone, ReactNode> = {
  muted: <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />,
  success: <CircleCheckIcon className="size-4 text-success-foreground" />,
  info: <CircleArrowUpIcon className="size-4 text-info-foreground" />,
  warning: <CircleAlertIcon className="size-4 text-warning-foreground" />,
};

const LOG_HINT = () =>
  t("完整输出在数据目录的 update.log。", "The full output is in update.log in the data folder.");

function describe(info: UpdateInfo, mode: "t3" | "web"): Status | null {
  const job = info.job;
  if (!job) return null;
  if (job.running) {
    if (job.kind === "check")
      return {
        tone: "muted",
        text: t(`正在联系 ${releases(info)}…`, `Contacting ${releases(info)}…`),
      };
    return {
      tone: "muted",
      text: job.progress
        ? t(`正在更新：${job.progress}`, `Updating: ${job.progress}`)
        : t("正在更新…", "Updating…"),
      // Hot-swapping the bridge removes this UI; the new one reports on the footer button.
      hint:
        mode === "t3"
          ? t(
              "完成后 T3Host 会重新加载，这个窗口随之关闭，底栏的 T3Host 按钮会提示结果。",
              "T3Host reloads when it is done, which closes this window; the T3Host button in the sidebar then shows the result.",
            )
          : undefined,
    };
  }
  const at = job.finishedAt ?? job.startedAt;
  const log = job.kind === "install" && job.log;
  if (job.interrupted)
    return {
      tone: "warning",
      text: t(
        "上次更新没有完成：更新进程意外退出",
        "The last update did not finish: its process exited unexpectedly",
      ),
      at,
      log,
    };
  const r = job.result;
  if (!r?.ok)
    return { tone: "warning", text: r?.note ?? job.error ?? t("更新失败", "The update failed"), at, log };
  if (r.updated) {
    const done = t(`已更新到 v${r.latest}`, `Updated to v${r.latest}`);
    // A source checkout now runs from a private copy; say so once, right where it happened.
    const moved =
      r.channel === "git"
        ? t(
            "快捷方式已改用数据目录中的私有副本，源码目录没有改动。",
            "Your shortcuts now use the private copy in the data folder. Your source checkout is unchanged.",
          )
        : undefined;
    if (r.hotSwapped)
      return {
        tone: "success",
        text: t(
          `${done}，已切换到新版本，T3 Code 无需重启`,
          `${done} and switched over without restarting T3 Code`,
        ),
        at,
        hint: moved,
      };
    return r.note
      ? { tone: "warning", text: t(`${done}。${r.note}`, `${done}. ${r.note}`), at, hint: moved }
      : { tone: "success", text: done, at, hint: moved };
  }
  if (r.updateAvailable)
    return {
      tone: "info",
      text: t(`发现新版本 v${r.latest}`, `v${r.latest} is available`),
      hint: releases(info),
      at,
      install: true,
    };
  return {
    tone: "success",
    text:
      r.latest === r.current
        ? t("已是最新版本", "Up to date")
        : t("当前版本高于最新稳定版", "Your version is newer than the latest stable release"),
    hint: `GitHub Releases · v${r.latest}`,
    at,
  };
}

function confirmText(info: UpdateInfo, mode: "t3" | "web"): string {
  const version = info.job?.result?.latest;
  if (!version) return "";
  const download = t(
    `将从 GitHub Releases 下载 T3Host v${version}，校验 SHA-256 后离线安装。`,
    `T3Host will download v${version} from GitHub Releases, verify its SHA-256 digest and install it offline.`,
  );
  const how =
    info.channel === "npm"
      ? t("这会更新 npm 全局安装的 T3Host。", "This updates your global npm installation.")
      : info.channel === "git"
        ? t(
            "快捷方式会改用数据目录中的私有副本，源码目录保持不变。",
            "Shortcuts will switch to a private copy in the data folder. Your source checkout will stay unchanged.",
          )
        : t("新版会安装到 T3Host 数据目录。", "The new version goes in the T3Host data folder.");
  const after =
    mode === "web"
      ? t("更新后请重新运行 t3host web。", "Run t3host web again after updating.")
      : t("更新完成后自动切换，无需重启 T3 Code。", "T3Host switches over without restarting T3 Code.");
  return [download, how, after].join(t("", " "));
}

export function UpdateRow() {
  const { rpc, mode } = useHost();
  const visible = use(ViewActiveContext);
  const toast = useToast();
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);

  // Fetch once on mount, then only while the current job is running.
  useEffect(() => {
    if (!visible || error || (info && !info.job?.running)) return;
    let alive = true;
    const timer = setTimeout(
      () => {
        rpc<UpdateInfo>("host:updateInfo")
          .then((next) => {
            if (alive) setInfo(next);
          })
          .catch((err) => {
            if (alive) setError(String(err.message || err));
          });
      },
      info ? POLL_MS : 0,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [visible, rpc, info, error]);

  if (error)
    return (
      <div className="flex min-w-0 items-center gap-3 border-t px-4 py-3" data-slot="update">
        <CircleAlertIcon className="size-4 shrink-0 text-warning-foreground" />
        <span className="min-w-0 flex-1 break-words text-muted-foreground text-xs">
          {t("无法读取更新信息：", "Could not read update info: ")}
          {error}
        </span>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setInfo(null);
            setError(null);
          }}
        >
          {t("重试", "Retry")}
        </Button>
      </div>
    );
  if (!info) return null;
  const running = info.job?.running ?? false;
  const status = describe(info, mode);
  const checking = running && info.job?.kind === "check";
  const installing = running && info.job?.kind === "install";
  // Show a terminal command only when this installation needs a manual update.
  const manual = !!status?.install && !info.canInstall;

  const check = async () => {
    if (running) return;
    try {
      setInfo(await rpc<UpdateInfo>("host:checkUpdate"));
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const install = async () => {
    setInfo(await rpc<UpdateInfo>("host:installUpdate", { confirmed: true }));
  };

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(info.command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  return (
    <div className="border-t" data-slot="update">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <span className="shrink-0">
          {status ? ICONS[status.tone] : <CircleArrowUpIcon className="size-4 text-icon-muted" />}
        </span>
        {status ? (
          <div
            className="min-w-0 flex-1 basis-48 text-sm leading-5"
            role="status"
            data-slot="update-status"
            data-tone={status.tone}
          >
            <span className="break-words">{status.text}</span>
            {status.at ? (
              <span className="whitespace-nowrap text-muted-foreground text-xs">
                {" "}
                · {formatRelative(status.at)}
              </span>
            ) : null}
            {status.hint || status.log ? (
              <div className="mt-0.5 text-muted-foreground text-xs leading-normal">
                {status.hint ?? LOG_HINT()}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="min-w-0 flex-1 basis-48 text-sm leading-5">
            {t("版本更新", "Updates")}
            <div className="text-muted-foreground text-xs leading-normal">
              {t(
                `仅在检查或安装更新时访问 ${releases(info)}。`,
                `T3Host contacts ${releases(info)} only when you check for or install an update.`,
              )}
            </div>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          {status?.log ? (
            <Button size="xs" variant="ghost" onClick={() => rpc("host:openDataDir")}>
              <FolderOpenIcon />
              {t("打开", "Open")}
            </Button>
          ) : null}
          {status?.install && info.canInstall ? (
            <Button size="sm" onClick={() => setConfirming(true)} data-slot="update-install">
              <DownloadIcon />
              {t("更新", "Update")}
            </Button>
          ) : null}
          {installing ? null : (
            <Button size="xs" variant="outline" onClick={check} aria-busy={checking} data-slot="update-check">
              <RefreshCwIcon className={cn(checking && "animate-spin")} />
              {checking ? t("正在检查…", "Checking…") : t("检查更新", "Check for updates")}
            </Button>
          )}
        </div>
      </div>
      {manual ? (
        <div className="ps-11 pe-4 pb-3">
          <p className="text-muted-foreground text-xs">
            {t(
              "请在空目录中运行以下命令安装新版。",
              "Run this command in an empty folder to install the release.",
            )}
          </p>
          <div
            className="mt-2 flex min-w-0 items-center gap-2 rounded-lg border bg-background/60 py-1 ps-2.5 pe-1 dark:bg-input/24"
            data-slot="update-command"
          >
            <TerminalIcon className="size-3.5 shrink-0 text-icon-muted" />
            <code className="min-w-0 flex-1 select-text break-words font-mono text-xs">{info.command}</code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("复制命令", "Copy command")}
              onClick={copyCommand}
            >
              {copied ? <CheckIcon className="text-success-foreground" /> : <ClipboardCopyIcon />}
            </Button>
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("更新 T3Host？", "Update T3Host?")}
        description={confirmText(info, mode)}
        confirmLabel={t("更新", "Update")}
        onConfirm={install}
      />
    </div>
  );
}

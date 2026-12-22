import type {
  AuditMode,
  AuditOutcome,
  Issue,
  SafetyCheckId,
} from "../../../../modules/claude-bridge/contract";
import type { CageStatus } from "../../../../modules/claude-bridge/dashboard";
import { t } from "../../lib/i18n";
import { displayLimits } from "./limits";

export function guidance(s: CageStatus, expired: boolean): [string, string] {
  const d = s.diagnosis;
  if (expired)
    return [
      t("出口检查已过期", "Network check expired"),
      t("刷新后再确认 Cage 当前能否联网。", "Refresh to verify the current Cage connection."),
    ];
  if (d?.login && d.issue) {
    if (displayLimits(d, Date.now()))
      return [
        t("登录正常，额度更新失败", "Signed in · quota refresh failed"),
        t(
          "下方显示上次成功读取的额度，当前剩余额度可能已变化。请稍后重试。",
          "The last successful reading is shown below. Remaining quota may have changed. Try again later.",
        ),
      ];
    if (d.issue === "unsupported")
      return [
        t("登录正常，未提供订阅限额", "Signed in · no subscription limits"),
        t(
          "当前账号或客机 CLI 未提供限额数据。请在 Cage 内查看订阅。",
          "This account or guest CLI does not report limits. Check the subscription in Cage.",
        ),
      ];
    return [
      t("登录正常，额度暂不可用", "Signed in · limits unavailable"),
      d.issue === "timeout"
        ? t(
            "客机读取限额超过 4 秒。稍后再试，无需重新配置。",
            "The guest took more than four seconds to return limits. Retry later without changing the setup.",
          )
        : t(
            "客机没有返回可用的限额。稍后重试，保持本机的用量访问关闭。",
            "The guest returned no usable limits. Retry later and leave local usage access off.",
          ),
    ];
  }
  switch (s.issue ?? d?.issue) {
    case "not-installed":
      return [
        t("先安装并打开 Cage", "Install and open Cage"),
        t(
          "需要 Windows 版 Cage、本地 Debian 客机和 Node.js 22 或更高版本。准备好后点击刷新。",
          "Use Cage for Windows with a local Debian VM and Node.js 22 or later. Refresh when ready.",
        ),
      ];
    case "locked":
      return [
        t("Cage 已锁定", "Cage is locked"),
        t("先在 Cage 中解锁账号，再刷新。", "Unlock the account in Cage and refresh."),
      ];
    case "offline":
    case "unavailable":
    case "unsafe":
    case "route":
    case "changed":
      return [
        s.issue === "unavailable"
          ? t("无法连接 Cage", "Cage is unavailable")
          : t("Cage 网络未通过检查", "Cage network check failed"),
        t(
          "打开 Cage，确认客机已启动、网络未暂停且出口检查通过，再刷新。不会改用 Windows 直连。",
          "Open Cage, start the VM and check that networking is on and verified. Refresh to retry. No Windows fallback.",
        ),
      ];
    case "no-project":
    case "project":
      return [
        t("先共享项目文件夹", "Share a project folder"),
        t(
          "在 Cage 中共享要使用的 Windows 项目目录或工作树。也可以选择「无项目」，在客机目录中工作。",
          "Share the Windows project folder or worktree in Cage, or choose No project to work in a VM folder.",
        ),
      ];
    case "dedicated":
    case "no-account":
      return [
        t("需要可用的 Cage 账号", "A Cage account is required"),
        t(
          "在 Cage 内登录 Claude Code，选择跟随环境出口的受管账号，再刷新。暂不支持独立线路。",
          "Sign in to Claude Code inside Cage with a managed account using the environment's network. Dedicated routes are not supported.",
        ),
      ];
    case "local-claude":
      return [
        t("先停用本机 Claude", "Disable local Claude first"),
        t(
          "在 T3「设置 → 智能体提供方」停用 Windows 本机 Claude 和其他 Claude 实例，清除项目中的 Claude 覆盖。",
          "In T3 Settings → Agent providers, disable local Claude and any other Claude instances. Remove Claude project overrides.",
        ),
      ];
    case "fallback":
      return [
        t("请关闭自动回退", "Turn off automatic fallback"),
        t(
          "在 T3 设置中清除备用模型，避免切换到其他线路。",
          "Clear the fallback model in T3 settings to avoid switching routes.",
        ),
      ];
    case "disabled":
      return [
        t("Claude · Cage 已停用", "Claude · Cage is disabled"),
        t(
          "核对下方两条路径后，在智能体提供方中仅启用 Claude · Cage。",
          "Check both paths below before enabling only Claude · Cage in Agent providers.",
        ),
      ];
    case "damaged":
    case "build":
      return [
        t("启动器不可用", "Launcher unavailable"),
        t(
          "检查 .NET Framework 4.x 和 T3Host 安装文件，再重试。原有文件不会被覆盖。",
          "Check .NET Framework 4.x and the T3Host installation, then retry. Existing files are preserved.",
        ),
      ];
    case "settings":
      return [
        t("请核对提供方配置", "Check provider settings"),
        t(
          "使用本机默认 T3 配置。核对两条路径，清空启动参数和环境变量，并关闭用量访问。",
          "Use the default local T3 profile. Verify both paths, clear launch arguments and environment variables, and turn off usage access.",
        ),
      ];
    case "identity":
      if (!s.account)
        return [
          t("Cage 检测到 Claude Code 登录身份变化", "Cage detected a Claude Code sign-in change"),
          t(
            "额度查询已停止。请在 Cage 内重新登录绑定的 Claude Code 账号，再刷新此页。",
            "Quota checks stopped. Sign in to the linked Claude Code account inside Cage, then refresh this page.",
          ),
        ];
      return [
        t("需要在 Cage 内确认登录", "Check sign-in inside Cage"),
        t(
          `账号 ${s.account} 未登录或身份与绑定不符。请在 Cage 客机内确认 Claude Code 登录，再重新检查。不要在 Windows 登录。`,
          `Account ${s.account} is signed out or does not match. Check Claude Code sign-in inside Cage and try again. Do not sign in on Windows.`,
        ),
      ];
    case "timeout":
    case "guest":
    case "command":
    case "protocol":
    case "disconnected":
    case "unsupported":
      return [
        t("客机检查未完成", "Guest check incomplete"),
        t(
          "在 Cage 内检查 Node.js 和 Claude Code 是否可用，再重新检查。",
          "Check Node.js and Claude Code inside Cage, then retry.",
        ),
      ];
  }
  if (s.stage === "launcher")
    return [
      t("创建专用启动器", "Create the launcher"),
      t(
        "选择 Cage 中的账号。启动器只会在通过出口检查后运行客机中的 Claude Code。",
        "Select a Cage account. The launcher runs Claude Code in the guest only after the network check passes.",
      ),
    ];
  if (s.stage === "provider")
    return [
      t("在 T3 添加 Claude · Cage", "Add Claude · Cage to T3"),
      t(
        "启动器已生成。按下方说明添加提供方，保存后回到这里刷新。",
        "The launcher is ready. Add the provider using the values below, then return and refresh.",
      ),
    ];
  if (d?.login)
    return [
      t("登录和额度检查通过", "Sign-in and limits verified"),
      t(
        "「无项目」和共享项目都可在客机中执行命令、读写文件。两种模式都能按权限访问已共享的文件夹。",
        "Both No project and shared projects support commands and file tools in the VM. Existing shares are accessible in either mode, subject to permissions.",
      ),
    ];
  return [
    t("配置和出口检查通过", "Setup and network verified"),
    t(
      "点击检查，确认客机登录和订阅限额。不会发送聊天消息。",
      "Check sign-in and subscription limits in the guest. No chat message will be sent.",
    ),
  ];
}

/** Name and one-line purpose of each line of defence the Cage safety gate reports. */
export function safetyCheckCopy(id: SafetyCheckId): [string, string] {
  switch (id) {
    case "egress_policy":
      return [
        t("出口策略", "Egress policy"),
        t("客机只能经 Cage 出口联网", "The guest reaches the network only through Cage"),
      ];
    case "proxy_transport":
      return [
        t("代理通道", "Proxy transport"),
        t("流量经受管代理转发", "Traffic is relayed by the managed proxy"),
      ];
    case "dns_transport":
      return [
        t("DNS 通道", "DNS transport"),
        t("域名解析经代理完成，不走本地网络", "Names resolve through the proxy, not the local network"),
      ];
    case "guest_settings":
      return [
        t("客机配置", "Guest settings"),
        t("客机 Claude Code 配置符合安全基线", "Claude Code in the guest matches the baseline"),
      ];
    case "browser_settings":
      return [
        t("浏览器配置", "Browser settings"),
        t("客机浏览器使用同一受控出口", "The guest browser uses the same managed exit"),
      ];
    case "filesystem_boundary":
      return [
        t("文件系统边界", "Filesystem boundary"),
        t(
          "「无项目」不新增 Windows 共享，已有共享仍可访问",
          "Choosing No project leaves existing Windows shares accessible without adding new ones.",
        ),
      ];
    case "management_boundary":
      return [
        t("管理面隔离", "Management boundary"),
        t("客机无法访问 Cage 管理接口", "The guest cannot reach Cage management"),
      ];
    case "fail_closed":
      return [
        t("故障即断网", "Fail closed"),
        t("检查失败时停止联网，不回退直连", "Networking stops on failure, with no direct fallback"),
      ];
    case "udp_policy":
      return [
        t("UDP 策略", "UDP policy"),
        t("阻断 UDP，避免绕过代理", "UDP is blocked so nothing bypasses the proxy"),
      ];
    case "ipv6_policy":
      return [
        t("IPv6 策略", "IPv6 policy"),
        t("阻断 IPv6，避免地址泄露", "IPv6 is blocked to prevent leaks"),
      ];
    case "exit_consistency":
      return [
        t("出口一致性", "Exit consistency"),
        t("各通道的出口地址保持一致", "Every channel leaves from the same exit"),
      ];
  }
}

export function auditOutcomeLabel(outcome: AuditOutcome): string {
  return {
    started: t("放行", "Allowed"),
    completed: t("完成", "Completed"),
    blocked: t("拦截", "Blocked"),
    terminated: t("中断", "Interrupted"),
  }[outcome];
}

export function auditModeLabel(mode: AuditMode): string {
  return {
    version: t("版本查询", "Version"),
    status: t("状态查询", "Status"),
    probe: t("登录与额度检查", "Sign-in check"),
    chat: t("对话", "Chat"),
    text: t("单次文本", "Text"),
    unknown: t("未识别请求", "Unknown request"),
  }[mode];
}

/** A short reason for a blocked or interrupted request, for the audit log. */
export function issueLabel(issue: Issue): string {
  return {
    unsupported: t("不受支持", "Unsupported"),
    "not-installed": t("Cage 未安装", "Cage not installed"),
    unavailable: t("Cage 不可用", "Cage unavailable"),
    locked: t("Cage 已锁定", "Cage locked"),
    offline: t("客机未联网", "Guest offline"),
    unsafe: t("安全检查未通过", "Safety check failed"),
    route: t("线路未锁定", "Route not locked"),
    "local-claude": t("本机 Claude 未停用", "Local Claude still on"),
    "no-account": t("无可用账号", "No eligible account"),
    dedicated: t("不支持独立线路", "Dedicated route unsupported"),
    "no-project": t("未共享项目", "No shared project"),
    changed: t("出口或配置已变化", "Network or setup changed"),
    identity: t("登录身份不符", "Sign-in mismatch"),
    project: t("项目不在白名单", "Project not shared"),
    command: t("命令不被允许", "Command not allowed"),
    settings: t("提供方配置不符", "Provider settings mismatch"),
    guest: t("客机异常", "Guest error"),
    timeout: t("超时", "Timed out"),
    protocol: t("协议异常", "Protocol error"),
    disconnected: t("连接中断", "Disconnected"),
  }[issue];
}

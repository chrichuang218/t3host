import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { tr } from "../../core/i18n";
import { type CageError, type Issue, isThreadId, object } from "./contract";
import { lines, write } from "./io";
import { sdkInput } from "./sdk";

function option(args: string[], name: string) {
  const at = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  return at < 0 ? undefined : args[at] === name ? args[at + 1] : args[at].slice(name.length + 1);
}

/** Only streaming chats read SDK messages. Probes and one-shot text keep their exit code. */
export function isChatLaunch(args: string[], threadId: string | undefined) {
  return (
    isThreadId(threadId) &&
    !args.includes("-p") &&
    !args.includes("--print") &&
    option(args, "--input-format") === "stream-json" &&
    option(args, "--output-format") === "stream-json"
  );
}

function advice(issue: Issue) {
  switch (issue) {
    case "locked":
      return tr("Cage 已锁定。请在 Cage 中解锁账号", "Cage is locked. Unlock the account in Cage");
    case "project":
    case "no-project":
      return tr(
        "当前文件夹不能在 Cage 中使用。请在 Cage 中检查该项目是否已共享并连接",
        "Cage cannot use this folder. Check in Cage that the project is shared and connected",
      );
    case "not-installed":
    case "unavailable":
    case "offline":
    case "unsafe":
    case "route":
    case "changed":
      return tr(
        "Cage 未就绪或出口检查未通过。请打开 Cage，确认客机已启动、网络未暂停且检查通过",
        "Cage is not ready or its network check failed. Open Cage and check that the VM is running and networking is on and verified",
      );
    case "no-account":
    case "dedicated":
    case "identity":
      return tr(
        "绑定的 Claude 账号不可用。请在 Cage 内确认 Claude Code 登录",
        "The linked Claude account is unavailable. Check the Claude Code sign-in inside Cage",
      );
    case "local-claude":
    case "settings":
      return tr(
        "提供方配置不符。请在 T3Host → Claude · Cage 页核对",
        "The provider settings do not match. Review them in T3Host → Claude · Cage",
      );
    default:
      return tr(
        "客机未能启动 Claude。请在 T3Host → Claude · Cage 页重新检查",
        "The guest could not start Claude. Run the check in T3Host → Claude · Cage",
      );
  }
}

export function blockedText(error: Pick<CageError, "issue" | "detail">) {
  const general = `${advice(error.issue)}${tr("，再重新发送消息。", ", then send the message again.")}`;
  // T3 files a result mentioning either word as stopped by the user and hides the reason.
  const detail = error.detail && !/interrupt|cancel/i.test(error.detail) ? error.detail : general;
  return `Claude · Cage [${error.issue}] ${detail}`;
}

/**
 * T3 keeps a provider's stderr out of the thread and shows only its exit code. Answer
 * the prompt with a standard SDK error result, so the reason reaches the thread.
 */
export async function answerBlocked(
  input: Readable,
  output: Writable,
  args: string[],
  cwd: string,
  text: string,
) {
  for await (const line of lines(input)) {
    const m = object(JSON.parse(line));
    if (m.type === "control_request") {
      const response =
        object(m.request).subtype === "initialize"
          ? { commands: [], agents: [], models: [], account: {}, output_style: "default" }
          : {};
      const reply =
        object(m.request).subtype === "mcp_set_servers"
          ? sdkInput(line, { mode: "chat", args: [], cwd: null }, cwd).response
          : JSON.stringify({
              type: "control_response",
              response: { subtype: "success", request_id: m.request_id, response },
            });
      await write(output, `${reply}\n`);
    }
    if (m.type !== "user") continue;
    await write(
      output,
      `${JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [text],
        duration_ms: 0,
        duration_api_ms: 0,
        num_turns: 0,
        stop_reason: null,
        total_cost_usd: 0,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
        modelUsage: {},
        permission_denials: [],
        session_id: option(args, "--session-id") ?? option(args, "--resume") ?? "",
        uuid: randomUUID(),
        ...(typeof m.uuid === "string" ? { user_message_uuids: [m.uuid] } : {}),
      })}\n`,
    );
    return;
  }
}

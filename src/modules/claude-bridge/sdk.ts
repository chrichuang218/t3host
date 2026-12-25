import { randomUUID } from "node:crypto";
import { CageError, type Invocation, type Json, object } from "./contract";
import type { CageImageCache } from "./image-cache";
import { type QuotaReading, quotaFreshMs, sdkWindows } from "./quota";

// T3 sends its own bearer header in mcp_set_servers. A VM's loopback is
// different. Report unavailable servers to the SDK instead of exporting
// Windows credentials or relaying arbitrary tools back to the host.
export function sdkInput(
  line: string,
  launch: Invocation,
  hostCwd: string,
  images?: CageImageCache,
): { input?: string; response?: string; usageId?: string } {
  const m = object(JSON.parse(line));
  if (m.type === "control_request") {
    const request = object(m.request);
    if (
      launch.mode === "probe" &&
      request.subtype === "get_usage" &&
      request.skip_behaviors === true &&
      typeof m.request_id === "string"
    )
      return { input: line, usageId: m.request_id };
    if (request.subtype === "mcp_set_servers") {
      const errors = Object.fromEntries(
        Object.keys(object(request.servers)).map((id) => [
          id,
          "Windows MCP servers are unavailable in Cage.",
        ]),
      );
      return {
        response: JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: m.request_id,
            response: { added: [], removed: [], errors },
          },
        }),
      };
    }
    if (request.subtype === "initialize") {
      if (request.mcpServers || (request.sdkMcpServers && Object.keys(object(request.sdkMcpServers)).length))
        throw new CageError("protocol");
      if (launch.mode === "chat" && (launch.cwd || launch.scratchThreadId)) {
        // Only shared projects have a Windows workspace to translate.
        const prompt = request.appendSystemPrompt ?? "";
        if (typeof prompt !== "string") throw new CageError("protocol");
        const workspace = launch.cwd
          ? prompt.replaceAll(hostCwd, launch.cwd) + "\nUse the shared project directory " + launch.cwd + "."
          : "No project is selected. Work in this thread's current guest directory unless the user specifies another location.";
        request.appendSystemPrompt =
          workspace +
          "\nClaude Code tools run in a Linux Cage VM. System information refers to the VM. " +
          "Windows MCP servers, desktop tools and host-only paths are unavailable." +
          "\nTo show a guest image outside the shared project, use Read on its absolute path in this turn, then embed it in your " +
          "final reply as ![description](</tmp/path/to/image.png>) using the exact absolute guest path.";
        return { input: JSON.stringify(m) };
      }
    }
    if (request.subtype === "apply_flag_settings" || request.subtype === "set_mcp_servers") {
      return {
        response: JSON.stringify({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: m.request_id,
            error: "Host settings cannot be applied to Cage.",
          },
        }),
      };
    }
  }
  if (
    launch.mode === "probe" &&
    m.type !== "control_request" &&
    m.type !== "control_response" &&
    m.type !== "keep_alive" &&
    m.type !== "control_cancel_request"
  )
    throw new CageError("command");
  if (m.type === "control_response") {
    const response = object(m.response);
    const reply = object(response.response);
    const restored = images?.restore(response.request_id, reply);
    const input = object(reply.updatedInput);
    // Scratch has no host mapping. Only preview paths can round-trip via Windows.
    if (
      launch.scratchThreadId &&
      pathKeys.some((key) => typeof input[key] === "string" && /^(?:[a-z]:[\\/]|\\\\)/i.test(input[key]))
    )
      throw new CageError("protocol");
    if ((launch.cwd && remapToolPath(input, hostCwd, launch.cwd, true)) || restored)
      return { input: JSON.stringify(m) };
  }
  return { input: line };
}

// Only enrich an otherwise successful subscription response. Keep model-specific
// windows and never roll back an already higher usage or a newer reset cycle.
function mergeUsage(body: Json, reported?: QuotaReading) {
  const now = Date.now();
  const fresh =
    reported && reported.checkedAt <= now && now - reported.checkedAt < quotaFreshMs ? reported : undefined;
  const rates = object(body.rate_limits);
  const sdk = sdkWindows(rates);
  let changed = false;
  for (const [name, key] of [
    ["session", "five_hour"],
    ["weekly", "seven_day"],
  ] as const) {
    const saved = fresh?.[name];
    const current = sdk[name];
    let reading = current;
    if (saved && (!saved.resetsAt || Date.parse(saved.resetsAt) > now)) {
      // Cage truncates ISO reset timestamps to whole Unix seconds.
      const second = (v: string | null) => (v ? Math.floor(Date.parse(v) / 1000) : 0);
      if (!current || (second(current.resetsAt) === second(saved.resetsAt) && saved.used > current.used))
        reading = saved;
    }
    if (!reading || object(rates[key]).utilization === reading.used) continue;
    rates[key] = { ...object(rates[key]), utilization: reading.used, resets_at: reading.resetsAt };
    changed = true;
  }
  if (changed) body.rate_limits = rates;
  return changed;
}

// Both T3 and the dashboard give get_usage four seconds. Only retry an early,
// empty subscription response, leaving the caller's original deadline intact.
export function usageProbe(id: string, reported?: QuotaReading) {
  const started = performance.now();
  let retryId: string | undefined;
  return (line: string) => {
    const frame = object(JSON.parse(line));
    const reply = object(frame.response);
    if (frame.type !== "control_response" || reply.request_id !== (retryId ?? id)) return;
    const body = object(reply.response);
    const available =
      reply.subtype === "success" && body.error == null && body.rate_limits_available === true;
    const changed = available && mergeUsage(body, reported);
    if (retryId) reply.request_id = id;
    if (
      retryId ||
      changed ||
      !available ||
      Object.keys(object(body.rate_limits)).length ||
      performance.now() - started > 2000
    )
      return { output: retryId || changed ? JSON.stringify(frame) : line };
    retryId = randomUUID();
    return {
      retry: JSON.stringify({
        type: "control_request",
        request_id: retryId,
        request: { subtype: "get_usage", skip_behaviors: true },
      }),
    };
  };
}

const pathKeys = ["file_path", "notebook_path", "path", "cwd"];

function remapToolPath(input: Json, from: string, to: string, toGuest: boolean) {
  let changed = false;
  for (const key of pathKeys) {
    const v = input[key];
    if (typeof v !== "string") continue;
    const separator = toGuest ? "\\" : "/";
    if (v !== from && !v.startsWith(from + separator)) continue;
    const rest = v.slice(from.length).split(separator);
    if (rest.some((part) => part === ".." || part === ".")) continue;
    input[key] = to + rest.join(toGuest ? "/" : "\\");
    changed = true;
  }
  return changed;
}

// T3 reconciles streamed deltas with the completed assistant snapshot. Rewrite
// the snapshot and result together, leaving partial tokens and tool output intact.
export async function sdkOutput(
  line: string,
  guestCwd: string | null,
  hostCwd: string,
  images?: CageImageCache,
): Promise<string> {
  const m = object(JSON.parse(line));
  let changed = false;
  if (m.type === "control_request" && object(m.request).subtype === "can_use_tool") {
    const request = object(m.request);
    const input = object(request.input);
    if (guestCwd) changed = remapToolPath(input, guestCwd, hostCwd, false);
    if (typeof m.request_id === "string") {
      const source = images?.reserve(request.tool_use_id, request.tool_name, input, m.request_id);
      if (source) {
        // Show the actual guest target in T3's approval prompt, not just its preview path.
        const title = request.title ?? request.description;
        request.title = "Read " + source + (typeof title === "string" && title ? " — " + title : "");
        changed = true;
      }
    }
  }
  if (m.type === "assistant") {
    const content = object(m.message).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (images && block?.type === "text" && typeof block.text === "string" && !m.parent_tool_use_id) {
          const text = images.render(block.text);
          if (text !== block.text) {
            block.text = text;
            changed = true;
          }
        }
        if (block?.type !== "tool_use") continue;
        const input = object(block.input);
        const mapped = guestCwd && remapToolPath(input, guestCwd, hostCwd, false);
        if (images?.reserve(block.id, block.name, input) || mapped) changed = true;
      }
    }
  }
  if (m.type === "user") await images?.capture(m);
  if (images && m.type === "result" && !m.parent_tool_use_id) {
    if (m.subtype === "success" && !m.is_error && typeof m.result === "string") {
      const text = images.render(m.result);
      changed = text !== m.result;
      m.result = text;
    }
    images.endTurn();
  }
  if (guestCwd && m.type === "system" && m.subtype === "init" && m.cwd === guestCwd) {
    m.cwd = hostCwd;
    changed = true;
  }
  return changed ? JSON.stringify(m) : line;
}

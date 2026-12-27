const path = require("node:path"),
  fs = require("node:fs"),
  crypto = require("node:crypto"),
  args = process.argv.slice(2);
const driver = path.basename(__dirname);
const codex = driver === "codex";
const model = codex ? "gpt-5.4" : "gemini-3-pro-preview";
const log = (data) => fs.appendFileSync(path.join(__dirname, "trace.ndjson"), JSON.stringify(data) + "\n");
log({
  args: args.map((x) =>
    x.startsWith("-")
      ? x.split("=")[0]
      : ["acp", "app-server", "version", "auth", "status", "login", "models", "list"].includes(x)
        ? x
        : "#",
  ),
});
if (args.includes("--version") || args.includes("version")) {
  console.log(codex ? "codex-cli 0.185.0" : "1.6.42");
  process.exit(0);
}
const emit = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
const uuid = () => crypto.randomUUID();
const threadId = uuid();
const reply = codex ? "codex-offline-ack" : "gemini-offline-ack";
const thread = (id) => ({
  id,
  sessionId: id,
  projectId: null,
  preview: "fixture",
  ephemeral: false,
  modelProvider: "openai",
  createdAt: 1,
  updatedAt: 1,
  status: { type: "idle" },
  path: null,
  cwd: process.cwd(),
  cliVersion: "0.185.0",
  source: "cli",
  gitInfo: null,
  name: null,
  turns: [],
});
const sessionId = uuid();
const configOptions = [
  {
    id: "model",
    type: "select",
    name: "Model",
    category: "model",
    currentValue: model,
    options: [{ name: "Gemini 3 Pro Preview", value: model }],
  },
];
const okAccount = { type: "chatgpt", email: "demo@example.invalid", planType: "plus" };
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    const { method, id, params: p } = m;
    log({
      method,
      keys: Object.keys(p || {}),
      sentinel: line.includes("offline-sentinel"),
      hasClaude: line.includes("offline-ack"),
      hasGemini: line.includes("gemini-offline-ack"),
    });
    if (id == null || !method) return;
    const answer = (result) => emit({ id, result });
    const notify = (method, params) => emit({ method, params });
    switch (method) {
      case "initialize":
        return answer(
          codex
            ? {
                codexHome: __dirname,
                platformFamily: process.platform === "win32" ? "windows" : "unix",
                platformOs: { win32: "windows", darwin: "macos" }[process.platform] ?? "linux",
                userAgent: "codex/0.185.0",
              }
            : {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  promptCapabilities: { image: true, embeddedContext: true },
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { list: {}, resume: {} },
                },
                authMethods: [{ id: "oauth-personal", name: "Personal" }],
                agentInfo: { name: "antigravity", version: "1.6.42" },
              },
        );
      case "authenticate":
        return answer({});
      case "session/new":
      case "session/load":
      case "session/resume":
        return answer({
          sessionId: p.sessionId || sessionId,
          configOptions,
          models: {
            currentModelId: model,
            availableModels: [{ modelId: model, name: "Gemini 3 Pro Preview" }],
          },
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        });
      case "session/set_config_option":
        return answer({ configOptions });
      case "session/list":
        return answer({ sessions: [] });
      case "session/prompt":
        notify("session/update", {
          sessionId: p.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
        });
        return answer({ stopReason: "end_turn" });
      case "account/read":
        return answer({ account: okAccount, requiresOpenaiAuth: true });
      case "account/rateLimits/read":
        return answer({ rateLimits: { primary: null, secondary: null, credits: null, planType: "plus" } });
      case "config/read":
        return answer({
          config: {
            model,
            model_provider: "openai",
            approval_policy: "on-request",
            sandbox_mode: "workspace-write",
            profile: null,
            profiles: {},
            history: null,
            tools: null,
            analytics: null,
            apps: null,
          },
          origins: {},
          layers: [],
        });
      case "model/list":
        return answer({
          data: [
            {
              id: model,
              model,
              displayName: "GPT 5.4",
              description: "Test model",
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
              defaultReasoningEffort: "medium",
              inputModalities: ["text", "image"],
              supportsPersonality: false,
              isDefault: true,
            },
          ],
          nextCursor: null,
        });
      case "skills/list":
        return answer({ data: (p?.cwds || []).map((cwd) => ({ cwd, skills: [], errors: [] })) });
      case "thread/start":
      case "thread/resume":
      case "thread/fork": {
        const ref = thread(p.threadId || threadId);
        answer({
          thread: ref,
          model,
          modelProvider: "openai",
          serviceTier: null,
          cwd: process.cwd(),
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: {
            type: "workspaceWrite",
            writableRoots: [process.cwd()],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
          reasoningEffort: "medium",
        });
        return notify("thread/started", { thread: ref });
      }
      case "thread/read":
        return answer({ thread: thread(p.threadId) });
      case "turn/start": {
        const turn = { id: uuid(), items: [], status: "inProgress", error: null };
        const item = { id: uuid(), type: "agentMessage", text: reply, phase: "final_answer" };
        answer({ turn });
        const ids = { threadId: p.threadId, turnId: turn.id };
        setTimeout(() => {
          notify("turn/started", { threadId: p.threadId, turn });
          notify("item/started", { ...ids, item: { ...item, text: "" } });
          notify("item/agentMessage/delta", { ...ids, itemId: item.id, delta: reply });
          notify("item/completed", { ...ids, item });
          notify("turn/completed", {
            threadId: p.threadId,
            turn: { ...turn, status: "completed", items: [item] },
          });
        }, 120);
        return;
      }
      default:
        return answer({ data: [], nextCursor: null });
    }
  });

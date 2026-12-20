// One attached T3 Code window: private-world injection, trusted-context tracking and RPC.

import { BINDING_NAME, DISPATCH_NAME, WORLD_NAME } from "../shared/protocol";
import { CdpClient, type CdpClientOptions } from "./client";
import type { CdpTarget } from "./targets";

export interface RpcCallMeta {
  session: RendererSession;
  contextId: number;
}

export type SessionRpcHandler = (
  method: string,
  params: Record<string, unknown>,
  meta: RpcCallMeta,
) => Promise<unknown>;

export interface AttachOptions {
  /** Script evaluated in the private world of every new top-level document. */
  source: string;
  onRpc: SessionRpcHandler;
  logger?: (...parts: unknown[]) => void;
  clientOptions?: CdpClientOptions;
}

export class RendererSession {
  readonly client: CdpClient;
  readonly target: CdpTarget;
  private mainFrameId: string | null = null;
  /** executionContextId -> frameId of every context created in our private world. */
  private readonly worldContexts = new Map<number, string | null>();
  private readonly logger: (...parts: unknown[]) => void;

  constructor(client: CdpClient, target: CdpTarget, logger: (...parts: unknown[]) => void) {
    this.client = client;
    this.target = target;
    this.logger = logger;
  }

  get closed(): boolean {
    return this.client.closed;
  }

  /** True only for our private world in the current top-level frame. */
  isTrustedContext(contextId: unknown): contextId is number {
    return (
      typeof contextId === "number" &&
      this.mainFrameId !== null &&
      this.worldContexts.has(contextId) &&
      this.worldContexts.get(contextId) === this.mainFrameId
    );
  }

  /** The private-world context of the current top-level document, if any. */
  currentContextId(): number | null {
    for (const [id, frameId] of this.worldContexts) {
      if (frameId === this.mainFrameId) return id;
    }
    return null;
  }

  async evaluate(contextId: number, expression: string): Promise<unknown> {
    const res = await this.client.send("Runtime.evaluate", {
      expression,
      contextId,
      awaitPromise: false,
      returnByValue: true,
      silent: true,
    });
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "evaluate failed";
      throw new Error(String(desc));
    }
    return res?.result?.value;
  }

  close(): void {
    this.client.close();
  }

  /** @internal */
  async install({ source, onRpc }: AttachOptions): Promise<void> {
    const { client } = this;
    client.on("Page.frameNavigated", (params) => {
      if (params?.frame && !params.frame.parentId) this.mainFrameId = params.frame.id;
    });
    client.on("Runtime.executionContextCreated", (params) => {
      const ctx = params?.context;
      if (ctx && ctx.name === WORLD_NAME) this.worldContexts.set(ctx.id, ctx.auxData?.frameId ?? null);
    });
    client.on("Runtime.executionContextDestroyed", (params) => {
      this.worldContexts.delete(params?.executionContextId);
    });
    client.on("Runtime.executionContextsCleared", () => this.worldContexts.clear());

    client.on("Runtime.bindingCalled", (params) => {
      if (!params || params.name !== BINDING_NAME) return;
      void this.handleBindingCall(params.executionContextId, params.payload, onRpc);
    });

    await client.send("Page.enable");
    const tree = await client.send("Page.getFrameTree");
    this.mainFrameId = tree?.frameTree?.frame?.id ?? null;
    if (!this.mainFrameId) throw new Error("Could not resolve the main frame of the T3 Code window");
    await client.send("Runtime.enable");
    // Binding + new-document script are both scoped to the private world name.
    await client.send("Runtime.addBinding", { name: BINDING_NAME, executionContextName: WORLD_NAME });
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD_NAME });
    await this.injectIntoCurrentDocument(source);

    // Safety net: if a navigation left the top frame without our world, inject again.
    client.on("Page.loadEventFired", async () => {
      if (client.closed || this.currentContextId() !== null) return;
      try {
        await this.injectIntoCurrentDocument(source);
      } catch {}
    });
  }

  private async injectIntoCurrentDocument(source: string): Promise<void> {
    const world = await this.client.send("Page.createIsolatedWorld", {
      frameId: this.mainFrameId,
      worldName: WORLD_NAME,
      grantUniveralAccess: false,
    });
    const contextId = world?.executionContextId;
    if (typeof contextId !== "number") throw new Error("Page.createIsolatedWorld returned no context");
    this.worldContexts.set(contextId, this.mainFrameId);
    try {
      await this.evaluate(contextId, source);
    } catch (err) {
      this.logger("Inject script exception:", (err as Error).message);
    }
  }

  private async handleBindingCall(contextId: unknown, payload: unknown, onRpc: SessionRpcHandler) {
    if (!this.isTrustedContext(contextId)) {
      this.logger(`Rejected bridge call from untrusted execution context ${String(contextId)}`);
      return;
    }
    let req: { reqId?: unknown; method?: unknown; params?: unknown };
    try {
      req = JSON.parse(String(payload));
    } catch {
      return;
    }
    if (typeof req?.reqId !== "string" || typeof req.method !== "string") return;

    let ok = true;
    let data: unknown = null;
    let errorMessage: string | null = null;
    try {
      const params =
        req.params && typeof req.params === "object" ? (req.params as Record<string, unknown>) : {};
      data = await onRpc(req.method, params, { session: this, contextId });
    } catch (err) {
      ok = false;
      errorMessage = (err as Error)?.message || String(err);
    }

    if (this.client.closed) return;
    const args = [req.reqId, ok, data ?? null, errorMessage].map((v) => JSON.stringify(v)).join(", ");
    try {
      await this.client.send("Runtime.evaluate", {
        expression: `window.${DISPATCH_NAME} && window.${DISPATCH_NAME}(${args});`,
        contextId,
        awaitPromise: false,
        silent: true,
      });
    } catch (err) {
      this.logger("Failed to dispatch RPC result:", (err as Error).message);
    }
  }
}

export async function attachToPageTarget(
  target: CdpTarget,
  options: AttachOptions,
): Promise<RendererSession> {
  const logger = options.logger || (() => {});
  const client = new CdpClient(target.webSocketDebuggerUrl, options.clientOptions);
  await client.connect();
  const session = new RendererSession(client, target, logger);
  try {
    await session.install(options);
  } catch (err) {
    client.close();
    throw err;
  }
  logger(`Attached to T3 Code window: ${target.title || target.url}`);
  return session;
}

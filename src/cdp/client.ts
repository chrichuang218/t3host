// Zero-dependency Chrome DevTools Protocol client over Node's built-in WebSocket.

import { assertLoopbackUrl } from "./loopback";

export interface CdpSocket {
  addEventListener(type: string, listener: (ev: any) => void): void;
  send(data: string): void;
  close(): void;
}

export type CdpSocketCtor = new (url: string) => CdpSocket;

export interface CdpClientOptions {
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
  WebSocketImpl?: CdpSocketCtor;
}

interface Pending {
  resolve(value: any): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient {
  readonly wsUrl: string;
  closed = false;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly WebSocketImpl: CdpSocketCtor | undefined;
  private ws: CdpSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<(params: any) => void>>();

  constructor(
    wsUrl: string,
    {
      commandTimeoutMs = 15_000,
      connectTimeoutMs = 8_000,
      WebSocketImpl = globalThis.WebSocket as unknown as CdpSocketCtor,
    }: CdpClientOptions = {},
  ) {
    assertLoopbackUrl(wsUrl, ["ws:", "wss:"]);
    this.wsUrl = wsUrl;
    this.commandTimeoutMs = commandTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.WebSocketImpl = WebSocketImpl;
  }

  async connect(): Promise<void> {
    const Impl = this.WebSocketImpl;
    if (!Impl) throw new Error("Global WebSocket is unavailable; Node.js >= 22.13 is required.");
    await new Promise<void>((resolve, reject) => {
      const ws = new Impl(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket: ${this.wsUrl}`));
      }, this.connectTimeoutMs);

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(ev?.message || `CDP WebSocket error on ${this.wsUrl}`));
      });
      ws.addEventListener("message", (ev) => this.handleMessage(ev.data));
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`CDP connection closed before command #${id} completed`));
        }
        this.pending.clear();
        this.emit("close", {});
      });
    });
  }

  private handleMessage(raw: unknown): void {
    let msg: any;
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8");
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error)
        entry.reject(new Error(`CDP error ${msg.error.code ?? ""}: ${msg.error.message || "unknown"}`));
      else entry.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string") this.emit(msg.method, msg.params);
  }

  on(eventName: string, fn: (params: any) => void): () => void {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit(eventName: string, params: unknown): void {
    const set = this.listeners.get(eventName);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(params);
      } catch {}
    }
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const ws = this.ws;
    if (this.closed || !ws) return Promise.reject(new Error(`CDP client is closed (cannot send ${method})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {}
  }
}

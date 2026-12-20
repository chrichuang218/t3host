// Zero-dependency loopback CDP mock (HTTP /json/* + RFC 6455 WebSocket) for unit tests.

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";

export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function decodeWsClientFrames(buf: Buffer): { messages: string[]; remaining: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskBytes = masked ? 4 : 0;
    if (pos + maskBytes + len > buf.length) break;
    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskBytes;
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i++) data[i] = mask ? buf[pos + i] ^ mask[i % 4] : buf[pos + i];
    offset = pos + len;
    if (opcode === 0x01) messages.push(data.toString("utf8"));
  }
  return { messages, remaining: buf.subarray(offset) };
}

export interface MockTarget {
  id: string;
  type?: string;
  title?: string;
  url: string;
}

export interface MockCommand {
  method: string;
  params: any;
  socket: Socket;
}

export interface MockCdpServer {
  port: number;
  commands: MockCommand[];
  sockets: Socket[];
  targets: MockTarget[];
  /** Push a CDP event to every connected page socket. */
  emit(method: string, params: unknown): void;
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * `respond` returns the result for a command (default `{}`) and may push events through `push`.
 * The default responder implements frame tree + isolated world creation (context id 7).
 */
export async function startMockCdp({
  targets = [{ id: "page-1", title: "T3 Code", url: "t3code://app/#/env/thread" }],
  respond,
}: {
  targets?: MockTarget[];
  respond?: (cmd: MockCommand, push: (method: string, params: unknown) => void) => unknown;
} = {}): Promise<MockCdpServer> {
  const commands: MockCommand[] = [];
  const sockets: Socket[] = [];

  const defaultRespond = (cmd: MockCommand, push: (method: string, params: unknown) => void) => {
    if (cmd.method === "Page.getFrameTree") return { frameTree: { frame: { id: "F-main" } } };
    if (cmd.method === "Page.createIsolatedWorld") {
      push("Runtime.executionContextCreated", {
        context: { id: 7, name: "t3host", auxData: { frameId: "F-main", isDefault: false } },
      });
      return { executionContextId: 7 };
    }
    return {};
  };

  const server = http.createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          state.targets.map((t) => ({
            id: t.id,
            type: t.type ?? "page",
            title: t.title ?? "",
            url: t.url,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
          })),
        ),
      );
      return;
    }
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "Chrome/142.0.0.0", "User-Agent": "Mozilla/5.0 Electron/39.0.0" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket: Socket) => {
    sockets.push(socket);
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const push = (method: string, params: unknown) => {
      if (!socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify({ method, params })));
    };
    let pending: Buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const { messages, remaining } = decodeWsClientFrames(pending);
      pending = remaining;
      for (const raw of messages) {
        const msg = JSON.parse(raw);
        const cmd: MockCommand = { method: msg.method, params: msg.params, socket };
        commands.push(cmd);
        const result = (respond ? respond(cmd, push) : undefined) ?? defaultRespond(cmd, push);
        if (!socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result })));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const state: MockCdpServer = {
    port: (server.address() as AddressInfo).port,
    commands,
    sockets,
    targets,
    emit(method, params) {
      for (const s of sockets) {
        if (!s.destroyed) s.write(encodeWsTextFrame(JSON.stringify({ method, params })));
      }
    },
    async waitFor(predicate, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("waitFor timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return state;
}

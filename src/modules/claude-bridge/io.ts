import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { CageError } from "./contract";

export async function* lines(stream: Readable, limit = 32 * 1024 * 1024) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.write(chunk);
    let offset = 0;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n", offset)) {
      if (end - offset > limit) throw new CageError("protocol");
      const line = pending.slice(offset, end).trimEnd();
      offset = end + 1;
      if (line) yield line;
    }
    pending = pending.slice(offset);
    if (pending.length > limit) throw new CageError("protocol");
  }
  pending += decoder.end();
  if (pending.trim()) yield pending;
}

export async function write(stream: Writable, data: Buffer | string) {
  if (stream.destroyed || stream.writableEnded) throw new CageError("guest");
  if (!stream.write(data)) await once(stream, "drain");
}

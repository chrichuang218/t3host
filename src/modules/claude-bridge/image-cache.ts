import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { array, type Json, object } from "./contract";
import { below } from "./host-path";
import { previewMarkdown } from "./image-markdown";
import { isSafeDir } from "./safe-file";

const maxImageBytes = 10 * 1024 * 1024;
const maxCacheBytes = 2 * 1024 ** 3;
const imageExtension = /\.(png|jpe?g|gif|webp)$/i;
const cacheName = /^[a-f0-9]{16}-[a-f0-9]{24}-[\w.-]{1,80}$/;

interface Preview {
  source: string;
  file: string;
  requestId?: string;
}

function decodeImage(data: unknown, type: unknown) {
  if (typeof data !== "string" || !data || data.length > 4 * Math.ceil(maxImageBytes / 3)) return;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxImageBytes || bytes.toString("base64") !== data) return;
  // Claude may resize and re-encode a screenshot. Trust only a recognized raster payload.
  const header = bytes.toString("latin1", 0, 12);
  if (
    (type === "image/png" && header.startsWith("\x89PNG\r\n\x1a\n")) ||
    (type === "image/jpeg" && header.startsWith("\xff\xd8\xff")) ||
    (type === "image/gif" && /^GIF8[79]a/.test(header)) ||
    (type === "image/webp" && header.startsWith("RIFF") && header.slice(8) === "WEBP")
  )
    return bytes;
}

function readImage(result: Json, structured: Json) {
  if (structured.type === "image") {
    const file = object(structured.file);
    const bytes = decodeImage(file.base64, file.type);
    if (bytes) return bytes;
  }
  for (const block of array(result.content)) {
    const { type, source } = object(block);
    if (type !== "image") continue;
    const image = object(source);
    if (image.type !== "base64") continue;
    const bytes = decodeImage(image.data, image.media_type);
    if (bytes) return bytes;
  }
}

async function save(file: string, bytes: Buffer) {
  const dir = path.dirname(file);
  if (!isSafeDir(path.dirname(dir))) throw new Error("Invalid preview directory");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!isSafeDir(dir)) throw new Error("Invalid preview directory");
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(bytes).finally(() => handle.close());
  } catch (error) {
    await fs.unlink(file);
    throw error;
  }
}

// One flat namespace across launcher upgrades and threads. Concurrent launchers
// can prune the same old files, so count an already removed file as reclaimed.
export async function trimImageCache(dir: string, limit = maxCacheBytes) {
  if (!isSafeDir(path.dirname(dir)) || !isSafeDir(dir)) return;
  const names = (await fs.readdir(dir)).filter((name) => cacheName.test(name) && imageExtension.test(name));
  const entries: { file: string; size: number; time: number }[] = [];
  let total = 0;
  for (let i = 0; i < names.length; i += 64) {
    await Promise.all(
      names.slice(i, i + 64).map(async (name) => {
        const file = path.join(dir, name);
        const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!stat?.isFile() || stat.nlink !== 1) return;
        total += stat.size;
        entries.push({ file, size: stat.size, time: stat.mtimeMs });
      }),
    );
  }
  if (total <= limit) return;
  entries.sort((a, b) => a.time - b.time || a.file.localeCompare(b.file));
  for (const entry of entries) {
    if (total <= limit) break;
    try {
      await fs.unlink(entry.file);
    } catch (error) {
      // A Windows viewer may still hold an old image open. Try the next one.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EPERM") continue;
      if (code !== "ENOENT") throw error;
    }
    total -= entry.size;
  }
  if (total > limit) throw new Error("Preview cache still over budget");
}

export class CageImageCache {
  private readonly pending = new Map<string, Preview>();
  private readonly previews = new Map<string, string>();
  private readonly thread: string;
  private written = 0;
  private trimming = Promise.resolve();

  constructor(
    private readonly dir: string,
    threadId: string,
    /** The shared project on the host, whose images T3 can open itself. */
    private readonly project?: string,
  ) {
    this.thread = createHash("sha256").update(threadId).digest("hex").slice(0, 16);
  }

  // T3 keeps the first input it sees, including when approval precedes tool_use.
  // Reserve a unique path now. No file is created until the matching Read succeeds.
  reserve(id: unknown, name: unknown, input: Json, requestId?: string) {
    if (name !== "Read" || typeof id !== "string" || !id) return;
    const key = typeof input.file_path === "string" ? "file_path" : "path";
    const source = input[key];
    // Shared workspace paths have already been translated to host paths, which look
    // like guest paths on macOS. Remaining absolute guest paths are labels only,
    // never host read targets.
    if (
      typeof source !== "string" ||
      (this.project !== undefined && below(this.project, source) !== null) ||
      !path.posix.isAbsolute(source) ||
      !imageExtension.test(source) ||
      /[\\\p{Cc}]/u.test(source) ||
      path.posix.normalize(source) !== source
    )
      return;
    let preview = this.pending.get(id);
    if (!preview) {
      this.previews.delete(source);
      const label = path.posix
        .basename(source)
        .slice(-80)
        .replace(/[^\w.-]/g, "_");
      const file = path.join(this.dir, this.thread + "-" + randomBytes(12).toString("hex") + "-" + label);
      preview = { source, file };
      this.pending.set(id, preview);
    }
    if (preview.source !== source) return;
    if (requestId) preview.requestId = requestId;
    input[key] = preview.file;
    return source;
  }

  /** Whether a path only exists as a preview on the host. */
  holds(file: string) {
    return below(this.dir, file) !== null;
  }

  restore(requestId: unknown, reply: Json) {
    if (typeof requestId !== "string") return false;
    for (const [id, preview] of this.pending) {
      if (preview.requestId !== requestId) continue;
      const input = object(reply.updatedInput);
      if (reply.behavior !== "allow") {
        this.pending.delete(id);
        return false;
      }
      delete preview.requestId;
      const key = typeof input.file_path === "string" ? "file_path" : "path";
      if (input[key] !== preview.file) {
        if (input[key] !== undefined && input[key] !== preview.source) this.pending.delete(id);
        return false;
      }
      input[key] = preview.source;
      return true;
    }
    return false;
  }

  async capture(frame: Json) {
    if (!this.pending.size) return;
    const results = array(object(frame.message).content)
      .map(object)
      .filter((b) => b.type === "tool_result");
    // The top-level structured result has no tool id. Never guess in a batch.
    const structured = results.length === 1 ? object(frame.tool_use_result) : {};
    for (const result of results) {
      const id = result.tool_use_id;
      if (typeof id !== "string") continue;
      const preview = this.pending.get(id);
      if (!preview) continue;
      this.pending.delete(id);
      if (
        preview.requestId ||
        result.is_error ||
        array(frame.tool_result_meta).some((m) => object(m).id === id && object(m).non_execution_kind)
      )
        continue;
      const bytes = readImage(result, structured);
      if (!bytes) continue;
      try {
        await save(preview.file, bytes);
        this.previews.set(preview.source, preview.file);
        this.written += bytes.length;
      } catch {
        // A preview failure must not turn a successful tool call into a failed chat.
        process.stderr.write("T3Host Claude Cage: could not save an image preview.\n");
      }
    }
    if (this.written >= 32 * 1024 * 1024) void this.trim();
  }

  render(text: string) {
    return previewMarkdown(text, this.previews);
  }

  endTurn() {
    this.previews.clear();
    this.pending.clear();
    void this.trim();
  }

  // Batch scans by turn, also bounding growth during long runs. Keep scans off
  // the SDK output path and drain the queue once when the launcher shuts down.
  trim() {
    if (!this.written) return this.trimming;
    this.trimming = this.trimming.then(async () => {
      if (!this.written) return;
      this.written = 0;
      try {
        await trimImageCache(this.dir);
      } catch {
        process.stderr.write("T3Host Claude Cage: could not trim the image cache.\n");
      }
    });
    return this.trimming;
  }
}

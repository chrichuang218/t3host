import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { CageImageCache, trimImageCache } from "../../src/modules/claude-bridge/image-cache";
import { sdkInput, sdkOutput } from "../../src/modules/claude-bridge/sdk";
import { runSession } from "../../src/modules/claude-bridge/session";
import { cageFixture } from "../helpers/claude-bridge";

const host = "E:\\Develop\\Example Project";
const guest = "/e/Develop/Example Project";
const shot = "/tmp/shots/04-memory.png";
const png = fs.readFileSync("assets/t3host.png");
const image = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
};
const read = (id: string, file_path = shot) => ({ type: "tool_use", id, name: "Read", input: { file_path } });
const result = (id: string, content: unknown = [image]) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
});

function cacheDir() {
  const root = process.env.T3HOST_DIR!;
  fs.mkdirSync(root, { recursive: true });
  return path.join(fs.mkdtempSync(path.join(root, "preview-")), "image-cache");
}

function replay(dir = cacheDir(), thread = "thread:demo") {
  const cache = new CageImageCache(dir, thread);
  const send = async (frame: object) =>
    JSON.parse(await sdkOutput(JSON.stringify(frame), guest, host, cache));
  const use = async (...content: object[]) =>
    (await send({ type: "assistant", message: { content } })).message.content;
  const complete = (content: object[], extra = {}) => send({ type: "user", message: { content }, ...extra });
  const permission = () =>
    send({
      type: "control_request",
      request_id: "permit",
      request: { subtype: "can_use_tool", tool_name: "Read", tool_use_id: "a", input: { file_path: shot } },
    });
  const respond = (response: object) =>
    JSON.parse(
      sdkInput(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: "permit", response },
        }),
        { cwd: guest, mode: "chat", threadId: thread, args: [] },
        host,
        cache,
      ).input!,
    ).response.response;
  return { dir, send, use, complete, permission, respond };
}

it.each([false, true])("caches split Read results before display (scratch=%s)", async (scratch) => {
  const dir = cacheDir();
  const fixture = cageFixture();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: 0,
    signalCode: null,
  });
  const output = new PassThrough();
  const use = {
    type: "assistant",
    message: {
      content: [
        read("first", scratch ? "/home/guest/.local/share/t3host-cage/scratch/abc/04-memory.png" : shot),
        read("project", guest + "/logo.png"),
      ],
    },
  };
  const done = { type: "user", message: { content: [result("first")] } };
  const frames: any[] = [];
  let preview: Buffer | undefined;
  output.on("data", (bytes) => {
    const frame = JSON.parse(bytes.toString());
    frames.push(frame);
    if (frame.type === "user") {
      const file = frames[0].message.content[0].input.file_path;
      if (file.startsWith(dir + path.sep) && fs.existsSync(file)) preview = fs.readFileSync(file);
    }
  });
  await runSession({
    cwd: host + "\\src",
    imageCacheDir: dir,
    input: new PassThrough().end(),
    output,
    signal: new AbortController().signal,
    inspect: async () => fixture.inspect(),
    invocation: () => ({
      mode: "chat",
      cwd: scratch ? null : guest + "/src",
      scratchThreadId: scratch ? "thread:demo" : undefined,
      threadId: "thread:demo",
      args: [],
    }),
    launch: () => {
      queueMicrotask(() => {
        child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n" + JSON.stringify(use) + "\n");
        const line = JSON.stringify(done);
        child.stdout.write(line.slice(0, 5000));
        child.stdout.end(line.slice(5000) + "\n");
        child.emit("close", 0);
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  const [temp, project] = frames[0].message.content;
  if (scratch) expect(path.dirname(project.input.file_path)).toBe(dir);
  else expect(project.input.file_path).toBe(host + "\\logo.png");
  expect(temp.input.file_path).toMatch(/^.+04-memory\.png$/);
  expect(path.dirname(temp.input.file_path)).toBe(dir);
  expect(preview?.equals(png)).toBe(true);
  expect(frames[1]).toEqual(done);
});

it.each(["permission", "assistant"])(
  "maps one Read in both directions when %s arrives first",
  async (first) => {
    const { permission, respond, use, complete, dir } = replay();
    const early = first === "permission" ? await permission() : undefined;
    const [tool] = await use(read("a"));
    const { request } = early ?? (await permission());
    expect(request.title).toContain(shot);
    expect(request.input.file_path).toBe(tool.input.file_path);
    expect(path.dirname(request.input.file_path)).toBe(dir);
    expect(fs.existsSync(dir)).toBe(false);
    const reply = respond({ behavior: "allow", updatedInput: { ...request.input, limit: 10 } });
    expect(reply.updatedInput).toEqual({ file_path: shot, limit: 10 });
    await complete([result("a", "image")], {
      tool_use_result: { type: "image", file: { type: "image/png", base64: image.source.data } },
    });
    expect(fs.readFileSync(tool.input.file_path).equals(png)).toBe(true);
  },
);

it.each(["/home/guest/film/ref", "/var/tmp", "/dev/shm", "/opt/custom"])(
  "previews an unmapped Read from %s in tool history and replies",
  async (folder) => {
    const { use, complete, dir } = replay();
    const file = folder + "/opus_xhigh.png";
    const [tool] = await use(read("home", file));
    await complete([result("home")]);
    const local = tool.input.file_path;
    expect(path.dirname(local)).toBe(dir);
    expect(fs.readFileSync(local).equals(png)).toBe(true);
    const url = pathToFileURL(local).href;
    const [reply] = await use({ type: "text", text: "![截图](<" + file + ">)" });
    expect(reply.text).toBe("![截图](" + url + ")");
    const [link] = await use({ type: "text", text: "[截图](file://" + file + ")\n" + file });
    expect(link.text).toBe(
      "[截图](" + url + ")\n[opus\\_xhigh.png](" + url + ")\n\n![opus\\_xhigh.png](" + url + ")",
    );
    const external = "https://example.org" + file;
    expect((await use({ type: "text", text: external }))[0].text).toBe(external);
  },
);

it("matches parallel results by tool id and keeps different snapshots of the same path", async () => {
  const { use, complete, dir } = replay();
  const [one, two] = await use(read("one"), read("two"));
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const resized = {
    type: "image",
    source: { type: "base64", media_type: "image/gif", data: gif.toString("base64") },
  };
  await complete([result("two", [resized]), result("one")], {
    tool_use_result: { type: "image", file: { type: "image/png", base64: image.source.data } },
  });
  const otherThread = replay(dir, "thread:other");
  const [third] = await otherThread.use(read("one"));
  await otherThread.complete([result("one")]);
  expect(fs.readdirSync(dir)).toHaveLength(3);
  expect(fs.readFileSync(one.input.file_path).equals(png)).toBe(true);
  expect(fs.readFileSync(two.input.file_path).equals(gif)).toBe(true);
  expect(fs.readFileSync(third.input.file_path).equals(png)).toBe(true);
});

it("turns a final path chip into a working link and one preview in both the snapshot and result", async () => {
  const { use, complete, send } = replay();
  const [tool] = await use(read("a"));
  await complete([result("a")]);
  const text = "- **路径**：`" + shot + "`";
  const url = pathToFileURL(tool.input.file_path).href;
  const expected = "- **路径**：[04-memory.png](" + url + ")\n\n![04-memory.png](" + url + ")";
  const delta = {
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  };
  expect(await send(delta)).toEqual(delta);
  const [reply] = await use({ type: "text", text });
  expect(reply.text).toBe(expected);
  expect((await send({ type: "result", subtype: "success", result: text })).result).toBe(expected);
  expect((await use({ type: "text", text }))[0].text).toBe(text);
});

it("uses exact cached destinations, handles spaces and escapes, and keeps Markdown examples intact", async () => {
  const dir = path.join(path.dirname(cacheDir()), "cache #1");
  const { use, complete } = replay(dir);
  const file = "/tmp/图 1.png";
  const [tool] = await use(read("a", file));
  await complete([result("a")]);
  const url = pathToFileURL(tool.input.file_path).href;
  const prefix =
    [
      "![uncached](/tmp/else.png)",
      "[external](https://example.org/tmp/x.png)",
      "`cat /tmp/图 1.png`",
      "`![demo](</tmp/图 1.png>)`",
      "```md",
      "![demo](</tmp/图 1.png>)",
      "```",
    ].join("\n") + "\n";
  const text = prefix + '[打开](/tmp/%E5%9B%BE%201.png)\n\n![预览](</tmp/图 1.png> "说明")';
  const [reply, other] = await use({ type: "text", text }, { type: "thinking", thinking: text });
  expect(reply.text).toBe(prefix + "[打开](" + url + ")\n\n![预览](" + url + ' "说明")');
  expect(other.thinking).toBe(text);
});

it("uses the latest successful Read and adds just one preview for repeated paths", async () => {
  const { use, complete } = replay();
  await use(read("a"));
  await complete([result("a")]);
  const [second] = await use(read("b"));
  await complete([result("b")]);
  const url = pathToFileURL(second.input.file_path).href;
  const [reply] = await use({ type: "text", text: "截图：" + shot + "。\n[下载](file://" + shot + ")" });
  expect(reply.text).toBe(
    "截图：[04-memory.png](" + url + ")。\n[下载](" + url + ")\n\n![04-memory.png](" + url + ")",
  );
});

it("does not expose an old snapshot after a failed read or across sessions", async () => {
  const { use, complete, dir } = replay();
  const ref = { type: "text", text: "![preview](" + shot + ")" };
  await use(read("a"));
  await complete([result("a")]);
  expect((await replay(dir).use(ref))[0]).toEqual(ref);
  await use(read("b"));
  await complete([{ ...result("b"), is_error: true }]);
  expect((await use(ref))[0]).toEqual(ref);
});

it("instructs both chat modes to Read before embedding guest images", () => {
  const init = JSON.stringify({
    type: "control_request",
    request: { subtype: "initialize", appendSystemPrompt: host },
  });
  const prompt = JSON.parse(sdkInput(init, { mode: "chat", cwd: guest, args: [] }, host).input!).request
    .appendSystemPrompt;
  expect(prompt).toContain(guest);
  expect(prompt).toContain("Read");
  expect(prompt).toContain("![description](</tmp/");
  expect(sdkInput(init, { mode: "probe", cwd: null, args: [] }, host).input).toBe(init);
  expect(
    sdkInput(init, { mode: "chat", cwd: null, scratchThreadId: "scratch", args: [] }, host).input,
  ).toContain("/tmp/");
});

it("leaves other paths, tools, commands, and text alone", async () => {
  const { use, dir } = replay();
  const content = [
    read("a", "/tmp/../secrets.png"),
    read("b", "/tmp/other.txt"),
    read("c", "/tmp/a.svg"),
    read("d", "//server/share/a.png"),
    read("e", "/home/test/../screenshot.png"),
    read("relative", "shots/a.png"),
    read("win", "C:\\shots\\a.png"),
    read("url", "https://example.org/a.png"),
    read("mixed", "/home/test\\a.png"),
    { ...read("f"), name: "Write" },
    { ...read("g"), name: "mcp__server__Read" },
    { type: "text", text: shot },
    { type: "tool_use", name: "Bash", id: "cmd", input: { command: "cat " + shot } },
  ];
  expect(await use(...content)).toEqual(content);
  expect(fs.existsSync(dir)).toBe(false);
});

it("never saves denied, failed, cancelled, missing, invalid or unrelated data", async () => {
  const { use, complete, dir, permission, respond } = replay();
  await use(read("a"), read("failed"), read("cancel"), read("missing"), read("invalid"));
  await permission();
  expect(respond({ behavior: "deny" })).toEqual({ behavior: "deny" });
  const invalid = { ...image, source: { ...image.source, data: Buffer.from("<html>").toString("base64") } };
  await complete(
    [
      result("a"),
      { ...result("failed"), is_error: true },
      result("cancel"),
      result("missing", "no image"),
      result("invalid", [invalid]),
      result("unknown"),
    ],
    { tool_result_meta: [{ id: "cancel", non_execution_kind: "cancelled" }] },
  );
  await complete([result("missing")]);
  expect(fs.existsSync(dir)).toBe(false);
});

it("keeps an edited approval target and never attaches its bytes to the original request", async () => {
  const { permission, respond, complete, dir } = replay();
  await permission();
  const changed = { behavior: "allow", updatedInput: { file_path: "/tmp/other.png" } };
  expect(respond(changed)).toEqual(changed);
  await complete([result("a")]);
  expect(fs.existsSync(dir)).toBe(false);
});

it("rejects oversized or malformed base64 and never reuses a previous image on a missing result", async () => {
  const { dir, use, complete } = replay();
  const [first] = await use(read("first"));
  await complete([result("first")]);
  const [second] = await use(read("second"), read("broken"), read("large"));
  const block = (data: string) => ({ ...image, source: { ...image.source, data } });
  await complete([
    result("second", "image unavailable"),
    result("broken", [block(image.source.data + "!")]),
    result("large", [block(image.source.data.slice(0, 16) + "A".repeat(14_000_000))]),
  ]);
  expect(fs.existsSync(second.input.file_path)).toBe(false);
  expect(fs.readdirSync(dir)).toEqual([path.basename(first.input.file_path)]);
});

it("does not write through a replaced cache directory or fail the chat", async () => {
  const { use, complete, dir } = replay();
  const elsewhere = path.join(path.dirname(dir), "unrelated");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, dir, "junction");
  await use(read("a"));
  const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const frame = await complete([result("a")]);
    expect(frame.message.content).toEqual([result("a")]);
    expect(warning).toHaveBeenCalledOnce();
    expect(warning.mock.calls[0][0]).not.toContain(shot);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  } finally {
    warning.mockRestore();
  }
});

it("evicts only the oldest owned previews across sessions when over budget", async () => {
  const { dir, use, complete } = replay();
  const [old] = await use(read("one"));
  await complete([result("one")]);
  fs.utimesSync(old.input.file_path, 1, 1);
  const other = replay(dir, "another");
  const [newer] = await other.use(read("two", "/tmp/x/图片 #1.PNG"));
  await other.complete([result("two")]);
  const foreign = path.join(dir, "keep.png");
  fs.writeFileSync(foreign, png);
  await trimImageCache(dir, png.length * 2);
  expect(fs.existsSync(old.input.file_path)).toBe(true);
  await trimImageCache(dir, png.length);
  expect(fs.existsSync(old.input.file_path)).toBe(false);
  expect(fs.existsSync(newer.input.file_path)).toBe(true);
  expect(fs.existsSync(foreign)).toBe(true);
});

const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process");
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const args = process.argv.slice(2);
const log = (m) => fs.appendFileSync(path.join(__dirname, "controller.ndjson"), JSON.stringify(m) + "\n");
const flag = (name) => path.join(__dirname, name);
const reply = (data) =>
  process.stdout.write(JSON.stringify({ protocol: 1, status: "completed", config_path: config.file, data }));
if (args[0] === "agent" && args[2] === "project.open") {
  let text = "";
  process.stdin.on("data", (bytes) => {
    text += bytes;
  });
  process.stdin.on("end", () => {
    const input = JSON.parse(text);
    log({ open: input });
    if (input.workspace !== config.status.projects[0]) throw Error("unplanned share");
    fs.rmSync(flag("unshared"));
    reply({ workspace: input.workspace });
  });
} else if (args[0] === "agent") {
  const status = config.status;
  if (fs.existsSync(flag("unshared"))) status.projects = [];
  status.safety.gate.until = new Date(Date.now() + 90000).toISOString();
  status.network_open = !fs.existsSync(flag("blocked"));
  if (!["status", "proxy.status"].includes(args[2])) throw Error("unplanned operation");
  reply(args[2] === "status" ? status : config.proxy);
} else if (args[0] === "run") {
  const program = args.at(-1);
  if (program !== fs.readFileSync(path.join(config.root, "claude-guest.cjs"), "utf8"))
    throw Error("incorrect guest bundle");
  const id = require("node:crypto").randomUUID();
  const home = "/tmp/t3host-native-" + id;
  const child = cp.spawn(
    config.cageExe,
    [
      "run",
      "--workdir",
      "/tmp",
      "/usr/bin/node",
      "-e",
      config.wrapper.replace(config.home, home),
      config.inner,
      program,
    ],
    { env: config.cageEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr.on("data", (bytes) => {
    stderr = (stderr + bytes).slice(-4096);
    process.stderr.write(bytes);
  });
  child.stdout.pipe(process.stdout, { end: false });
  let closed = false;
  const input = require("node:readline").createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.type === "start") {
      if (msg.launch.cwd) {
        if (msg.launch.cwd !== config.mapped) throw Error("incorrect mapping");
        msg.launch.cwd = home + "/demo project";
      }
      log({ id, start: msg.launch.mode, thread: msg.launch.threadId });
    }
    if (msg.type === "data") {
      const data = Buffer.from(msg.data, "base64").toString("utf8");
      if (data.includes('"type":"user"'))
        log({
          id,
          hasCodex: data.includes("codex-offline-ack"),
          hasGemini: data.includes("gemini-offline-ack"),
          hasBearer: data.includes("Bearer "),
        });
    }
    if (!closed) child.stdin.write(JSON.stringify(msg) + "\n");
  });
  child.stdin.on("error", () => {});
  input.on("close", () => child.stdin.end());
  child.on("close", (code) => {
    closed = true;
    log({
      id,
      end: code,
      signaled: stderr.includes("FIXTURE_CLAUDE_REAPED"),
      failed: stderr.match(/T3HOST_CAGE:\w+/)?.[0],
    });
    input.close();
    process.stdin.destroy();
    process.exitCode = code ?? 1;
  });
} else throw Error("invalid");

// Stands in for Cage.app's `cage` on macOS. Answers the management calls the bridge makes and
// plays the guest side of `cage run` without a VM, a network or a model.
const fs = require("node:fs"),
  path = require("node:path");
const home = process.env.HOME;
const file = (name) => path.join(home, ".claude-cage", name);
const read = () => JSON.parse(fs.readFileSync(file("fixture.json"), "utf8"));
const log = (event) => fs.appendFileSync(file("events.ndjson"), JSON.stringify(event) + "\n");
const args = process.argv.slice(2);
const reply = (data) =>
  process.stdout.write(
    JSON.stringify({ protocol: 1, status: "completed", config_path: process.env.CLAUDE_CAGE_CONFIG, data }),
  );

if (args[0] === "agent") {
  const state = read();
  const { status, proxy } = state;
  if (args[2] === "project.open") {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    log({ open: input });
    // Like Cage, resolve links but keep the case the caller used.
    const workspace = fs.realpathSync(input.workspace);
    status.projects.push(workspace);
    fs.writeFileSync(file("fixture.json"), JSON.stringify(state));
    reply({ workspace });
  } else {
    status.safety.gate.until = new Date(Date.now() + 90_000).toISOString();
    status.network_open = !fs.existsSync(file("blocked"));
    if (args[2] !== "status" && args[2] !== "proxy.status") throw Error("unplanned operation");
    reply(args[2] === "status" ? status : proxy);
  }
} else if (args[0] === "run") {
  if (args.slice(1, -1).join(" ") !== "--workdir /tmp /usr/bin/node --no-warnings -e")
    throw Error("invalid run");
  log({ env: Object.keys(process.env).sort(), program: args.at(-1).length });
  const say = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  let launch;
  const message = (m) => {
    if (m.type === "control_request") {
      const response = m.request.subtype === "initialize" ? { prompt: m.request.appendSystemPrompt } : {};
      return say({
        type: "control_response",
        response: { subtype: "success", request_id: m.request_id, response },
      });
    }
    if (m.type !== "user") return;
    log({ prompt: m.message.content });
    say({ type: "system", subtype: "init", cwd: launch.cwd ?? "/home/guest/scratch" });
    if (m.message.content === "hold") return;
    const image = fs.readFileSync(path.join(__dirname, "../../../assets/t3host.png")).toString("base64");
    const files = [(launch.cwd ?? "/Users/guest") + "/shot.png", "/tmp/shot.png"];
    if (launch.cwd) files.push(path.join(path.dirname(launch.cwd), "assets/logo.png"));
    say({
      type: "assistant",
      message: {
        content: files.map((file_path, i) => ({
          type: "tool_use",
          id: "read" + i,
          name: "Read",
          input: { file_path },
        })),
      },
    });
    for (const i of files.keys())
      say({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "read" + i,
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: image } }],
            },
          ],
        },
      });
    say({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "guest-ack ![shot](</tmp/shot.png>)",
    });
  };
  process.stdout.write("T3HOST_CAGE/1\n");
  let pending = "";
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line) => {
      const m = JSON.parse(line);
      if (m.type === "start") {
        launch = m.launch;
        log({ start: launch });
        if (launch.mode === "status") {
          say({ loggedIn: true });
          process.exit(0);
        }
        process.stdout.write("T3HOST_CAGE/READY\n");
        if (launch.mode === "version") {
          console.log("2.1.332 (Claude Code)");
          process.exit(0);
        }
      }
      if (m.type === "data") {
        pending += Buffer.from(m.data, "base64").toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const text of lines) message(JSON.parse(text));
      }
      if (m.type === "end") process.exit(0);
    })
    .on("close", () => {
      log({ closed: process.pid });
      process.exit(1);
    });
} else throw Error("invalid command");

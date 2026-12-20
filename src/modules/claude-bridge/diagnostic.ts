import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CageError, object, type Pin } from "./contract";
import { cageInstallation, readAdmission } from "./guard";
import { invocation } from "./invocation";
import { lines } from "./io";
import { type Diagnosis, readLimits } from "./quota";
import { runSession } from "./session";

export { type Diagnosis, type Limit, type QuotaReading, readLimits, reportedQuota } from "./quota";

type Probe = (input: PassThrough, output: PassThrough, signal: AbortSignal) => Promise<void>;

// Only control frames, never a user turn. Nothing from the raw response reaches the UI.
export async function checkGuest(run: Probe): Promise<Diagnosis> {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), 18_000);
  let initialized = false;
  const request = (subtype: string) => {
    const id = randomUUID();
    const body = subtype === "initialize" ? { subtype } : { subtype, skip_behaviors: true };
    input.write(JSON.stringify({ type: "control_request", request_id: id, request: body }) + "\n");
    return id;
  };
  const running = run(input, output, controller.signal).then(
    () => output.end(),
    (error) => output.destroy(error),
  );
  try {
    let expected = request("initialize");
    for await (const line of lines(output)) {
      if (controller.signal.aborted) break;
      const m = object(JSON.parse(line));
      const reply = object(m.response);
      if (m.type !== "control_response" || reply.request_id !== expected) continue;
      if (reply.subtype !== "success") throw new CageError("protocol");
      if (initialized) return readLimits(reply.response);
      const account = object(object(reply.response).account);
      if (account.apiProvider !== "firstParty" || account.tokenSource === "none")
        throw new CageError("identity");
      initialized = true;
      clearTimeout(timer);
      // Same independent usage deadline as the T3 Code provider.
      timer = setTimeout(() => controller.abort(), 4000);
      expected = request("get_usage");
    }
    throw new CageError("disconnected");
  } catch (error) {
    const issue = controller.signal.aborted ? "timeout" : error instanceof CageError ? error.issue : "guest";
    if (initialized && ["timeout", "guest", "protocol", "disconnected"].includes(issue))
      return { login: true, issue: issue === "timeout" ? "timeout" : "unavailable" };
    return { login: false, issue };
  } finally {
    clearTimeout(timer);
    controller.abort();
    input.end();
    await running;
  }
}

export function diagnoseProvider(pin: Pin, root: string, assets: string) {
  const { exe, env } = cageInstallation();
  // Never execute a binary or a settings path supplied by a renderer or by T3.
  const program = fs.readFileSync(path.join(assets, "claude-guest.cjs"), "utf8");
  const args = [
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "stream-json",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--settings",
    '{"disableAllHooks":true}',
  ];
  return checkGuest((input, output, signal) =>
    runSession({
      cwd: root,
      input,
      output,
      signal,
      inspect: (abort) => readAdmission(pin, root, abort),
      invocation: (state) => invocation(args, root, undefined, state.projects, pin.settings),
      launch: () =>
        spawn(exe, ["run", "--workdir", "/tmp", "/usr/bin/node", "--no-warnings", "-e", program], {
          env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        }),
    }),
  );
}

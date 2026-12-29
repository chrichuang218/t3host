import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { safeProjectLabel } from "./audit";
import {
  type Admission,
  type AuditEntry,
  type AuditMode,
  type AuditOutcome,
  CageError,
  type Invocation,
  type Issue,
  leaseLimit,
  object,
  type Project,
} from "./contract";
import { sharedRoot } from "./guard";
import { hostPath, physical } from "./host-path";
import { CageImageCache } from "./image-cache";
import { lines, write } from "./io";
import type { QuotaReading } from "./quota";
import { sdkInput, sdkOutput, usageProbe } from "./sdk";

export interface ProbeRefreshHook {
  /** Called right after first admission passes and invocation mode is resolved. */
  onAdmitted?: (admission: Admission, invocation: Invocation, signal: AbortSignal) => void;
  /** Called before forwarding the guest's `initialize` control_response to T3. */
  beforeInitializeReply?: (signal: AbortSignal) => Promise<QuotaReading | undefined>;
  /** Called if a probe receives a non-usage control_request (such as get_settings). */
  onUnexpectedControlRequest?: (subtype: string) => void;
  /** Releases locks and aborts any in-flight refresh on teardown. */
  dispose?: () => void;
}

interface Session {
  cwd: string;
  imageCacheDir?: string;
  input: Readable;
  output: Writable;
  signal: AbortSignal;
  inspect: (signal: AbortSignal) => Promise<Admission>;
  invocation: (admission: Admission) => Invocation;
  launch: () => ChildProcessWithoutNullStreams;
  onAudit?: (entry: AuditEntry) => void;
  probeRefresh?: ProbeRefreshHook;
}

function issueOf(e: unknown) {
  return e instanceof CageError ? e.issue : "unavailable";
}

export async function runSession(session: Session) {
  const startedAt = Date.now();
  let auditMode: AuditMode = "unknown";
  let auditAccount: string | undefined;
  let auditProject: string | undefined;
  let auditExitIp: string | undefined;
  const emitAudit = (outcome: AuditOutcome, failure?: Issue, includeDuration = false) => {
    if (!session.onAudit) return;
    if (auditMode === "version" && outcome !== "blocked") return;
    try {
      session.onAudit({
        at: Date.now(),
        outcome,
        mode: auditMode,
        ...(auditAccount ? { account: auditAccount } : {}),
        ...(auditProject ? { project: auditProject } : {}),
        ...(auditExitIp ? { exitIpMasked: auditExitIp } : {}),
        ...(failure ? { issue: failure } : {}),
        ...(includeDuration ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}),
      });
    } catch {
      // Audit logging must never disrupt fail-closed session handling.
    }
  };
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, session.signal]);
  let first: Admission;
  let invocation: Invocation;
  let project: Project | undefined;
  try {
    first = await session.inspect(signal);
    auditAccount = first.account.name;
    auditExitIp = first.exitIpMasked;
    invocation = session.invocation(first);
    auditMode = invocation.mode;
    if (invocation.scratchThreadId) auditProject = "no-project";
    if (invocation.cwd) {
      // Tool paths can reach siblings of the working directory inside the same mount.
      const match = sharedRoot(invocation.cwd, first.projects);
      if (match) {
        project = { name: hostPath(match.name).normalize(physical(match.name)), guest: match.guest };
        auditProject = safeProjectLabel(match.guest);
      }
    }
  } catch (error) {
    emitAudit(
      "blocked",
      session.signal.aborted && !(error instanceof CageError) ? "disconnected" : issueOf(error),
    );
    throw error;
  }
  const streaming =
    invocation.mode === "chat" || invocation.mode === "probe" || invocation.args.includes("stream-json");
  const images =
    session.imageCacheDir && invocation.mode === "chat" && invocation.threadId
      ? new CageImageCache(session.imageCacheDir, invocation.threadId, project?.name)
      : undefined;
  let lease = 0,
    wall = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cleanup: ReturnType<typeof setTimeout> | undefined;
  let eof: ReturnType<typeof setTimeout> | undefined;
  let issue: Issue | undefined;
  let stderr = "";
  let outputEnded = false;
  const authorized = () => !signal.aborted && performance.now() < lease && Date.now() < wall;
  function renew(verified: Admission) {
    const remaining = Math.min(verified.lease - Date.now(), leaseLimit);
    if (!Number.isFinite(remaining) || remaining <= 0) throw new CageError("unsafe");
    if (first.revision !== verified.revision || first.account.id !== verified.account.id)
      throw new CageError("changed");
    if (first !== verified) {
      const current = session.invocation(verified);
      if (invocation.cwd !== current.cwd || invocation.scratchThreadId !== current.scratchThreadId)
        throw new CageError("changed");
      if (project && current.cwd && sharedRoot(current.cwd, verified.projects)?.guest !== project.guest)
        throw new CageError("changed");
    }
    lease = performance.now() + remaining;
    wall = Date.now() + remaining;
    return remaining;
  }
  let currentReported = first.reported;
  let initializeId: string | undefined;
  let initial: number;
  let guest: ChildProcessWithoutNullStreams;
  try {
    signal.throwIfAborted();
    initial = renew(first);
    try {
      session.probeRefresh?.onAdmitted?.(first, invocation, signal);
    } catch {
      // Optional probe refresh must never disrupt the underlying probe session.
    }
    guest = session.launch();
  } catch (error) {
    try {
      session.probeRefresh?.dispose?.();
    } catch {}
    emitAudit(
      "blocked",
      session.signal.aborted && !(error instanceof CageError) ? "disconnected" : issueOf(error),
    );
    throw error;
  }
  const failed = (reason: Issue) => {
    if (issue || outputEnded) return;
    issue = reason;
    abort.abort();
  };
  const close = () => {
    clearTimeout(timer);
    clearTimeout(timeout);
    clearTimeout(eof);
    guest.stdin.destroy();
    if (guest.exitCode === null && guest.signalCode === null) {
      // Losing the VM pipe also expires the guest watchdog. Never terminate
      // the workbench, proxy, or another thread's launcher.
      cleanup = setTimeout(() => {
        if (guest.exitCode === null && guest.signalCode === null) guest.kill();
        // Inherited pipe handles can survive the Windows launcher.
        guest.stdout.destroy();
        guest.stderr.destroy();
      }, 3500);
    }
  };
  signal.addEventListener("abort", close, { once: true });
  guest.stdout.on("error", () => failed("guest"));
  guest.stdin.on("error", () => failed("guest"));
  guest.stderr.on("data", (data) => {
    stderr = (stderr + data.toString()).slice(-1024);
  });
  const guestClosed = new AbortController();
  let spawned = guest.pid !== undefined;
  let spawnFailed = false;
  const exited = new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      guestClosed.abort();
      resolve(code);
    };
    guest.once("spawn", () => {
      spawned = true;
    });
    guest.once("error", () => {
      failed("guest");
      if (!spawned && guest.pid === undefined) {
        spawnFailed = true;
        // Destroy stdio so the stdout loop exits immediately on async spawn ENOENT/EACCES.
        guest.stdout.destroy();
        guest.stderr.destroy();
        finish(1);
      }
    });
    guest.once("close", (code) => finish(code));
  });
  function send(message: unknown) {
    if (!authorized()) throw new CageError("unsafe");
    return write(guest.stdin, JSON.stringify(message) + "\n");
  }
  function schedule(ttl: number) {
    clearTimeout(timeout);
    timeout = setTimeout(() => failed("unsafe"), ttl);
    timer = setTimeout(
      async () => {
        try {
          const fresh = await session.inspect(signal);
          if (!authorized()) return failed(session.signal.aborted ? "disconnected" : "unsafe");
          const next = renew(fresh);
          schedule(next);
          if (started) await send({ type: "pulse", until: wall });
        } catch (e) {
          failed(session.signal.aborted && !(e instanceof CageError) ? "disconnected" : issueOf(e));
        }
      },
      Math.min(4000, Math.max(150, Math.floor(ttl * 0.4))),
    );
  }
  const sendChunk = async (data: Buffer) => {
    for (let pos = 0; pos < data.length; pos += 65536)
      await send({ type: "data", data: data.subarray(pos, pos + 65536).toString("base64") });
  };
  let usage: ReturnType<typeof usageProbe> | undefined;
  async function input() {
    if (streaming) {
      for await (const line of lines(session.input)) {
        if (!authorized()) throw new CageError("unsafe");
        const msg = sdkInput(line, invocation, session.cwd, images, project);
        if (msg.initializeId) initializeId = msg.initializeId;
        if (msg.usageId) usage = usageProbe(msg.usageId, () => currentReported);
        if (msg.probeSettings) {
          try {
            session.probeRefresh?.onUnexpectedControlRequest?.(msg.probeSettings);
          } catch {
            // Never disrupt probe framing on tripwire error.
          }
        }
        if (msg.response) await write(session.output, msg.response + "\n");
        if (msg.input) await sendChunk(Buffer.from(msg.input + "\n"));
      }
    } else {
      for await (const bytes of session.input) await sendChunk(Buffer.from(bytes));
    }
    if (authorized()) {
      await send({ type: "end" });
      if (invocation.mode !== "text") eof = setTimeout(() => failed("disconnected"), 2600);
    }
  }
  let started = false,
    ready = false,
    received = false;
  let terminalAudit: { outcome: AuditOutcome; issue?: Issue } | null = null;
  const startup = setTimeout(() => failed("timeout"), 30000);
  schedule(initial);
  try {
    for await (const line of lines(guest.stdout)) {
      if (!authorized()) throw new CageError("unsafe");
      if (!started) {
        if (line !== "T3HOST_CAGE/1") throw new CageError("guest");
        started = true;
        // Emit "started" once the verified VM bridge handshake succeeds and timers are armed.
        emitAudit("started");
        await send({
          type: "start",
          until: wall,
          launch: { ...invocation, profile: first.account.profile, subject: first.account.subject },
        });
        continue;
      }
      if (line === "T3HOST_CAGE/READY" && !ready) {
        ready = true;
        clearTimeout(startup);
        if (invocation.mode !== "version")
          void input().catch((e) => failed(e instanceof CageError ? e.issue : "protocol"));
        continue;
      }
      if (!ready && invocation.mode !== "status") throw new CageError("protocol");
      received = true;
      if (initializeId && session.probeRefresh?.beforeInitializeReply) {
        let isInitReply = false;
        try {
          const frame = object(JSON.parse(line));
          const reply = object(frame.response);
          isInitReply = frame.type === "control_response" && reply.request_id === initializeId;
        } catch {
          // Non-JSON or unrelated line; pass through unchanged.
        }
        if (isInitReply) {
          initializeId = undefined;
          let refreshed: QuotaReading | undefined;
          try {
            refreshed = await session.probeRefresh.beforeInitializeReply(
              AbortSignal.any([signal, guestClosed.signal]),
            );
          } catch {
            refreshed = undefined;
          }
          if (refreshed) currentReported = refreshed;
          if (!authorized())
            throw new CageError(issue ?? (session.signal.aborted ? "disconnected" : "unsafe"));
        }
      }
      const result = usage?.(line);
      if (result?.retry) {
        await delay(300, undefined, { signal });
        await sendChunk(Buffer.from(result.retry + "\n"));
        continue;
      }
      if (result?.output) {
        usage = undefined;
        await write(session.output, result.output + "\n");
        continue;
      }
      const data =
        streaming && (invocation.cwd || invocation.scratchThreadId)
          ? await sdkOutput(line, invocation.cwd, session.cwd, images, project)
          : line;
      if (!authorized()) throw new CageError(issue ?? (session.signal.aborted ? "disconnected" : "unsafe"));
      await write(session.output, data + "\n");
    }
    const code = await exited;
    outputEnded = true;
    if (issue) {
      terminalAudit = { outcome: spawnFailed ? "blocked" : "terminated", issue };
      throw new CageError(issue);
    }
    if (signal.aborted) {
      terminalAudit = { outcome: "terminated", issue: "disconnected" };
      throw new CageError("disconnected");
    }
    if (code !== 0 || !started || !received || (!ready && invocation.mode !== "status")) {
      const hint = stderr.match(
        /T3HOST_CAGE:(identity|project|guest|offline|unsafe|protocol|disconnected)\b/,
      )?.[1];
      const reason = (hint as Issue | undefined) ?? "guest";
      terminalAudit = { outcome: spawnFailed ? "blocked" : "terminated", issue: reason };
      throw new CageError(reason);
    }
    terminalAudit = { outcome: "completed" };
  } catch (error) {
    const finalError = error instanceof CageError ? error : issue ? new CageError(issue) : error;
    if (!terminalAudit) {
      const reason =
        issue ??
        (session.signal.aborted && !(error instanceof CageError)
          ? "disconnected"
          : signal.aborted
            ? "disconnected"
            : issueOf(error));
      terminalAudit = {
        outcome: spawnFailed ? "blocked" : "terminated",
        issue: reason,
      };
    }
    throw finalError;
  } finally {
    // Always revoke authorization and wait for the VM process to close before emitting terminal audit.
    clearTimeout(startup);
    abort.abort();
    try {
      session.probeRefresh?.dispose?.();
    } catch {}
    await exited;
    clearTimeout(cleanup);
    await images?.trim();
    if (terminalAudit) emitAudit(terminalAudit.outcome, terminalAudit.issue, !spawnFailed);
  }
}

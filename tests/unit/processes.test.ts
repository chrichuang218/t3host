import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../../src/core/exec";
import {
  createProcessProbe,
  parseCdpPort,
  parsePsOutput,
  parseWindowsProcessJson,
} from "../../src/host/processes";

function decodeEncodedCommand(args: string[]): string {
  return Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
}

describe("process parsing", () => {
  it("extracts the CDP port", () => {
    expect(parseCdpPort('"C:\\T3\\T3 Code (Beta).exe" --remote-debugging-port=9333')).toBe(9333);
    expect(parseCdpPort("/opt/t3code --remote-debugging-port 9444 --foo")).toBe(9444);
    expect(parseCdpPort("/opt/t3code")).toBeNull();
    expect(parseCdpPort("/opt/t3code --remote-debugging-port=99999")).toBeNull();
  });

  it("keeps main processes only (no Electron helpers, no other apps)", () => {
    const exe = "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
    const out = [
      `  101     1 ${exe} --remote-debugging-port=9333`,
      `  102   101 ${exe} --type=renderer --lang=en`,
      `  103     1 /usr/bin/other ${exe}`,
      "garbage",
    ].join("\n");
    expect(parsePsOutput(out, exe)).toEqual([
      { pid: 101, ppid: 1, commandLine: `${exe} --remote-debugging-port=9333` },
    ]);
  });

  it("normalizes the Windows CIM JSON (single object or array)", () => {
    expect(
      parseWindowsProcessJson('{"ProcessId":5,"ParentProcessId":1,"CommandLine":"\\"t3.exe\\""}'),
    ).toHaveLength(1);
    expect(
      parseWindowsProcessJson(
        '[{"ProcessId":5,"ParentProcessId":1,"CommandLine":"t3.exe"},{"ProcessId":6,"ParentProcessId":5,"CommandLine":"t3.exe --type=gpu-process"}]',
      ).map((p) => p.pid),
    ).toEqual([5]);
    expect(parseWindowsProcessJson("")).toEqual([]);
    expect(
      parseWindowsProcessJson(
        '[{"ProcessId":7,"ParentProcessId":5,"CommandLine":"t3.exe server.asar/bin.mjs --bootstrap-fd 3"}]',
      ),
    ).toEqual([]);
  });
});

describe("process probe", () => {
  it("queries Windows by executable path and closes with taskkill without /F or /T", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const run: CommandRunner = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "powershell.exe") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify([
            {
              ProcessId: 10,
              ParentProcessId: 2,
              CommandLine: '"C:\\T3\\t3.exe" --remote-debugging-port=9333',
            },
            { ProcessId: 11, ParentProcessId: 10, CommandLine: '"C:\\T3\\t3.exe" --no-sandbox' },
          ]),
        };
      }
      return { code: 0, stdout: "SUCCESS", stderr: "" };
    };
    const probe = createProcessProbe(run, "win32");
    const procs = await probe.listT3MainProcesses("C:\\T3\\t3.exe");
    expect(procs.map((p) => p.pid)).toEqual([10]);
    expect(decodeEncodedCommand(calls[0].args)).toContain("ExecutablePath -ieq $exe");

    await probe.gracefulClose(procs[0], "C:\\T3\\t3.exe");
    const kill = calls.at(-1);
    expect(kill?.cmd).toBe("taskkill.exe");
    expect(kill?.args).toEqual(["/PID", "10"]);
    expect(kill?.args).not.toContain("/F");
  });

  it("asks macOS apps to quit through AppleScript", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const run: CommandRunner = async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "", stderr: "" };
    };
    const exe = "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
    await createProcessProbe(run, "darwin").gracefulClose({ pid: 1, ppid: 0, commandLine: exe }, exe);
    expect(calls[0]).toEqual({ cmd: "osascript", args: ["-e", 'tell application "T3 Code (Beta)" to quit'] });
  });
});

describe.skipIf(process.platform === "win32")("linux /proc matching", () => {
  it("matches the resolved executable and AppImages, skipping helpers and other apps", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { listLinuxProcesses } = await import("../../src/host/processes");
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "t3host-proc-"));
    try {
      const realBin = path.join(root, "opt", "t3code");
      fs.mkdirSync(path.dirname(realBin), { recursive: true });
      fs.writeFileSync(realBin, "");
      const linkBin = path.join(root, "usr-bin-t3code");
      fs.symlinkSync(realBin, linkBin);
      const proc = path.join(root, "proc");
      const mk = (pid: number, exe: string, args: string[], ppid: number, environ = "") => {
        const d = path.join(proc, String(pid));
        fs.mkdirSync(d, { recursive: true });
        fs.symlinkSync(exe, path.join(d, "exe"));
        fs.writeFileSync(path.join(d, "cmdline"), `${args.join("\0")}\0`);
        fs.writeFileSync(path.join(d, "stat"), `${pid} (t3 code) S ${ppid} 1 1`);
        fs.writeFileSync(path.join(d, "environ"), environ);
      };
      mk(100, realBin, [realBin, "--remote-debugging-port=9333"], 1);
      mk(101, realBin, [realBin, "--type=renderer"], 100);
      mk(102, "/usr/bin/bash", ["bash"], 1);
      const appImage = path.join(root, "T3-Code.AppImage");
      mk(103, "/tmp/.mount_x/t3code", ["/tmp/.mount_x/t3code"], 1, `HOME=/h\0APPIMAGE=${appImage}\0`);
      fs.mkdirSync(path.join(proc, "self"));

      expect(listLinuxProcesses(linkBin, proc)).toEqual([
        { pid: 100, ppid: 1, commandLine: `${realBin} --remote-debugging-port=9333` },
      ]);
      expect(listLinuxProcesses(appImage, proc).map((p) => p.pid)).toEqual([103]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

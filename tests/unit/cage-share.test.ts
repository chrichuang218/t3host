import { PassThrough, Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { answerBlocked, blockedText } from "../../src/modules/claude-bridge/blocked";
import { sharedProject } from "../../src/modules/claude-bridge/guard";
import {
  CageBusy,
  openFailure,
  type Preflight,
  prepareProject,
  repositoryToShare,
} from "../../src/modules/claude-bridge/share";
import { cageFixture } from "../helpers/claude-bridge";

const root = "E:\\repos";
const repo = root + "\\demo";
const worktrees = "C:\\T3\\worktrees";
const cwd = repo + "\\src";
function fixture() {
  const state = { ...cageFixture().inspect(), projects: sharedProject("D:\\other") };
  const granted = { ...state, projects: [...state.projects, ...sharedProject(repo)] };
  const policy = { roots: [root], worktrees: [worktrees], reserved: ["C:\\T3\\userdata"] };
  const data = new Map([[repo + "\\.git\\HEAD", "ref: refs/heads/main"]]);
  const files = { realPath: (dir: string) => dir, read: (file: string) => data.get(file) ?? null };
  const open = vi.fn(async (dir: string) => dir);
  const p: Preflight = {
    cwd,
    settings: "C:\\T3\\userdata\\settings.json",
    threadId: "thread:delegated-task:command%3A1234",
    args: [
      "--model=opus",
      "--input-format=stream-json",
      "--output-format=stream-json",
      "--session-id=id",
      "--permission-prompt-tool=stdio",
    ],
    files,
    policy: () => policy,
    open,
    inspect: async () => granted,
    signal: new AbortController().signal,
    wait: 0,
  };
  return { p, state, granted, policy, data, files, open };
}

it("opens only the nested repository and rechecks live grants", async () => {
  const { p, state, granted, open } = fixture();
  expect(await prepareProject(state, p)).toBe(granted);
  expect(await prepareProject(granted, p)).toBe(granted);
  expect(open.mock.calls).toEqual([[repo]]);
  await expect(prepareProject(state, { ...p, inspect: async () => state })).rejects.toThrow("project");
});

it("does not widen access for missing trust, links, conflicting shares or invalid launches", async () => {
  const { p, state, policy, files, open } = fixture();
  for (const dir of [root, root + "-other\\demo", root + "\\not-a-repo"])
    await expect(prepareProject(state, { ...p, cwd: dir })).rejects.toThrow("project");
  expect(() => repositoryToShare(cwd, sharedProject(repo + "\\lib"), policy, files)).toThrow("project");
  await expect(
    prepareProject(state, { ...p, files: { ...files, realPath: () => "D:\\elsewhere" } }),
  ).rejects.toThrow("project");
  await expect(prepareProject(state, { ...p, args: [...p.args, "--add-dir=D:\\private"] })).rejects.toThrow(
    "project",
  );
  policy.roots = [];
  await expect(prepareProject(state, p)).rejects.toMatchObject({
    detail: expect.stringContaining("claude-trust"),
  });
  expect(open).not.toHaveBeenCalled();
});

it("requires matching Git links before sharing an external worktree", () => {
  const { policy, files, data } = fixture();
  const checkout = worktrees + "\\demo\\fix";
  const admin = repo + "\\.git\\worktrees\\fix";
  data.set(checkout + "\\.git", "gitdir: " + admin);
  expect(() => repositoryToShare(checkout, [], policy, files)).toThrow("project");
  data.set(admin + "\\gitdir", checkout + "\\.git");
  expect(repositoryToShare(checkout, [], policy, files)).toBe(checkout);
});

it("honors trust revocation before retrying a busy share", async () => {
  const { p, state, policy, open } = fixture();
  open.mockRejectedValueOnce(new CageBusy("project"));
  p.inspect = async () => {
    policy.roots = [];
    return state;
  };
  await expect(prepareProject(state, p)).rejects.toThrow("project");
  expect(open).toHaveBeenCalledTimes(1);
});

it("delivers an SDK error for the right prompt without exposing the Cage response", async () => {
  const error = openFailure(repo, { stdout: JSON.stringify({ error: { message: "private-data" } }) });
  const out = new PassThrough();
  const input = Readable.from([
    '{"type":"control_request","request_id":"i","request":{"subtype":"initialize"}}\n{"type":"user","uuid":"u"}\n',
  ]);
  await answerBlocked(input, out, ["--session-id=id"], cwd, blockedText(error));
  const reply = out.read().toString();
  expect(JSON.parse(reply.trim().split("\n")[1])).toMatchObject({
    type: "result",
    is_error: true,
    user_message_uuids: ["u"],
    session_id: "id",
  });
  expect(reply).not.toContain("private-data");
});

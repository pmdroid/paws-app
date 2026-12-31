import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FakeResult, FakeStep } from "../src/acp/testing/script";
import { runnerLookLifetime, type RunnerCommand, type RunnerLook } from "../src/runner-protocol";
import { executeRunnerCommand } from "../src/runner-worker";
import { signInRunnerAccount } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const account = {
  accountId: "01JACCOUNTA000000000000000",
  bindingId: "01JBINDINGA000000000000000",
};
const executionId = "01J00000000000000000000001";
const secret = `ghp_${"a1B2".repeat(9)}`;
const answer = { found: "a_bug", ran: "Ran the test, it fails." };
const form = {
  type: "object",
  properties: { found: { enum: ["a_bug", "not_a_bug"] }, ran: { type: "string", minLength: 1 } },
  required: ["found", "ran"],
  additionalProperties: false,
};
type Stored = Awaited<ReturnType<typeof executeRunnerCommand>>;

async function look(
  steps: (paths: { worktree: string; root: string }) => FakeStep[],
  changes: Partial<RunnerLook> & { expiresIn?: number; behind?: boolean; prompt?: string } = {},
) {
  const { expiresIn, behind, prompt, ...looked } = changes;
  const root = mkdtempSync(join(homedir(), ".paws-look-"));
  roots.push(root);
  const source = join(root, "source");
  const git = async (...args: string[]) =>
    (await Bun.$`git -c user.name=t -c user.email=t@example.com -C ${source} ${args}`.quiet())
      .text()
      .trim();
  mkdirSync(source);
  await git("init", "-q", "-b", "main");
  writeFileSync(join(source, "app.txt"), "first\n");
  await git("add", ".");
  await git("commit", "-qm", "first");
  const first = await git("rev-parse", "HEAD");
  writeFileSync(join(source, "app.txt"), "second\n");
  await git("commit", "-qam", "second");
  const bundle = join(root, "main.bundle");
  await git("bundle", "create", "-q", bundle, "main");
  const commit = behind ? first : await git("rev-parse", "HEAD");
  const home = join(root, "agent");
  mkdirSync(home, { mode: 0o700 });
  signInRunnerAccount(home, "codex", account);
  const work = join(root, "work");
  const worktree = join(work, executionId);
  const output = join(root, "output");
  mkdirSync(output);
  const seen = join(root, "agent.json");
  const script = join(root, "script.json");
  writeFileSync(
    script,
    JSON.stringify({ model: "fixture-model", steps: steps({ worktree, root }) }),
  );
  const now = Date.now();
  const command: Extract<RunnerCommand, { type: "helper" }> = {
    id: randomUUID(),
    type: "helper",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + (expiresIn ?? runnerLookLifetime(20)),
    purpose: "look",
    profile: { agent: "codex", model: "fixture-model" },
    prompt: prompt ?? "Does the bug happen?",
    account,
    look: { repository: "acme/app", commit, minutes: 20, answer: form, ...looked },
  };
  const { run } = await executeRunnerCommand({
    job: { executionId, command },
    repositoryBundle: bundle,
    outputDirectory: output,
    workRoot: work,
    home,
    mise: { path: join(root, "no-mise") },
    launch: {
      command: process.execPath,
      args: [
        "--no-env-file",
        fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
        seen,
        script,
      ],
      env: { PATH: "/usr/bin:/bin" },
    },
  });
  const stored = JSON.parse(readFileSync(join(output, "result.json"), "utf8")) as Stored;
  const agent = () => JSON.parse(readFileSync(seen, "utf8")) as FakeResult;
  return { run, stored, agent, commit, worktree };
}

const answers = (args: Record<string, unknown> = answer): FakeStep => ({
  type: "host_tool",
  name: "answer",
  arguments: args,
});
const ran = (id: string, rawInput: unknown): FakeStep => ({
  type: "update",
  update: {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: "Shell",
    kind: "execute",
    status: "completed",
    rawInput,
  },
});

test("a look hands over its answer with the commit and the commands the runner saw", async () => {
  const { run, stored, commit } = await look(() => [
    ran("one", { command: "bun test app" }),
    ran("two", { command: ["bash", "-lc", "cat app.txt"] }),
    {
      type: "update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read",
        title: "Read app.txt",
        kind: "read",
      },
    },
    answers(),
    { type: "end" },
  ]);
  expect(run.errorMessage).toBeUndefined();
  expect(stored.look).toEqual({ answer, commit, commands: ["bun test app", "cat app.txt"] });
  expect(stored.text).toBe("");
}, 30_000);

test("a look works on its commit, may write there and finds no remote", async () => {
  const { agent, commit, stored } = await look(
    ({ worktree }) => [
      { type: "terminal", command: "git", args: ["rev-parse", "HEAD"] },
      { type: "terminal", command: "git", args: ["remote"] },
      { type: "terminal", command: "cat", args: ["app.txt"] },
      { type: "write_file", path: join(worktree, "try.txt"), content: "x" },
      { type: "terminal", command: "git", args: ["push", "origin", "HEAD:main"] },
      answers(),
      { type: "end" },
    ],
    { behind: true },
  );
  const [head, remote, file, push] = agent().terminals;
  expect(head?.output?.trim()).toBe(commit);
  expect(remote).toMatchObject({ exitCode: 0, output: "" });
  expect(file?.output).toBe("first\n");
  expect(push?.exitCode).not.toBe(0);
  expect(agent().env).toMatchObject({ ghToken: false, githubToken: false, sshAuthSock: false });
  expect(stored.look?.commit).toBe(commit);
}, 30_000);

test("an answer that doesn't fit is refused with the reason, and the right one still counts", async () => {
  const { agent, stored } = await look(() => [
    answers({ found: "perhaps", ran: "nothing" }),
    answers(),
    { type: "end" },
  ]);
  expect(agent().hostTools?.[0]?.text ?? agent().hostTools?.[0]?.error).toContain("found");
  expect(stored.look?.answer).toEqual(answer);
}, 30_000);

test("a look ends once Paws has the answer, though the agent goes on", async () => {
  const { stored } = await look(() => [answers(), { type: "hang" }]);
  expect(stored.look?.answer).toEqual(answer);
  expect(stored.run).toMatchObject({ stopReason: "end_turn", timedOut: false });
}, 30_000);

test("a look leaves secrets out of its result", async () => {
  const { stored } = await look(() => [
    ran("one", { command: `curl -H "Authorization: ${secret}" example.com` }),
    answers({ found: "a_bug", ran: `It printed ${secret}` }),
    { type: "end" },
  ]);
  expect(stored.look?.commands).toHaveLength(1);
  expect(JSON.stringify(stored)).not.toContain(secret);
}, 30_000);

test("a look without an answer has no result", async () => {
  const { stored } = await look(() => [{ type: "end" }]);
  expect(stored.look).toBeUndefined();
}, 30_000);

test("a look stops at its time limit", async () => {
  const { stored } = await look(() => [{ type: "hang" }], { expiresIn: 34_000 });
  expect(stored.look).toBeUndefined();
  expect(stored.run.timedOut).toBe(true);
}, 30_000);

test("a look whose commit isn't there still reports why it failed", async () => {
  const { stored } = await look(() => [answers(), { type: "end" }], { commit: "f".repeat(40) });
  expect(stored).toMatchObject({ text: "", run: { stopReason: "error" } });
  expect(stored.run.errorMessage).toBeTruthy();
  expect(stored.look).toBeUndefined();
}, 30_000);

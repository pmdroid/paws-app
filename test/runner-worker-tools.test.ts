import { expect, test } from "bun:test";
import { RunnerEventSchema } from "../src/runner-protocol";
import { commandRepositories, commandTools, remoteTools } from "../src/runner-worker";

const definitions = [{ name: "linear_issue", description: "Read an issue.", inputSchema: {} }];

test("a defined tool emits one event per call and resolves with Paws' answer", async () => {
  const emitted: ({ requestId: string } & Record<string, unknown>)[] = [];
  const answers = [
    JSON.stringify({ text: "PAS-1: Fix rounding" }),
    JSON.stringify({ text: "That tool is not available.", isError: true }),
  ];
  const tools = remoteTools(
    definitions,
    (event) => emitted.push(event),
    async () => ({ answer: answers.shift()! }),
    new AbortController().signal,
  );
  expect(await tools.call("linear_issue", { id: "PAS-1" })).toEqual({
    text: "PAS-1: Fix rounding",
  });
  expect(await tools.call("linear_issue", { id: "PAS-2" })).toEqual({
    text: "That tool is not available.",
    isError: true,
  });
  expect(emitted).toEqual([
    {
      type: "tool",
      requestId: expect.any(String),
      name: "linear_issue",
      arguments: { id: "PAS-1" },
    },
    {
      type: "tool",
      requestId: expect.any(String),
      name: "linear_issue",
      arguments: { id: "PAS-2" },
    },
  ]);
  for (const { requestId: _requestId, ...event } of emitted)
    expect(RunnerEventSchema.parse(event)).toEqual(
      event as ReturnType<typeof RunnerEventSchema.parse>,
    );
});

test("oversized arguments and the 201st call return an error and emit nothing", async () => {
  let emitted = 0;
  const tools = remoteTools(
    definitions,
    () => emitted++,
    async () => ({ answer: JSON.stringify({ text: "ok" }) }),
    new AbortController().signal,
  );
  expect(await tools.call("linear_issue", { text: "x".repeat(16_384) })).toMatchObject({
    isError: true,
  });
  expect(await tools.call("linear_comment", {})).toMatchObject({ isError: true });
  for (const args of [[1, 2], "text", 3, null])
    expect(
      await tools.call("linear_issue", args as unknown as Record<string, unknown>),
    ).toMatchObject({ isError: true });
  expect(emitted).toBe(0);
  for (let i = 0; i < 200; i++)
    expect(await tools.call("linear_issue", {})).toEqual({ text: "ok" });
  expect(emitted).toBe(200);
  expect(await tools.call("linear_issue", {})).toMatchObject({ isError: true });
  expect(emitted).toBe(200);
});

test("a task's offered tools reach the agent with the per-command limit, whatever its purpose", async () => {
  const task = {
    id: "01K00000000000000000000000",
    type: "task" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: 0,
    expiresAt: 1,
    runId: "run",
    itemId: "item",
    generation: 1,
    sessionId: "session",
    sessionGeneration: 1,
    taskModeGeneration: 1,
    profile: { agent: "claude" as const, model: null },
    prompt: "Plan the project.",
    tools: definitions,
  };
  const answer = async () => ({ answer: JSON.stringify({ text: "ok" }) });
  for (const purpose of ["answer", "artifact", "plan"] as const) {
    let emitted = 0;
    const { hostTools } = commandTools({ ...task, purpose }, () => emitted++, answer, undefined);
    expect(hostTools?.definitions).toEqual(definitions);
    for (let i = 0; i < 200; i++)
      expect(await hostTools!.call("linear_issue", {})).toEqual({ text: "ok" });
    expect(await hostTools!.call("linear_issue", {})).toMatchObject({ isError: true });
    expect(emitted).toBe(200);
  }
  expect(commandTools({ ...task, purpose: "plan" }, () => {}, undefined, undefined)).toEqual({});
  expect(
    commandTools({ ...task, purpose: "plan", tools: undefined }, () => {}, answer, undefined),
  ).toEqual({});
});

test("a run with addRepositories copies read-only repositories beside its checkout", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "paws-run-add-repository-"));
  try {
    const commit = "d".repeat(40);
    const snapshot = (name: string) => {
      const path = join(root, "spool", name, commit);
      mkdirSync(join(path, "src"), { recursive: true });
      writeFileSync(join(path, "src", "index.ts"), `${name}\n`);
      return { repository: name, commit, path };
    };
    const names = ["acme/one", "acme/two", "acme/three", "acme/four", "acme/five", "acme/six"];
    const published = names.map(snapshot);
    const checkout = join(root, "work", "run");
    mkdirSync(checkout, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "-q");
    const before = git("status", "--porcelain");
    const runRoot = join(root, "work", ".paws", "runs", "execution");
    const emitted: { requestId: string; repository: string }[] = [];
    const command = {
      id: "01K00000000000000000000000",
      type: "run" as const,
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      generation: 1,
      issuedAt: 0,
      expiresAt: 1,
      repository: {
        owner: "acme",
        repo: "app",
        remoteUrl: "https://github.com/acme/app.git",
        baseSha: "a".repeat(40),
      },
      profile: { agent: "claude" as const, model: null },
      prompt: "Implement the issue",
      addRepositories: true,
    };
    const tool = commandRepositories(
      command,
      (event) => emitted.push(event),
      async (requestId) => {
        const name = emitted.find((event) => event.requestId === requestId)!.repository;
        const added = published.find((entry) => entry.repository === name)!;
        return { answer: JSON.stringify({ path: added.path, commit }) };
      },
      undefined,
      runRoot,
      () => published,
    );
    tool.preload();
    const add = tool.addRepository!;
    for (const name of names.slice(0, 5))
      expect(await add(name)).toEqual({
        text: `Added at ${join(runRoot, "repositories", name)} (commit ${commit}).`,
      });
    expect(await add("acme/six")).toEqual({ text: "Paws could not add acme/six.", isError: true });
    const copy = join(runRoot, "repositories", "acme", "one");
    expect(readFileSync(join(copy, "src", "index.ts"), "utf8")).toBe("acme/one\n");
    for (const path of [copy, join(copy, "src"), join(copy, "src", "index.ts")])
      expect(statSync(path).mode & 0o222).toBe(0);
    expect(readdirSync(copy)).toEqual(["src"]);
    expect(git("status", "--porcelain")).toBe(before);
    const { addRepositories: _addRepositories, ...plain } = command;
    expect(
      commandRepositories(
        plain,
        () => {},
        async () => ({ answer: "{}" }),
        undefined,
        runRoot,
        () => published,
      ).addRepository,
    ).toBeUndefined();
  } finally {
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

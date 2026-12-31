import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { count } from "drizzle-orm";
import { DEDICATED_CHECK_RUNNER_REQUIRED } from "../src/db";
import { readRunnerCommand } from "../src/executions";
import { checkCommands } from "../src/loop/check-commands";
import { StageToolBlocked, stageToolCommand, stageToolResult } from "../src/loop/stage-tool";
import { closeoutStages } from "../src/loop/verify-stages";
import type { StageTool } from "../src/plugins";
import type { RunnerResult } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { stage } from "./stage-fixture";
import { waitFor } from "./wait-for";
import { BASE, download, HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Findings = { on: string; found: string[] };

const scanner: StageTool = {
  ...{ name: "scan", version: "1.0.0", downloads: { x64: download, arm64: download } },
  discardStderr: true,
};
const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function fixture() {
  const f = await workExecutionFixture();
  open.push(f);
  return f;
}

/* Why: The security scan asks for the findings of the base and of the commit, and only new ones count. */
const securityScan = {
  ...stage(["runTool"], async (_, context) => {
    const findings: Findings[] = [];
    for (const on of ["base", "head"] as const) {
      const { stdout } = await context.runTool({ tool: "scan", on, args: ["--json"] });
      findings.push(JSON.parse(stdout) as Findings);
    }
    const [before, after] = findings;
    const added = after!.found.filter((one) => !before!.found.includes(one));
    return added.length
      ? { kind: "blocked", reason: `New: ${added.join(", ")}` }
      : { kind: "pass", evidence: [] };
  }),
};
const plugin = {
  ...securityScan,
  definition: { ...securityScan.definition, tools: [scanner] },
};

/* Why: What the orchestrator gives a check of a plugin, on one control plane. */
async function closeout(f: Fixture, signal: AbortSignal, binding = "h".repeat(64)) {
  const { artifacts, results } = f.main;
  const stages = closeoutStages([{ plugin }], {
    store: f.db,
    item: await f.current(),
    repository: f.repository,
    base: BASE,
    head: HEAD,
    signal,
    async assertCurrent() {},
    async reportProgress() {},
    tools(check) {
      const commands = checkCommands(
        {
          store: f.db,
          now: () => f.clock.now(),
          signal,
          async assertCurrent() {},
          async ready() {},
          read: (at) => readRunnerCommand(f.db, { results, artifacts }, at),
          pollMs: 1,
        },
        {
          ...{ itemId: f.item.id, branch: "paws/item", checkId: check.id, binding: check.binding },
          ...{ base: BASE, head: HEAD, policyDigest: check.policyDigest, checkoutExclusions: [] },
        },
      );
      return {
        run: async (tool, request) =>
          stageToolResult(tool.name, await commands.run(stageToolCommand(tool, request))),
        drop: (reason) => commands.drop(reason),
      };
    },
  });
  const check = await stages.resolve(plugin.definition.name, {}, "security");
  if ("hold" in check) throw new Error(check.hold);
  return check.run(
    { base: BASE, head: HEAD, policyDigest: "p", itemId: "security", binding },
    () => ({ state: "skipped" }),
    { changes: async () => [], reviews: () => [] },
  );
}

async function nextCommand(f: Fixture) {
  const command = await waitFor(async () => {
    await f.main.pass();
    f.clock.advance(1);
    const waiting = (await f.commands()).find(({ type }) => type === "checks");
    return waiting?.type === "checks" ? waiting : null;
  });
  return command!;
}

async function answer(f: Fixture, found: string[] | Partial<RunnerResult>) {
  const command = await nextCommand(f);
  const { token } = await f.take(command);
  if (!Array.isArray(found)) {
    await f.submit(command, token, found);
    return command;
  }
  const bytes = Buffer.from(JSON.stringify({ on: command.tool!.stage!.on, found }));
  const output = {
    ...{ id: randomUUID(), path: "scan.out", displayName: "scan.out", attachToIssue: false },
    ...{ mimeType: "application/octet-stream", sizeBytes: bytes.length },
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const at = { runnerId: f.runnerId, runId: command.runId };
  await f.main.artifacts.upload({
    ...at,
    token,
    chunk: { generation: 1, artifact: output, index: 0, data: bytes.toString("base64") },
  });
  await f.main.work.event({
    ...{ ...at, generation: 1, token, sequence: 1 },
    event: { type: "artifact", artifact: output },
  });
  await f.submit(command, token, {
    toolReport: { name: "scan", exitCode: 0, durationMs: 10, output, stderrTail: "" },
  });
  return command;
}

const commandCount = async (f: Fixture) =>
  (await f.db.run((q) => q.one(q.orm.select({ n: count() }).from(q.t.runnerWork))))!.n;

test("the security scan runs both of its commands on the runner, one after the other", async () => {
  const f = await fixture();
  const verdict = closeout(f, new AbortController().signal);
  const first = await answer(f, ["old"]);
  expect(first).toMatchObject({
    itemId: f.item.id,
    repository: { id: f.repository, baseSha: HEAD, mainSha: BASE },
    tool: { name: "scan", args: ["--json"], stage: { on: "base", discardStderr: true } },
  });
  expect((await answer(f, ["old"])).tool?.stage?.on).toBe("head");
  expect(await verdict).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
  expect((await f.current()).currentRunId).toBe(f.run.id);
});

test("a restart finds the command that runs and the results that are there", async () => {
  const f = await fixture();
  const closing = new AbortController();
  const before = closeout(f, closing.signal);
  await answer(f, []);
  await nextCommand(f);
  closing.abort(new Error("Paws stops."));
  expect(await before).toMatchObject({ kind: "blocked" });
  const after = closeout(f, new AbortController().signal);
  await answer(f, []);
  expect(await after).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
  expect(await closeout(f, new AbortController().signal)).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
});

test("a check that was held back asks the runner again, and so does another commit or policy", async () => {
  const f = await fixture();
  const held = closeout(f, new AbortController().signal);
  await answer(f, []);
  await answer(f, ["secret"]);
  expect(await held).toEqual({ kind: "blocked", reason: "New: secret" });
  const again = closeout(f, new AbortController().signal);
  await answer(f, []);
  await answer(f, []);
  expect(await again).toMatchObject({ kind: "pass" });
  const other = closeout(f, new AbortController().signal, "i".repeat(64));
  await answer(f, []);
  await answer(f, []);
  expect(await other).toMatchObject({ kind: "pass" });
  expect(await commandCount(f)).toBe(6);
});

test("what went wrong on the runner is said in Paws' own words", async () => {
  const f = await fixture();
  const marker = "ghp_secret";
  const failed = closeout(f, new AbortController().signal);
  await answer(f, { errorMessage: `Checksum of ${marker} differs` });
  expect(await failed).toEqual({
    kind: "blocked",
    reason: "The check tool checksum did not match.",
  });
  const cut = closeout(f, new AbortController().signal);
  await answer(f, { timedOut: true });
  expect(await cut).toEqual({ kind: "blocked", reason: "The isolated check tool timed out." });
  const lost = closeout(f, new AbortController().signal);
  await answer(f, { errorMessage: `It printed ${marker}` });
  expect(JSON.stringify(await lost)).not.toContain(marker);
});

test("a check of a plugin runs only on the work's own awake VM", async () => {
  const f = await fixture();
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "asleep" }));
  const verdict = closeout(f, new AbortController().signal);
  await waitFor(() => f.main.pass());
  expect(await verdict).toEqual({ kind: "blocked", reason: DEDICATED_CHECK_RUNNER_REQUIRED });
  expect(await commandCount(f)).toBe(0);
});

test("a check that asks something else at the same place is held back", async () => {
  const f = await fixture();
  const commands = () =>
    checkCommands(
      {
        ...{ store: f.db, now: () => f.clock.now(), pollMs: 1 },
        async assertCurrent() {},
        async ready() {},
        read: async () => Promise.reject(new Error("Nothing to read.")),
        signal: AbortSignal.timeout(20),
      },
      {
        ...{ itemId: f.item.id, branch: "paws/item", checkId: "look", binding: "h" },
        ...{ base: BASE, head: HEAD, policyDigest: "p", checkoutExclusions: [] },
      },
    );
  const ask = (args: string[]) =>
    commands().run(stageToolCommand(scanner, { tool: "scan", on: "head", args }));
  await expect(ask(["--one"])).rejects.toThrow();
  await expect(ask(["--two"])).rejects.toThrow(StageToolBlocked);
});

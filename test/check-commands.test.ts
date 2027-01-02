import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { count } from "drizzle-orm";
import { CloseoutWaiting } from "../src/core";
import {
  DEDICATED_CHECK_RUNNER_REQUIRED,
  isOpenExecution,
  keepVerifyReceiptSteps,
  recordItemCandidate,
  verifyReceiptSteps,
} from "../src/db";
import { readRunnerCommand } from "../src/executions";
import {
  askFailedChecksAgainSteps,
  checkCommands,
  type CheckCommands,
} from "../src/loop/check-commands";
import { stageBrowserPages } from "../src/loop/stage-browser";
import { StageToolBlocked, stageToolCommand, stageToolResult } from "../src/loop/stage-tool";
import { closeoutStages, type CheckIdentity } from "../src/loop/verify-stages";
import type { StageNeed, StagePlugin, StageTool } from "../src/plugins";
import type { RunnerResult } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { stage } from "./stage-fixture";
import { waitFor } from "./wait-for";
import { BASE, download, HEAD, NEXT_HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Findings = { on: string; found: string[] };

const scanner: StageTool = {
  ...{ name: "scan", version: "1.0.0", downloads: { x64: download, arm64: download } },
  discardStderr: true,
};
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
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
async function evaluate(f: Fixture, binding = "h".repeat(64), of: StagePlugin<StageNeed> = plugin) {
  const { artifacts, results } = f.main;
  let asked: CheckCommands | undefined;
  const ask = (check: CheckIdentity) =>
    (asked ??= checkCommands(
      {
        store: f.db,
        now: () => f.clock.now(),
        async assertCurrent() {},
        async ready() {},
        read: (at) => readRunnerCommand(f.db, { results, artifacts }, at),
      },
      {
        ...{ itemId: f.item.id, branch: "paws/item", checkId: check.id, binding: check.binding },
        ...{ base: BASE, head: HEAD, policyDigest: check.policyDigest, checkoutExclusions: [] },
      },
    ));
  const stages = closeoutStages([{ plugin: of }], {
    store: f.db,
    item: await f.current(),
    repository: f.repository,
    base: BASE,
    head: HEAD,
    async assertCurrent() {},
    async reportProgress() {},
    pages: (_config, check) =>
      stageBrowserPages(
        { command: "bun start", port: 3000 },
        ["/"],
        { base: BASE, head: HEAD },
        ask(check).run,
      ),
    tools(check) {
      const commands = ask(check);
      return {
        run: async (tool, request) =>
          stageToolResult(tool.name, await commands.run(stageToolCommand(tool, request))),
        drop: (reason) => commands.drop(reason),
      };
    },
  });
  const check = await stages.resolve(of.definition.name, {}, "security");
  if ("hold" in check) throw new Error(check.hold);
  return check.run(
    { base: BASE, head: HEAD, policyDigest: "p", itemId: "security", binding },
    () => ({ state: "skipped" }),
    { changes: async () => [], reviews: () => [] },
  );
}

/* Why: Closeout starts over when what it waits for ended, as its own job does. */
async function closeout(f: Fixture, binding?: string, of?: StagePlugin<StageNeed>) {
  for (;;)
    try {
      return await evaluate(f, binding, of);
    } catch (error) {
      if (!(error instanceof CloseoutWaiting)) throw error;
      const [id] = error.executions;
      await waitFor(async () => !isOpenExecution((await f.read(id!)).state));
    }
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

async function answer(f: Fixture, found: unknown[] | Partial<RunnerResult>) {
  const command = await nextCommand(f);
  const { token } = await f.take(command);
  if (!Array.isArray(found)) {
    await f.submit(command, token, found);
    return command;
  }
  const [name, said] = command.browser
    ? ["browser", found]
    : ["scan", { on: command.tool!.stage!.on, found }];
  const bytes = Buffer.from(JSON.stringify(said));
  const path = `${name}.out`;
  const output = {
    ...{ id: randomUUID(), path, displayName: path, attachToIssue: false },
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
    toolReport: { name, exitCode: 0, durationMs: 10, output, stderrTail: "" },
  });
  return command;
}

const commandCount = async (f: Fixture) =>
  (await f.db.run((q) => q.one(q.orm.select({ n: count() }).from(q.t.runnerWork))))!.n;

test("the security scan runs both of its commands on the runner, one after the other", async () => {
  const f = await fixture();
  const verdict = closeout(f);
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
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  await answer(f, []);
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  await nextCommand(f);
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  const after = closeout(f);
  await answer(f, []);
  expect(await after).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
  expect(await closeout(f)).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
});

test("a check that was held back asks the runner again, and so does another commit or policy", async () => {
  const f = await fixture();
  const held = closeout(f);
  await answer(f, []);
  await answer(f, ["secret"]);
  expect(await held).toEqual({ kind: "blocked", reason: "New: secret" });
  const again = closeout(f);
  await answer(f, []);
  await answer(f, []);
  expect(await again).toMatchObject({ kind: "pass" });
  const other = closeout(f, "i".repeat(64));
  await answer(f, []);
  await answer(f, []);
  expect(await other).toMatchObject({ kind: "pass" });
  expect(await commandCount(f)).toBe(6);
});

test.each([
  ["a question that Paws can't show", { kind: "needs_approval", question: "\n", show: [] }],
  ["a result without its reason", { kind: "fail", code: " " }],
] as const)("%s has the check ask the runner again", async (_name, came) => {
  const f = await fixture();
  const odd: StagePlugin<StageNeed> = {
    ...plugin,
    async run(input, context) {
      const verdict = await plugin.run(input, context);
      return verdict.kind === "blocked" ? (came as unknown as typeof verdict) : verdict;
    },
  };
  const refused = closeout(f, undefined, odd).then(
    () => false,
    () => true,
  );
  await answer(f, []);
  await answer(f, ["secret"]);
  expect(await refused).toBe(true);
  const again = closeout(f, undefined, odd);
  await answer(f, []);
  await answer(f, []);
  expect(await again).toMatchObject({ kind: "pass" });
});

test("a new commit ends the command of the old one, and its late result counts for nothing", async () => {
  const f = await fixture();
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  const old = await nextCommand(f);
  const { token } = await f.take(old);
  const recordedAt = f.clock.now();
  const candidate = { itemId: f.item.id, sha: NEXT_HEAD, branch: "paws/item", recordedAt };
  await recordItemCandidate(f.db, candidate);
  const { executionId } = (await f.db.run((q) => q.one(q.orm.select().from(q.t.workExecution))))!;
  expect(await f.read(executionId)).toMatchObject({ state: "cancelled" });
  await f.submit(old, token).catch(() => null);
  expect(await f.read(executionId)).toMatchObject({ state: "cancelled", result: null });
});

test("the result that came while Paws was down is there at the next start", async () => {
  const f = await fixture();
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  await answer(f, []);
  await expect(evaluate(f)).rejects.toThrow(CloseoutWaiting);
  await answer(f, []);
  expect(await evaluate(f)).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
});

test("what went wrong on the runner is said in Paws' own words", async () => {
  const f = await fixture();
  const marker = "ghp_secret";
  const failed = closeout(f);
  await answer(f, {
    errorMessage: `Run failed during checks: ${marker} does not match its checksum and was not run.`,
    toolFailure: "checksum",
  });
  expect(await failed).toEqual({
    kind: "blocked",
    reason: "The check tool checksum did not match.",
  });
  const cut = closeout(f);
  await answer(f, { timedOut: true });
  expect(await cut).toEqual({ kind: "blocked", reason: "The isolated check tool timed out." });
  const lost = closeout(f);
  await answer(f, { errorMessage: `It printed ${marker}` });
  expect(JSON.stringify(await lost)).not.toContain(marker);
});

test("a check of a plugin runs only on the work's own VM, and not at all when none can be made", async () => {
  const f = await fixture();
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  const verdict = closeout(f);
  await waitFor(() => f.main.pass());
  expect(await verdict).toEqual({ kind: "blocked", reason: DEDICATED_CHECK_RUNNER_REQUIRED });
  expect(await commandCount(f)).toBe(0);
});

test("another try after a failed check asks the runner again instead of reading the old answers", async () => {
  const f = await fixture();
  const verdict = closeout(f);
  await answer(f, []);
  await answer(f, ["new"]);
  expect(await verdict).toEqual({ kind: "blocked", reason: "New: new" });
  const key = JSON.stringify({ itemId: "security" });
  const again = (kind: string) =>
    f.db.transaction(function* (q) {
      const binding = "h".repeat(64);
      yield* keepVerifyReceiptSteps(q, f.item.id, binding, { key, verdict: { kind } }, 1);
      yield* askFailedChecksAgainSteps(q, f.item.id, f.clock.now());
      return yield* verifyReceiptSteps(q, f.item.id, binding);
    });
  expect(await again("fail")).toBeNull();
  const retried = closeout(f);
  await answer(f, []);
  await answer(f, []);
  expect(await retried).toEqual({ kind: "pass", evidence: [] });

  expect(await again("pass")).toMatchObject({ verdict: { kind: "pass" } });
  expect(await closeout(f)).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(4);
});

test.each([
  ["a failed check", { kind: "fail", code: "The test shop timed out" }],
  [
    "a check that sent the work back",
    {
      kind: "send_back",
      findings: [{ severity: "P2", location: "scan", explanation: "New", evidence: "one" }],
      evidence: [],
    },
  ],
] as const)("%s keeps its answers until a person asks for another try", async (_name, verdict) => {
  const f = await fixture();
  const other = await f.addItem("other", await f.addRunner("other"));
  const once = stage(["runTool"], async (_, context) => {
    const { stdout } = await context.runTool({ tool: "scan", on: "head", args: ["--json"] });
    return (JSON.parse(stdout) as Findings).found.length ? verdict : { kind: "pass", evidence: [] };
  });
  const check = { ...once, definition: plugin.definition };
  const first = closeout(f, undefined, check);
  await answer(f, ["new"]);
  expect((await first).kind).toBe(verdict.kind);
  expect((await closeout(f, undefined, check)).kind).toBe(verdict.kind);
  expect(await commandCount(f)).toBe(1);

  const binding = "h".repeat(64);
  const receipt = { key: JSON.stringify({ itemId: "security" }), verdict };
  await f.db.transaction(function* (q) {
    for (const { id } of [f.item, other.item])
      yield* keepVerifyReceiptSteps(q, id, binding, receipt, 1);
    yield* askFailedChecksAgainSteps(q, f.item.id, f.clock.now());
  });
  const kept = (id: string) => f.db.run((q) => verifyReceiptSteps(q, id, binding));
  expect(await kept(f.item.id)).toBeNull();
  expect(await kept(other.item.id)).toMatchObject({ verdict: { kind: verdict.kind } });
  const again = closeout(f, undefined, check);
  await answer(f, []);
  expect(await again).toEqual({ kind: "pass", evidence: [] });
  expect(await commandCount(f)).toBe(2);
});

test("a check that asks something else at the same place is held back", async () => {
  const f = await fixture();
  const commands = () =>
    checkCommands(
      {
        ...{ store: f.db, now: () => f.clock.now() },
        async assertCurrent() {},
        async ready() {},
        read: async () => Promise.reject(new Error("Nothing to read.")),
      },
      {
        ...{ itemId: f.item.id, branch: "paws/item", checkId: "look", binding: "h" },
        ...{ base: BASE, head: HEAD, policyDigest: "p", checkoutExclusions: [] },
      },
    );
  const ask = (args: string[]) =>
    commands().run(stageToolCommand(scanner, { tool: "scan", on: "head", args }));
  await expect(ask(["--one"])).rejects.toThrow(CloseoutWaiting);
  await expect(ask(["--two"])).rejects.toThrow(StageToolBlocked);
});

test("a page check visits one page after the other on the same runner, also after a restart", async () => {
  const f = await fixture();
  const looks = stage(["launchTrustedCandidate", "visitPages"], async (_, context) => {
    const titles = [];
    for (const on of ["base", "head"] as const) {
      const handle = await context.launchTrustedCandidate(on);
      const [page] = await context.visitPages({
        ...{ handle, paths: ["/"], script: "1", viewport: { width: 800, height: 600 } },
      });
      titles.push(page!.result);
    }
    return titles[0] === titles[1]
      ? { kind: "pass", evidence: [] }
      : { kind: "fail", code: `From ${titles.join(" to ")}` };
  });
  const seen = (result: string) => [
    { path: "/", status: 200, result, screenshotBase64: PNG, browser: "Chrome 1" },
  ];
  await expect(evaluate(f, undefined, looks)).rejects.toThrow(CloseoutWaiting);
  const base = await answer(f, seen("Shop"));
  expect(base.browser).toMatchObject({ on: "base", head: BASE, paths: ["/"] });
  await expect(evaluate(f, undefined, looks)).rejects.toThrow(CloseoutWaiting);
  await expect(evaluate(f, undefined, looks)).rejects.toThrow(CloseoutWaiting);
  const head = await answer(f, seen("Sale"));
  expect(head).toMatchObject({ runnerId: base.runnerId, browser: { on: "head", head: HEAD } });
  expect(await evaluate(f, undefined, looks)).toEqual({ kind: "fail", code: "From Shop to Sale" });
  expect(await commandCount(f)).toBe(2);
});

import { TEST_AGENTS } from "./agent-facts";
import {
  postedTexts,
  askedQuestions,
  attachTestWork,
  TEST_WORKSPACE,
  type TestIssue,
} from "./start-work";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { reviewRequirements } from "../src/closeout-spec";
import {
  FakeClock,
  JOB_KIND,
  MAX_STARTUP_RETRIES,
  MAX_TRANSIENT_RETRIES,
  normalizeFailure,
  systemClock,
} from "../src/core";
import {
  JobLoop,
  applyWorkItemEvent,
  OutboxDispatcher,
  listCloseoutRecoveries,
  pruneFinishedJobsSteps,
  latestItemIssueVmSteps,
  listItemHolds,
  listJobs,
  listOutbox,
  listStartupPausesSteps,
  listWorkItems,
  lockStartupPauseSteps,
  postgresDb,
  saveStartupPauseSteps,
  type Db,
  type StartupPause,
} from "../src/db";
import { NoRunnerError } from "../src/executions";
import { setIssueVmStateSteps } from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { startupPauseLine } from "../src/intake";
import { RemotePreparationTimeout } from "../src/runner-backend";
import { rejectedResult } from "./commit-rejection";
import { emptyReview, repoLayout, stateOfPg, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { workspaceAdmission, workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";
import { insertTestVmSteps, placeTestVmSteps, seedTestAccounts } from "./issue-vm-place";
import { seed as seedRows } from "./pglite-fixtures";
import { seedWork } from "./runner-rows";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

test("a policy read that times out in git retries with backoff and asks no question", async () => {
  const result = await runPreflight({
    policy: "origin/main is unavailable: spawnSync git ETIMEDOUT",
    times: 2,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1, 2]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a mirror refresh that GitHub answers with a 503 before Closeout retries and asks no question", async () => {
  const result = await runPreflight({ mirror: 503, times: 1 });
  expect(result.state, result.detail).toBe("running");
  expect(result.implemented, result.detail).toBe(true);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a remote preparation that times out retries with backoff and asks no question", async () => {
  const result = await runPreflight({ preparation: true, times: 2 });
  expect(result.state, result.detail).toBe("running");
  expect(result.implemented, result.detail).toBe(true);
  expect(result.retries, result.detail).toEqual([1, 2]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a remote preparation that keeps timing out asks once, naming preparation, after its retries", async () => {
  const result = await runPreflight({ preparation: true, times: Infinity });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.questions, result.detail).toHaveLength(1);
  const [question] = result.questions;
  expect(question).toStartWith("Agent preparation needs your help.");
  expect(question).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: implementer preparation failed: Remote agent preparation timed out`,
  );
  expect(question).not.toContain("Closeout");
  expect(question).not.toContain("Base: .");
  expect(result.causes, result.detail).toEqual(["preparation_failed"]);
}, 90_000);

const MINUTE = 60_000;

for (const queued of [false, true])
  test(`an issue VM whose preparation keeps failing ${queued ? "before" : "after"} the work is assigned is replaced, and the work goes on without a question`, async () => {
    const result = await runPreflight({ preparation: true, times: 4, queued, vm: {} });
    expect(result.state, result.detail).toBe("running");
    expect(result.implemented, result.detail).toBe(true);
    expect(result.failures, result.detail).toEqual([]);
    expect(result.questions, result.detail).toEqual([]);
    expect(result.vms.map((vm) => vm.state)).toEqual(["deleted", "awake"]);
    expect(result.replacements[0]).toEqual({ replacedVm: result.vms[0]!.id, retry: 0 });
    const line = `issue_vm_recycled vm=${result.vms[0]!.id} item=\\S+ reason=prepare`;
    expect(result.recycled.join("\n")).toMatch(new RegExp(`^${line}$`));
  }, 90_000);

test("a second issue VM whose preparation keeps failing asks once and is kept, also after finished jobs are pruned", async () => {
  const pruned = { prune: true };
  const result = await runPreflight({
    preparation: true,
    times: Infinity,
    queued: true,
    vm: pruned,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.vms.map((vm) => vm.state)).toEqual(["deleted", "awake"]);
  expect(result.recycled).toHaveLength(1);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain("and already replaced the VM once");
}, 90_000);

for (const [label, fault, states] of [
  ["a VM host's VM", { preparation: true, queued: true, vm: { provider: "host" } }, ["awake"]],
  ["a personal runner", { preparation: true, queued: true }, []],
  [
    "a VM that no failed command reached",
    { preparation: failedInsert("40P01"), vm: {} },
    ["awake"],
  ],
] as const)
  test(`${label} is kept, and the failing preparation asks`, async () => {
    const result = await runPreflight({ ...fault, times: Infinity });
    expect(result.state, result.detail).toBe("awaiting_input");
    expect(result.retries, result.detail).toEqual([1, 2, 3]);
    expect(result.vms.map((vm) => vm.state)).toEqual([...states]);
    expect(result.recycled).toEqual([]);
    expect(result.questions, result.detail).toHaveLength(1);
    expect(result.questions[0]).not.toContain("replaced");
  }, 90_000);

test("an issue VM with unsettled work of an earlier try is replaced once that work ends, without a question", async () => {
  const result = await runPreflight({ preparation: true, times: 8, vm: { workEndsAtFailure: 8 } });
  expect(result.state, result.detail).toBe("running");
  expect(result.retries, result.detail).toEqual([1, 2, 3, 4, 5, 5, 5]);
  expect(result.vms.map((vm) => vm.state)).toEqual(["deleted", "awake"]);
  expect(result.recycled).toHaveLength(1);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

for (const successor of [false, true])
  test(`an issue VM that ${successor ? "already has a successor" : "is being deleted"} when its failure arrives leads to no question and no second replacement`, async () => {
    const vm = { goneAtFailure: 4, successor };
    const result = await runPreflight({ preparation: true, times: 4, vm });
    expect(result.state, result.detail).toBe("running");
    expect(result.vms.map((row) => row.state)).toEqual(["deleted", "awake"]);
    expect(result.replacements[0]).toEqual({ replacedVm: result.vms[0]!.id, retry: 0 });
    expect(result.recycled).toEqual([]);
    expect(result.questions, result.detail).toEqual([]);
  }, 90_000);

test("a Stop while the preparation fails for the last time replaces no VM", async () => {
  const result = await runPreflight({
    preparation: true,
    times: Infinity,
    vm: { stopAtFailure: 4 },
    until: async (db) => (await listWorkItems(db)).some((item) => item.cancelRequested),
  });
  expect(result.vms.map((vm) => vm.state)).toEqual(["awake"]);
  expect(result.recycled).toEqual([]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

const INSTALL_FAILED =
  "Paws could not install the runtime xcodegen@2.49.0: mise ERROR no precompiled binary for linux";

test("a remote run whose tool install fails before the first tool call retries, then asks", async () => {
  const result = await runPreflight({ startup: {}, times: Infinity });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.questions, result.detail).toHaveLength(1);
  const [question] = result.questions;
  expect(question).toStartWith("Agent preparation needs your help.");
  expect(question).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: ${INSTALL_FAILED}`,
  );
}, 90_000);

test("a startup failure that succeeds on the second try runs the turn", async () => {
  const result = await runPreflight({ startup: {}, times: 1 });
  expect(result.state, result.detail).toBe("running");
  expect(result.implemented, result.detail).toBe(true);
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

for (const [label, startup, named] of [
  [
    "a thrown ACP error",
    { error: () => new Error("ACP child did not exit; refusing another prompt") },
    "ACP child did not exit",
  ],
  [
    "a launch error before the turn",
    { atLaunch: true, error: () => new Error("agent binary missing") },
    "agent binary missing",
  ],
] as const)
  test(`${label} before the first tool call takes the startup retries, then asks`, async () => {
    const result = await runPreflight({ startup, times: Infinity });
    expect(result.state, result.detail).toBe("awaiting_input");
    expect(result.retries, result.detail).toEqual([1, 2, 3]);
    expect(result.questions.join("\n")).toContain(
      `couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: ${named}`,
    );
  }, 90_000);

test("a third item's startup failure in a repository pauses it", async () => {
  const result = await runPreflight({
    startup: {},
    times: Infinity,
    pause: seeded({
      failures: ["x1", "x2"].map((itemId) => ({
        itemId,
        signature: normalizeFailure(INSTALL_FAILED),
        at: Date.now(),
      })),
    }),
    until: async (db) => (await db.run((q) => listStartupPausesSteps(q))).length > 0,
  });
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.pauses).toEqual([
    expect.objectContaining({ repository: "acme/widgets", line: startupPauseLine(INSTALL_FAILED) }),
  ]);
}, 90_000);

function seeded(row: Partial<StartupPause>) {
  return (db: Db) =>
    db.transaction(function* (q) {
      const pause = yield* lockStartupPauseSteps(q, "acme/widgets");
      yield* saveStartupPauseSteps(q, { ...pause, ...row });
    });
}

function paused(probeAt: number) {
  return seeded({ line: startupPauseLine(INSTALL_FAILED), since: 0, probeAt });
}

test("a start in a paused repository goes back to the queue with the paused hold", async () => {
  const result = await runPreflight({
    startup: {},
    times: Infinity,
    pause: paused(Date.now() + 60 * 60_000),
    until: async (db) => {
      await workspaceDispatchPg(db, { now: Date.now() });
      return (await listItemHolds(db)).some((hold) => hold.reason === "paused");
    },
  });
  expect(result.state, result.detail).toBe("queued");
  expect(result.holds).toEqual([
    expect.objectContaining({ reason: "paused", blockers: [startupPauseLine(INSTALL_FAILED)] }),
  ]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a probe's first tool call lifts its repository's pause", async () => {
  const result = await runPreflight({
    startup: { afterToolCall: true },
    times: Infinity,
    pause: paused(0),
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.pauses).toEqual([]);
}, 90_000);

test("an identity rejection of the agent's commit with no tool call is not a startup failure", async () => {
  const result = await runPreflight({
    startup: { result: rejectedResult("author", "a".repeat(40)) },
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions.join("\n")).not.toContain("couldn't start the agent");
}, 90_000);

test("a run that fails after its first tool call still fails the item", async () => {
  const result = await runPreflight({ startup: { afterToolCall: true }, times: Infinity });
  expect(result.state, result.detail).toBe("failed");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a signed-out agent account before the first tool call asks at once", async () => {
  const result = await runPreflight({
    startup: {
      error: () =>
        new NoRunnerError("claude", [{ runnerId: "goldbox", code: "not_signed_in" }], ["Zzyzx"]),
    },
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain("Waiting won't change this.");
}, 90_000);

test("a policy that does not parse still asks for Closeout help right away", async () => {
  const result = await runPreflight({
    policy: ".agents/closeout.yaml: invalid YAML",
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toStartWith("Closeout needs your help.");
  expect(result.questions[0]).toContain("Closeout: blocked\n.agents/closeout.yaml: invalid YAML");
  expect(result.causes, result.detail).toEqual([null]);
}, 90_000);

for (const scope of ["paths: [src/**]", "minChangedLines: 100"] as const) {
  test(`a conditional review (${scope}) does not probe an unavailable reviewer before implementation`, async () => {
    const result = await runPreflight({
      preparation: true,
      times: 0,
      scope,
      unavailableReviewer: true,
    });
    expect(result.state, result.detail).toBe("running");
    expect(result.implemented, result.detail).toBe(true);
    expect(result.preparations).toEqual([]);
    expect(result.questions, result.detail).toEqual([]);
  }, 90_000);
}

test("an unconditional review still requires its reviewer to prepare", async () => {
  const result = await runPreflight({ preparation: true, times: 0, unavailableReviewer: true });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.implemented, result.detail).toBe(false);
  expect(result.preparations.map((input) => input.role)).toEqual(["implementer", "reviewer"]);
  expect(result.questions.join("\n")).toContain("reviewer preparation failed");
}, 90_000);

test("a reviewer that isn't installed asks before the work starts and is named", async () => {
  const result = await runPreflight({
    preparation: true,
    times: 0,
    installed: ["claude"],
    until: async (db) => (await askedQuestions(db)).length > 0,
  });
  expect(result.state, result.detail).toBe("queued");
  expect(result.implemented, result.detail).toBe(false);
  expect(result.preparations).toEqual([]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain(
    "names Codex as the reviewer, and that agent isn't installed",
  );
}, 90_000);

function failedInsert(code: string, constraint?: string): () => Error {
  return () =>
    new Error(
      'Failed query: insert into "runner_command_account" ("command_id") values ($1)\nparams: 01a26762',
      { cause: Object.assign(new Error("database error"), { code, constraint }) },
    );
}

test("a deadlock while preparing retries the job and asks nothing", async () => {
  const result = await runPreflight({ preparation: failedInsert("40P01"), times: 2 });
  expect(result.state, result.detail).toBe("running");
  expect(result.implemented, result.detail).toBe(true);
  expect(result.retries, result.detail).toEqual([1, 2]);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

test("a deadlock that persists through every retry asks once", async () => {
  const result = await runPreflight({ preparation: failedInsert("40P01"), times: Infinity });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain("pg=40P01");
  expect(result.questions[0]).not.toContain("01a26762");
}, 90_000);

test("a foreign key violation while preparing asks at once and names the constraint", async () => {
  const result = await runPreflight({
    preparation: failedInsert("23503", "runner_command_account_account_fk"),
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain("pg=23503 constraint=runner_command_account_account_fk");
  expect(result.questions[0]).not.toContain("01a26762");
}, 90_000);

function postgresError(fields: Record<string, string>): () => Error {
  return () =>
    Object.assign(new Error("Failed to connect"), { name: "PostgresError", errno: "" }, fields);
}

for (const times of [1, MAX_TRANSIENT_RETRIES + 2])
  test(`a running turn that loses Postgres ${times} times is deferred without spending retries`, async () => {
    const result = await runPreflight({
      startup: {
        afterToolCall: true,
        error: postgresError({ code: "ERR_POSTGRES_CONNECTION_REFUSED" }),
      },
      times,
    });
    expect(result.state, result.detail).toBe("running");
    expect(result.implemented, result.detail).toBe(true);
    expect(result.deferrals, result.detail).toHaveLength(times);
    expect(result.retries, result.detail).toEqual([]);
    expect(result.failures, result.detail).toEqual([]);
    expect(result.questions, result.detail).toEqual([]);
  }, 90_000);

test("a unique violation in a running turn still fails the item with run_error", async () => {
  const result = await runPreflight({
    startup: {
      afterToolCall: true,
      error: postgresError({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" }),
    },
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.deferrals, result.detail).toEqual([]);
  expect(result.failures, result.detail).toEqual(["run_error"]);
}, 90_000);

async function runPreflight(fault: {
  policy?: string;
  mirror?: number;
  preparation?: true | (() => Error);
  startup?: {
    afterToolCall?: boolean;
    atLaunch?: boolean;
    error?: () => Error;
    result?: Pick<RunAgentResult, "errorMessage" | "attribution">;
    failureReason?: "out_of_memory";
  };
  times: number;
  scope?: string;
  unavailableReviewer?: boolean;
  installed?: string[];
  pause?: (db: Db) => Promise<unknown>;
  until?: (db: Db) => Promise<boolean>;
  // Why: Production assigns the work only after the agent is prepared, so the item is still queued until then.
  queued?: boolean;
  vm?: {
    provider?: string;
    workEndsAtFailure?: number;
    stopAtFailure?: number;
    prune?: boolean;
    goneAtFailure?: number;
    successor?: boolean;
  };
}): Promise<{
  vms: { id: string; state: string }[];
  replacements: { replacedVm: string; retry: number }[];
  recycled: string[];
  pauses: StartupPause[];
  holds: Awaited<ReturnType<typeof listItemHolds>>;
  state: string | null;
  implemented: boolean;
  retries: number[];
  deferrals: number[];
  failures: string[];
  questions: string[];
  causes: unknown[];
  detail: string;
  preparations: Array<Pick<RunAgentOptions, "role">>;
}> {
  const layout = await repoLayout("paws-preflight-");
  if (fault.scope) {
    const seed = path.join(layout.root, "seed");
    const policyFile = path.join(seed, ".agents", "closeout.yaml");
    writeFileSync(
      policyFile,
      readFileSync(policyFile, "utf8").replace("    skill:", `    ${fault.scope}\n    skill:`),
    );
    execFileSync("git", ["-C", seed, "add", "."]);
    execFileSync("git", ["-C", seed, "commit", "-m", "scope review"]);
    execFileSync("git", ["-C", seed, "push", "origin", "HEAD:main"], { stdio: "pipe" });
    const requirements = await reviewRequirements(seed);
    expect(requirements.ok).toBe(true);
    if (requirements.ok)
      expect(requirements.items[0]).toMatchObject(
        fault.scope.startsWith("paths") ? { paths: ["src/**"] } : { minChangedLines: 100 },
      );
  }
  const mirror =
    fault.mirror === undefined ? null : await serveMirror(layout, fault.mirror, fault.times);
  const preparations: Array<Pick<RunAgentOptions, "role">> = [];
  const { db: stored, close } = await tempStore();
  const installed = fault.installed?.map((id) => ({
    id,
    label: id,
    version: "1.0.0",
    program: undefined,
  }));
  const db = installed
    ? postgresDb(stored.orm, TEST_AGENTS, undefined, undefined, () => installed)
    : stored;
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-7",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const clock = mirror ? new FakeClock(Date.now()) : systemClock;
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, systemClock);
  let remaining = fault.times;
  let failures = 0;
  const logged: string[] = [];
  const restoreJournal = setJournalSink((line) => logged.push(line));
  let sequence = 0;
  let implemented = false;
  let onStarted = () => {};
  const started = new Promise<void>((resolve) => (onStarted = resolve));
  const orchestrator = attachTestWork({
    clock,
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    issues,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "acme", repo: "widgets", remoteUrl: mirror?.remoteUrl ?? layout.bare }],
    ...(mirror ? { repositoryToken: async () => "acme-token" } : {}),
    retryBaseMs: 10,
    ...(fault.vm ? { issueVm: placeTestVmSteps } : {}),
    async reviewRequirements(...args) {
      if (fault.policy !== undefined && remaining > 0) {
        remaining -= 1;
        return { ok: false, message: fault.policy, unread: true };
      }
      return reviewRequirements(...args);
    },
    ...(fault.preparation || fault.startup || mirror
      ? {
          remoteExecution: {
            dispatchOnAssignment: fault.queued === true,
            agentForItem() {
              return async (options: RunAgentOptions) => {
                if (fault.preparation && options.prepareOnly && remaining > 0) {
                  remaining -= 1;
                  failures += 1;
                  if (fault.vm?.prune)
                    await db.transaction((q) =>
                      pruneFinishedJobsSteps(q, Number.MAX_SAFE_INTEGER, 1_000),
                    );
                  if (failures === 1 && fault.vm?.workEndsAtFailure) await seedVmWork(db);
                  if (failures === fault.vm?.workEndsAtFailure)
                    await seedRows(db, (q) =>
                      q.orm.update(q.t.runnerWork).set({ endedAt: Date.now() }),
                    );
                  if (failures === fault.vm?.stopAtFailure)
                    await seedRows(db, (q) =>
                      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }),
                    );
                  const [item] = await listWorkItems(db);
                  const vm = await db.run((q) => latestItemIssueVmSteps(q, item!.id));
                  if (failures === fault.vm?.goneAtFailure)
                    await db.transaction(function* (q) {
                      const state = fault.vm?.successor ? "deleted" : "deleting";
                      yield* setIssueVmStateSteps(q, { ...vm!, state, now: Date.now() });
                      if (fault.vm?.successor) yield* insertTestVmSteps(q, item!.id);
                    });
                  throw fault.preparation === true
                    ? new RemotePreparationTimeout(vm?.runnerId ?? "own-runner")
                    : fault.preparation();
                }
                if (options.prepareOnly) {
                  preparations.push({ role: options.role });
                  if (fault.unavailableReviewer && options.role === "reviewer")
                    throw new Error("Claude quota exhausted");
                  return await runAgent(options);
                }
                if (fault.startup && !fault.startup.atLaunch && remaining > 0) {
                  remaining -= 1;
                  if (fault.startup.afterToolCall)
                    await options.onEvent?.({
                      type: "session_update",
                      sessionId: "session",
                      update: { sessionUpdate: "tool_call", toolCallId: "read", title: "Read" },
                    });
                  if (fault.startup.error) throw fault.startup.error();
                  return {
                    role: options.role,
                    stopReason: "error",
                    errorMessage: INSTALL_FAILED,
                    ...fault.startup.result,
                    failureReason: fault.startup.failureReason,
                    cancelled: false,
                    timedOut: false,
                    authRequired: false,
                    agentExited: true,
                  };
                }
                if (fault.queued)
                  await applyWorkItemEvent(db, (await listWorkItems(db))[0]!.id, "dispatched");
                implemented = true;
                onStarted();
                return new Promise<never>((_resolve, reject) => {
                  const abort = () => reject(options.signal?.reason ?? new Error("stopped"));
                  if (options.signal?.aborted) abort();
                  options.signal?.addEventListener("abort", abort, { once: true });
                });
              };
            },
          },
        }
      : {}),
    launch(input) {
      if (fault.startup?.atLaunch && input.purpose === "implement" && remaining > 0) {
        remaining -= 1;
        throw fault.startup.error!();
      }
      sequence += 1;
      const script = path.join(layout.root, `preflight-${sequence}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });
  let ticking: Promise<unknown> | undefined;
  try {
    await fault.pause?.(db);
    await orchestrator.startIssue();
    if (fault.vm) {
      await seedTestAccounts(db);
      const [item] = await listWorkItems(db);
      await db.transaction((q) => insertTestVmSteps(q, item!.id, fault.vm!.provider));
    }
    const deadline = Date.now() + 60_000;
    while (
      Date.now() < deadline &&
      !["merge_queue", "merged", "failed", "cancelled", "awaiting_input"].includes(
        (await stateOfPg(db, "ENG-7")) ?? "",
      )
    ) {
      if (await fault.until?.(db)) break;
      if (fault.vm || fault.queued) await orchestrator.reconcileExecution();
      ticking = tickWithRestartsPg(jobs, orchestrator, db);
      const job = await Promise.race([ticking, started]);
      if (implemented) break;
      ticking = undefined;
      if (clock instanceof FakeClock) {
        const held = (await listJobs(db)).find(
          (entry) => entry.queue === JOB_KIND.start && entry.status === "pending",
        );
        if (held && held.runAt > clock.now()) {
          expect(held.runAt - clock.now()).toBe(300_000);
          expect(await stateOfPg(db, "ENG-7")).toBe("queued");
          clock.advance(held.runAt - clock.now());
        }
      }
      if (job === null) {
        await outbox.tick();
        await Bun.sleep(20);
      }
    }
    const drainBy = Date.now() + 10_000;
    while (Date.now() < drainBy && (await listOutbox(db)).some((row) => row.status === "pending")) {
      await outbox.tick();
      await outbox.idle();
      await Bun.sleep(10);
    }
    const items = await listWorkItems(db);
    return {
      state: await stateOfPg(db, "ENG-7"),
      implemented,
      preparations,
      retries: (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.resume)
        .map((job) => (job.payload as { retry?: number }).retry ?? 0)
        .filter((retry) => retry > 0),
      deferrals: (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.resume)
        .map((job) => job.payload as { reason?: string; databaseUnavailableSince?: number })
        .filter((payload) => payload.reason === "transient_failure")
        .map((payload) => payload.databaseUnavailableSince ?? 0),
      failures: (await listOutbox(db))
        .map((row) => /^fail:[^:]+:\d+:(.+)$/.exec(row.idempotencyKey)?.[1])
        .filter((reason): reason is string => reason !== undefined),
      questions: (await askedQuestions(db)).map((question) => question.body),
      causes: (
        await Promise.all((await listWorkItems(db)).map(({ id }) => listCloseoutRecoveries(db, id)))
      )
        .flat()
        .map(({ cause }) => cause),
      vms: await db.run((q) =>
        q.all(
          q.orm
            .select({ id: q.t.issueVm.id, state: q.t.issueVm.state })
            .from(q.t.issueVm)
            .orderBy(q.t.issueVm.createdAt, q.t.issueVm.id),
        ),
      ),
      replacements: (await listJobs(db))
        .map((job) => job.payload as { replacedVm?: string; retry?: number } | null)
        .flatMap((payload) =>
          payload?.replacedVm
            ? [{ replacedVm: payload.replacedVm, retry: payload.retry ?? -1 }]
            : [],
        ),
      recycled: logged.filter((line) => line.startsWith("issue_vm_recycled")),
      pauses: await db.run((q) => listStartupPausesSteps(q)),
      holds: await listItemHolds(db),
      detail: JSON.stringify({
        items: items.map((item) => ({
          key: item.key,
          state: item.state,
        })),
        jobs: (await listJobs(db)).map(
          (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
        ),
        progress: (await postedTexts(db)).map((update) => `${update.kind}: ${update.body}`),
      }),
    };
  } finally {
    restoreJournal();
    await orchestrator.shutdown().catch(() => undefined);
    await ticking?.catch(() => undefined);
    await close();
    mirror?.close();
    await layout.cleanup();
  }
}

async function seedVmWork(db: Db) {
  const [item] = await listWorkItems(db);
  const vm = await db.run((q) => latestItemIssueVmSteps(q, item!.id));
  await seedWork(db, item!.currentRunId!, vm!.runnerId!, {
    workspaceId: TEST_WORKSPACE,
    leaseUntil: Date.now() + 60 * MINUTE,
  });
}

async function serveMirror(
  layout: { root: string; bare: string; pawsRoot: string },
  status: number,
  times: number,
): Promise<{ remoteUrl: string; close: () => void }> {
  execFileSync("git", ["--git-dir", layout.bare, "update-server-info"]);
  execFileSync("git", [
    ...["clone", "--bare", layout.bare],
    path.join(layout.pawsRoot, "repos", "acme", "widgets.git"),
  ]);
  const cert = path.join(layout.root, "cert.pem");
  const key = path.join(layout.root, "key.pem");
  const certificate = Bun.spawnSync(
    [
      ...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
      ...["-keyout", key, "-out", cert, "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1"],
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(certificate.exitCode).toBe(0);
  const server = Bun.spawn(
    [
      process.execPath,
      "-e",
      `let remaining = ${times};
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: Bun.file(${JSON.stringify(cert)}), key: Bun.file(${JSON.stringify(key)}) },
        async fetch(request) {
          const pathname = new URL(request.url).pathname;
          if (pathname.endsWith("/info/refs") && remaining > 0) {
            remaining -= 1;
            return new Response("Unavailable", { status: ${status} });
          }
          const file = Bun.file(${JSON.stringify(layout.bare)} + pathname.replace(/^\\/widgets\\.git/, ""));
          return pathname.includes("..") || !(await file.exists())
            ? new Response(null, { status: 404 })
            : new Response(file);
        },
      });
      console.log(server.port);`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const reader = server.stdout.getReader();
  const port = new TextDecoder().decode((await reader.read()).value).trim();
  reader.releaseLock();
  const priorCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = cert;
  return {
    remoteUrl: `https://127.0.0.1:${port}/widgets.git`,
    close: () => {
      if (priorCa === undefined) delete process.env.GIT_SSL_CAINFO;
      else process.env.GIT_SSL_CAINFO = priorCa;
      server.kill();
    },
  };
}

import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { GitError } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import {
  FakeClock,
  HostDiskFullError,
  JOB_KIND,
  MAX_STARTUP_RETRIES,
  MAX_TRANSIENT_RETRIES,
  RUNNER_CAPACITY_WAIT_MS,
  RecoveryBudgetExhausted,
  ReviewerModelConflict,
  RunnerCapacityWait,
  RunnerSlotsBusyError,
  USAGE_LIMIT_RETRY_MS,
  UserFacingError,
  systemClock,
} from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyLinearCommand,
  getWorkItem,
  listJobs,
  listRuns,
  listWorkItemEventRows,
  listWorkItems,
  syncSteps,
  type Db,
} from "../src/db";
import { HostSupervisor } from "../src/host/supervisor";
import { WakeDetector } from "../src/host/wake";
import {
  LinearRateLimitError,
  LinearHttpError,
  createFakeLinearAccessReads,
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  parseAgentEvent,
} from "../src/linear";
import { createFakeGitHub, type GitHubClient, type GitHubResponse } from "../src/github";
import { HOST_DISK_FULL_THOUGHT, LinearTaskAccess, attachOrchestrator } from "../src/loop";
import { UsageLimitPause } from "../src/runner-backend";
import { and, eq, inArray } from "drizzle-orm";
import { emptyReview, githubClient, repoLayout, stateOfPg, writeOk } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const timeout = () => new DOMException("The operation timed out.", "TimeoutError");
const disconnect = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
const rateLimit = () =>
  new LinearRateLimitError(10, {
    requestsRemaining: 0,
    requestsLimit: null,
    requestsResetMs: null,
    complexityRemaining: null,
    complexityLimit: null,
    complexityResetMs: null,
    complexity: null,
  });

test.each([
  ["a request timeout", timeout],
  ["a dropped connection", disconnect],
])(
  "%s while a run starts is retried and the task still reaches Closeout",
  async (_label, error) => {
    const result = await runWithFault({ error, times: 1 });
    expect(result.state, result.detail).toBe("merge_queue");
    expect(result.errors, result.detail).toEqual([]);
    expect(result.retries, result.detail).toEqual([1]);
    expect(
      result.thoughts.some((body) => body.endsWith("Paws tries again in 1 s.")),
      result.detail,
    ).toBe(true);
    expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
    expect(result.implementations, result.detail).toBe(1);
  },
  90_000,
);

test("a full disk while a run starts retries, and Linear hears it once within the hour", async () => {
  const result = await runWithFault({
    error: () => new HostDiskFullError("/tmp", 0, "fatal: No space left on device"),
    times: 2,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1, 2]);
  expect(
    result.thoughts.filter((body) => body === HOST_DISK_FULL_THOUGHT),
    result.detail,
  ).toEqual([HOST_DISK_FULL_THOUGHT]);
  expect(
    result.thoughts.filter((body) => body.includes("No space left on device")),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a tracker 503 retries without applying run_failed", async () => {
  const result = await runWithFault({
    error: () => new LinearHttpError(503, "", new Headers()),
    times: 1,
    tracker: true,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

const mirrorFetch = (stderr: string) => () =>
  new GitError(
    [
      "--git-dir",
      "/home/acme/.paws/repos/acme/widgets.git",
      "fetch",
      "--prune",
      "https://github.com/acme/widgets.git",
      "+refs/heads/*:refs/remotes/origin/*",
    ],
    128,
    stderr,
  );

test("a mirror fetch that times out once during a run is retried and the run continues", async () => {
  const result = await runWithFault({
    error: mirrorFetch(
      "fatal: unable to access 'https://github.com/acme/widgets.git/': Connection timed out after 300009 milliseconds\n",
    ),
    times: 1,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([1]);
  expect(
    result.thoughts.some((body) => body.includes("Connection timed out")),
    result.detail,
  ).toBe(true);
  expect(result.implementations, result.detail).toBe(1);
}, 90_000);

test("a Linear rate limit while a run starts is waited out without a retry", async () => {
  const result = await runWithFault({ error: rateLimit, times: 1 });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
}, 90_000);

test("an agent usage limit waits for its reset without spending retries or failing the task", async () => {
  const usageLimit = () => new UsageLimitPause("claude", systemClock.now() + 200, null, null);
  const result = await runWithFault({ error: usageLimit, times: MAX_TRANSIENT_RETRIES + 2 });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual(Array(MAX_TRANSIENT_RETRIES + 2).fill(0));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).toContain("deferred");
  expect(result.events, result.detail).not.toContain("lease_expired");
}, 90_000);

test("a usage limit days away is rechecked every 15 minutes and posts one notice", async () => {
  const clock = new FakeClock(Date.now());
  const DAYS = 3 * 24 * 60 * 60_000;
  const result = await runWithFault({
    error: () => new UsageLimitPause("claude", clock.now() + DAYS, clock.now() + DAYS, null),
    times: 3,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.waits.length, result.detail).toBeGreaterThanOrEqual(3);
  for (const wait of result.waits)
    expect(wait.delayMs, result.detail).toBeLessThanOrEqual(USAGE_LIMIT_RETRY_MS);
  expect(
    result.actions.filter((body) => body.includes("usage limit is reached")),
    result.detail,
  ).toHaveLength(1);
  expect(
    result.thoughts.filter((body) => body.includes("usage limit")),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a helper that finds every runner slot busy waits without spending retries or failing the task", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerSlotsBusyError(),
    times: MAX_TRANSIENT_RETRIES + 12,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).toContain("deferred");
}, 90_000);

test("15 placement attempts against a busy runner do not fail the task", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait(["runner-1"]),
    times: 15,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

test("15 helper placements against a busy slot do not fail the task or spend its attempts", async () => {
  const result = await runWithFault({
    error: () => new RunnerSlotsBusyError(),
    times: 15,
    clock: new FakeClock(Date.now()),
    atClassify: true,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

test("a failure before the agent starts that keeps coming back asks after its retries instead of leaving it stuck", async () => {
  const result = await runWithFault({ error: timeout, times: Infinity });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.questions.map((question) => question.body).join("\n")).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: The operation timed out.`,
  );
  expect(result.implementations, result.detail).toBe(0);
  expect(
    result.jobs.filter((job) => job.startsWith(`${JOB_KIND.resume}:pending`)),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a non-transient error while the start is prepared retries, then asks", async () => {
  const result = await runWithFault({
    error: () => new Error("Linear refused the issue start"),
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.questions.map((question) => question.body).join("\n")).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: Linear refused the issue start`,
  );
}, 90_000);

test("a 10-minute retry delay holds no job worker and the task resumes after it", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => Object.assign(timeout(), { retryAfterMs: 10 * 60_000 }),
    times: 1,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.waits, result.detail).toEqual([{ delayMs: 10 * 60_000, runningJobs: 0 }]);
  expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
}, 90_000);

const HOUR_MS = 60 * 60_000;
const busyRunner = () => new RunnerCapacityWait(["runner-1"]);

test("waiting eight hours for a slot on a busy runner keeps the task deferred without failing", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    untilMs: 8 * HOUR_MS,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  // The wait is never counted as a failed attempt.
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).not.toContain("run_failed");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.waits.length, result.detail).toBeGreaterThan(30);
  expect(Math.max(...result.waits.map((wait) => wait.delayMs)), result.detail).toBeLessThanOrEqual(
    4 * 60_000,
  );
  expect(result.capacityWait, result.detail).toEqual({
    since: expect.any(Number),
    attempt: expect.any(Number),
    runnerIds: ["runner-1"],
    online: [],
  });
  expect(result.implementations, result.detail).toBe(0);
}, 90_000);

test("a busy runner wait wrapped by agent preparation keeps the task deferred without asking", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () =>
      new Error(`implementer preparation failed: ${busyRunner().message}`, {
        cause: busyRunner(),
      }),
    times: Infinity,
    clock,
    untilMs: 3 * HOUR_MS,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.states, result.detail).not.toContain("awaiting_input");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.capacityWait, result.detail).toMatchObject({ runnerIds: ["runner-1"] });
}, 90_000);

test("a wait with no runner offered still stops the task after the hour and its retries", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait([]),
    times: Infinity,
    clock,
    // Each transient retry waits its own hour before it counts.
    untilMs: 12 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.elapsedMs, result.detail).toBeGreaterThanOrEqual(
    (MAX_TRANSIENT_RETRIES + 1) * RUNNER_CAPACITY_WAIT_MS,
  );
  expect(result.errors, result.detail).toEqual([
    `Stopped after ${MAX_TRANSIENT_RETRIES} retries. Waiting for a paired runner to come online`,
  ]);
}, 90_000);

test("a wait for a runner that offers the model puts the item back in the queue", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait([], undefined, ["box: claude does not offer m"], true),
    times: Infinity,
    clock,
    untilMs: 12 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("queued");
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.states, result.detail).not.toContain("awaiting_input");
  expect(result.errors, result.detail).toEqual([]);
}, 90_000);

test("a busy runner wait that outlasts the hour, then loses its runners, gets a fresh hour", async () => {
  const clock = new FakeClock(Date.now());
  const start = clock.now();
  const result = await runWithFault({
    error: () => (clock.now() - start < 2 * HOUR_MS ? busyRunner() : new RunnerCapacityWait([])),
    times: Infinity,
    clock,
    untilMs: 2 * HOUR_MS + 30 * 60_000,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  expect(result.capacityWait, result.detail).toMatchObject({ runnerIds: [] });
}, 90_000);

test("a 60 minute wait for a runner slot accrues no awake time and does not bounce", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    untilMs: 60 * 60_000,
  });
  expect(result.awakeMs, result.detail).toBe(0);
  expect(result.waitingMs, result.detail).toBeGreaterThanOrEqual(60 * 60_000);
  expect(result.events, result.detail).not.toContain("lease_expired");
  expect(result.events, result.detail).not.toContain("recovered");
  expect(result.states, result.detail).not.toContain("recovering");
  expect(
    result.runs.filter((run) => run.startsWith("implement:")),
    result.detail,
  ).toHaveLength(1);
}, 90_000);

test("a capacity error after losing the job lease does not leave an active run", async () => {
  const result = await runWithFault({
    error: busyRunner,
    times: 1,
    clock: new FakeClock(Date.now()),
    loseJobLease: true,
  });
  expect(result.runs, result.detail).toEqual(["implement:lost"]);
  expect(result.capacityWait, result.detail).toBeUndefined();
  expect(result.implementations, result.detail).toBe(0);
}, 60_000);

test("Stop while the task waits for a busy runner pauses it", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    stopAtMs: 2 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("paused");
  expect(result.elapsedMs, result.detail).toBeLessThan(2 * HOUR_MS + 5 * 60_000);
  expect(
    result.jobs.filter((job) => job.startsWith(`${JOB_KIND.resume}:pending`)),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("an auth error while the runner's sign-in check passes is retried and the task continues", async () => {
  const result = await runWithFault({ error: () => null, times: 0, authErrors: 1, signedIn: true });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.implementations, result.detail).toBe(2);
  expect(result.signInChecks, result.detail).toEqual(["claude"]);
  expect(result.journal, result.detail).toContain(
    "item ENG-7 retrying auth error: runner goldbox agent claude signed in",
  );
}, 90_000);

test("a fourth auth error within 15 minutes asks instead of retrying", async () => {
  const result = await runWithFault({ error: () => null, times: 0, authErrors: 4, signedIn: true });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.implementations, result.detail).toBe(4);
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.journal.filter((line) => line.includes("retrying auth error"))).toHaveLength(3);
}, 90_000);

type Row = {
  fault: Parameters<typeof runWithFault>[0];
  state: string;
  asks: RegExp | null;
  faults: number | "many";
};
const signedOut =
  "No paired runner can run claude for this issue right now: box: agent not signed in. Check runner availability and usage limits, then retry.";
const errorRows: [string, Row][] = [
  [
    "no commits between main and the branch",
    {
      fault: { error: () => null, times: 0, pullRefusal: "No commits between main and paws/x" },
      ...{ state: "awaiting_input", asks: /has no commits ahead of main/, faults: 1 },
    },
  ],
  [
    "a pull request that already exists",
    {
      fault: { error: () => null, times: 0, pullRefusal: "A pull request already exists for x" },
      ...{ state: "merged", asks: null, faults: 1 },
    },
  ],
  [
    "a reviewer model equal to the implementation model",
    {
      fault: { error: () => new ReviewerModelConflict("gpt-same", []), times: Infinity },
      ...{ state: "awaiting_input", asks: /^ENG-7 was implemented with gpt-same/, faults: 1 },
    },
  ],
  [
    "a model no runner offers",
    {
      fault: {
        error: () => new RunnerCapacityWait([], undefined, ["box: claude does not offer m"], true),
        ...{ times: Infinity, clock: new FakeClock(Date.now()), untilMs: HOUR_MS },
      },
      ...{ state: "queued", asks: null, faults: 1 },
    },
  ],
  [
    "an expired sign-in on every runner",
    {
      fault: { error: () => new UserFacingError(signedOut), times: Infinity, atClassify: true },
      ...{ state: "awaiting_input", asks: /no runner has a signed-in claude account/, faults: 1 },
    },
  ],
  [
    "an expired sign-in during the turn",
    {
      fault: { error: () => null, times: 0, authErrors: Infinity, signedIn: false },
      ...{ state: "awaiting_input", asks: /Claude reported its sign-in is missing/, faults: 0 },
    },
  ],
  [
    "a provider quota window",
    {
      fault: {
        error: () => new UsageLimitPause("claude", systemClock.now() + 200, null, null),
        times: 3,
      },
      ...{ state: "merge_queue", asks: null, faults: 3 },
    },
  ],
  [
    "a spent recovery budget",
    {
      fault: {
        error: () =>
          new RecoveryBudgetExhausted(
            3,
            [
              { where: "runner-1", reason: "Interrupted" },
              { where: "runner-2", reason: "Lost the session" },
              { where: "runner-3", reason: "Crashed" },
            ],
            false,
            new Error("Crashed"),
          ),
        times: Infinity,
      },
      ...{
        state: "awaiting_input",
        asks: /^ENG-7 stopped after 3 attempts\.[\s\S]*3\. runner-3: Crashed[\s\S]*`paws\//,
        faults: 1,
      },
    },
  ],
  [
    "repository access denied",
    {
      fault: {
        error: mirrorFetch(
          "remote: Repository not found.\nfatal: Authentication failed for 'https://github.com/acme/widgets.git/'\n",
        ),
        times: Infinity,
      },
      ...{ state: "awaiting_input", asks: /GitHub refused access to the repository/, faults: 1 },
    },
  ],
];

test.each(errorRows)(
  "%s",
  async (_, row) => {
    const result = await runWithFault(row.fault);
    expect(result.state, result.detail).toBe(row.state);
    expect(result.states, result.detail).not.toContain("failed");
    const asked = result.questions.map((question) => question.body);
    if (row.asks === null) expect(asked, result.detail).toEqual([]);
    else expect(asked, result.detail).toEqual([expect.stringMatching(row.asks)]);
    expect(result.faults, result.detail).toBe(row.faults as number);
  },
  90_000,
);

async function runWithFault(fault: {
  error: () => unknown;
  times: number;
  authErrors?: number;
  signedIn?: boolean;
  tracker?: boolean;
  clock?: FakeClock;
  /** Stops driving the loop once the fake clock has moved this far. */
  untilMs?: number;
  /** Applies Stop once the fake clock has moved this far. */
  stopAtMs?: number;
  loseJobLease?: boolean;
  /** Fails the session helper that classifies the task, before any agent turn. */
  atClassify?: boolean;
  pullRefusal?: string;
}): Promise<{
  faults: number;
  questions: { body: string; options: unknown }[];
  state: string | null;
  states: (string | null)[];
  thoughts: string[];
  actions: string[];
  errors: string[];
  retries: number[];
  runs: string[];
  jobs: string[];
  implementations: number;
  waits: { delayMs: number; runningJobs: number }[];
  events: string[];
  capacityWait: unknown;
  elapsedMs: number;
  awakeMs: number;
  waitingMs: number;
  signInChecks: string[];
  journal: string[];
  detail: string;
}> {
  const layout = await repoLayout("paws-faults-");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-7",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  const access = createFakeLinearAccessReads({
    installation: scope,
    sessions: [{ ...scope, sessionId: "ses_1", issueId: "issue", teamId: "team" }],
    teams: ["team"],
  });
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "issue",
    teamId: "team",
    assigneeId: "pascal",
    delegateId: null,
    stateType: "unstarted",
  });
  const clock = fault.clock ?? systemClock;
  const jobs = new JobLoop(db, clock);
  const host = new HostSupervisor(db, clock, new WakeDetector(clock));
  const outbox = new OutboxDispatcher(db, clock);
  const waits: { delayMs: number; runningJobs: number }[] = [];
  let implementations = 0;
  let sequence = 0;
  let authErrors = fault.authErrors ?? 0;
  const signInChecks: string[] = [];
  const journal: string[] = [];
  let orchestrator: ReturnType<typeof attachOrchestrator>;
  const gate = new LinearTaskAccess(db, {
    access: access.adapter,
    lifecycle,
    oauthClientId: scope.oauthClientId,
    appUserId: scope.appUserId,
    stopSession: () => syncSteps(() => {}),
    interruptSession: (sessionId) => orchestrator.interruptLinearSession(sessionId),
  });
  orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    tracker,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    linearTaskModes: true,
    linearAccess: gate,
    retryBaseMs: 10,
    ...(fault.pullRefusal
      ? { githubForRepository: () => refusingGitHub(layout.bare, fault.pullRefusal!, pulls) }
      : {}),
    placementPollMs: 1_000,
    clock,
    journal: (line) => journal.push(line),
    ...(fault.authErrors
      ? {
          runnerSignIn: async (_runId: string, agent: string) => {
            signInChecks.push(agent);
            return { runner: "goldbox", signedIn: fault.signedIn ?? false };
          },
        }
      : {}),
    launch(input) {
      if (fault.atClassify && input.purpose === "classify" && remaining > 0) {
        remaining -= 1;
        faults += 1;
        throw fault.error();
      }
      sequence += 1;
      if (input.purpose === "implement") implementations += 1;
      const steps: FakeScript["steps"] =
        input.purpose === "classify"
          ? [
              {
                type: "update",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: '{"mode":"code"}' },
                },
              },
              { type: "end" },
            ]
          : input.purpose === "review"
            ? emptyReview().steps
            : input.purpose === "implement" && authErrors-- > 0
              ? [{ type: "auth_error" }]
              : [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }];
      const script = path.join(layout.root, `fault-${sequence}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });
  const startCodeIssue = lifecycle.startCodeIssue;
  let remaining = fault.times;
  let faults = 0;
  const pulls = { posts: 0 };
  let leaseLost = false;
  const states: (string | null)[] = [];
  const listSessionActivities = tracker.listSessionActivities!;
  if (fault.tracker)
    tracker.listSessionActivities = async (...args) => {
      if (fault.tracker && remaining > 0 && (await stateOfPg(db, "ENG-7")) === "running") {
        remaining -= 1;
        throw fault.error();
      }
      return listSessionActivities ? listSessionActivities(...args) : [];
    };
  lifecycle.startCodeIssue = async (input, options) => {
    if (
      !fault.tracker &&
      !fault.atClassify &&
      remaining > 0 &&
      (await stateOfPg(db, "ENG-7")) === "running"
    ) {
      remaining -= 1;
      faults += 1;
      if (fault.loseJobLease) {
        await db.run((q) =>
          q.exec(
            q.orm
              .update(q.t.job)
              .set({ lockedUntil: clock.now() })
              .where(
                and(
                  eq(q.t.job.status, "running"),
                  inArray(q.t.job.queue, [JOB_KIND.start, JOB_KIND.resume]),
                ),
              ),
          ),
        );
        leaseLost = true;
      }
      throw fault.error();
    }
    return startCodeIssue(input, options);
  };
  try {
    const event = parseAgentEvent(
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        ...scope,
        agentSession: {
          id: "ses_1",
          creatorId: "pascal",
          issue: { id: "issue", team: { id: "team" } },
        },
      }),
      "delivery:created",
      Date.now(),
    )!;
    expect(await gate.accept(event)).toBe(true);
    await orchestrator.onLinearEvent(event);
    const deadline = Date.now() + 60_000;
    const startedAt = clock.now();
    let stopped = false;
    while (
      Date.now() < deadline &&
      ![
        ...(fault.pullRefusal && pulls.posts === 0 ? [] : ["merge_queue"]),
        ...["merged", "failed", "cancelled", "paused", "awaiting_input"],
      ].includes((await stateOfPg(db, "ENG-7")) ?? "") &&
      (fault.untilMs === undefined || clock.now() - startedAt < fault.untilMs)
    ) {
      if (leaseLost) break;
      if (!stopped && fault.stopAtMs !== undefined && clock.now() - startedAt >= fault.stopAtMs) {
        const itemId = (await itemOf(db))!.id;
        await applyLinearCommand(db, {
          type: "stop",
          itemId,
          source: "linear",
          requestedAt: clock.now(),
        });
        stopped = true;
      }
      states.push(await stateOfPg(db, "ENG-7"));
      if ((await jobs.tick()) === null) {
        await outbox.tick();
        await outbox.idle();
        const delayed = (await listJobs(db)).find(
          (job) =>
            (job.queue === JOB_KIND.resume || job.queue === JOB_KIND.start) &&
            job.status === "pending" &&
            job.runAt > clock.now(),
        );
        if (fault.clock && delayed) {
          waits.push({
            delayMs: delayed.runAt - clock.now(),
            runningJobs: (await listJobs(db)).filter((job) => job.status === "running").length,
          });
          fault.clock.advance(delayed.runAt - clock.now());
        } else if (delayed) {
          await waitFor(() => clock.now() >= delayed.runAt, { what: `job ${delayed.id} due` });
        } else if (
          fault.clock &&
          fault.untilMs !== undefined &&
          (await nothingScheduled(db, clock))
        ) {
          fault.clock.advance(startedAt + fault.untilMs - clock.now());
        }
      }
      if (fault.clock) await host.tick();
    }
    await waitFor(
      async () => {
        const claimed = await outbox.tick();
        await outbox.idle();
        return claimed.length === 0;
      },
      { timeoutMs: 10_000, what: "outbox drained" },
    );
    const progress = (kind: string) =>
      tracker.progress.filter((update) => update.kind === kind).map((update) => update.body);
    const pendingWait = (await listJobs(db)).find(
      (job) =>
        job.status === "pending" &&
        (job.payload as { capacityWait?: unknown } | null)?.capacityWait !== undefined,
    );
    const item = await itemOf(db);
    const recorded = item ? await getWorkItem(db, item.id) : null;
    return {
      faults: fault.pullRefusal ? pulls.posts : faults,
      questions: tracker.questions.map(({ body, options }) => ({ body, options })),
      events: item
        ? (await listWorkItemEventRows(db, item.id, 10_000)).map((row) => row.event)
        : [],
      capacityWait: (pendingWait?.payload as { capacityWait?: unknown } | undefined)?.capacityWait,
      elapsedMs: clock.now() - startedAt,
      awakeMs: recorded?.awakeMs ?? 0,
      waitingMs: recorded?.waitingMs ?? 0,
      signInChecks,
      journal,
      state: await stateOfPg(db, "ENG-7"),
      states,
      thoughts: progress("thought"),
      actions: progress("action"),
      errors: progress("error"),
      retries: (await listJobs(db))
        .filter(
          (job) =>
            job.queue === JOB_KIND.resume ||
            (job.payload as { capacityWait?: unknown }).capacityWait !== undefined,
        )
        .map((job) => (job.payload as { retry?: number }).retry ?? 0),
      runs: (await listRuns(db)).map((run) => `${run.kind}:${run.status}`),
      jobs: (await listJobs(db)).map((job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`),
      implementations,
      waits,
      detail: JSON.stringify({
        items: (await listWorkItems(db)).map((row) => ({
          linear_identifier: row.linearIdentifier,
          state: row.state,
        })),
        jobs: (await listJobs(db)).map(
          (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
        ),
        progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
      }),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

async function nothingScheduled(db: Db, clock: { now(): number }) {
  return !(await listJobs(db)).some(
    (job) => job.status === "running" || (job.status === "pending" && job.runAt > clock.now()),
  );
}

async function itemOf(db: Db) {
  return (await listWorkItems(db)).find((item) => item.linearIdentifier === "ENG-7");
}

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function refusingGitHub(bare: string, refusal: string, pulls: { posts: number }) {
  const github = createFakeGitHub();
  const client = githubClient(bare, github);
  return {
    appId: "1",
    installationId: "2",
    privateKeyPem: privateKey,
    client: {
      async request(req: Parameters<GitHubClient["request"]>[0]): Promise<GitHubResponse> {
        const [method, route] = [req.method, req.path.split("?")[0]!];
        if (method === "POST" && route.endsWith("/pulls")) {
          pulls.posts += 1;
          if (/already exists/.test(refusal) && github.opened.length === 0)
            await github.open({
              repository: "pmdroid/paws-demo",
              title: "",
              head: "",
              base: "main",
              body: "",
            });
          return { status: 422, body: { errors: [{ message: refusal }] } };
        }
        if (method === "GET" && route.endsWith("/pulls"))
          return { status: 200, body: github.opened.map((_, index) => ({ number: index + 1 })) };
        if (method === "PATCH" && /\/pulls\/1$/.test(route))
          return {
            status: 200,
            body: { number: 1, html_url: "https://github.com/pmdroid/paws-demo/pull/1" },
          };
        return client.request(req);
      },
    },
  };
}

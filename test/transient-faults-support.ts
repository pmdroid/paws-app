import { attachWithScriptedIntake as attachOrchestrator } from "./scripted-intake";
// Shared helpers for the loop end-to-end tests.
import { generateKeyPairSync } from "node:crypto";

import { writeFileSync } from "node:fs";

import path from "node:path";

import { expect } from "bun:test";

import { GitError } from "../src/acp";

import type { FakeScript } from "../src/acp/testing/script";

import {
  FakeClock,
  JOB_KIND,
  ReviewerModelConflict,
  RunnerCapacityWait,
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
  createFakeLinearAccessReads,
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  parseAgentEvent,
} from "../src/linear";

import { createFakeGitHub, type GitHubClient, type GitHubResponse } from "../src/github";

import { LinearTaskAccess } from "../src/loop";

import { UsageLimitPause } from "../src/runner-backend";

import { and, eq, inArray } from "drizzle-orm";

import { emptyReview, githubClient, repoLayout, stateOfPg, writeOk } from "./e2e-harness";

import { workspaceAdmission } from "./fake-workspace";

import { tempStore } from "./pglite";

import { waitFor } from "./wait-for";

export const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

export const timeout = () => new DOMException("The operation timed out.", "TimeoutError");

export const disconnect = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

export const rateLimit = () =>
  new LinearRateLimitError(10, {
    requestsRemaining: 0,
    requestsLimit: null,
    requestsResetMs: null,
    complexityRemaining: null,
    complexityLimit: null,
    complexityResetMs: null,
    complexity: null,
  });

export const mirrorFetch = (stderr: string) => () =>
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

export const HOUR_MS = 60 * 60_000;

export const busyRunner = () => new RunnerCapacityWait(["runner-1"]);

export type Row = {
  fault: Parameters<typeof runWithFault>[0];
  state: string;
  asks: RegExp | null;
  faults: number | "many";
};

export const signedOut =
  "No paired runner can run claude for this issue right now: box: agent not signed in. Check runner availability and usage limits, then retry.";

export const errorRows: [string, Row][] = [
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
    "repository access denied",
    {
      fault: {
        error: mirrorFetch("fatal: access denied"),
        times: Infinity,
      },
      ...{ state: "awaiting_input", asks: /GitHub refused access to the repository/, faults: 1 },
    },
  ],
];

export async function runWithFault(fault: {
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
      if (remaining > 0 && ["queued", "running"].includes((await stateOfPg(db, "ENG-7")) ?? "")) {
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

export async function nothingScheduled(db: Db, clock: { now(): number }) {
  return !(await listJobs(db)).some(
    (job) => job.status === "running" || (job.status === "pending" && job.runAt > clock.now()),
  );
}

export async function itemOf(db: Db) {
  return (await listWorkItems(db)).find((item) => item.linearIdentifier === "ENG-7");
}

export const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export function refusingGitHub(bare: string, refusal: string, pulls: { posts: number }) {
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

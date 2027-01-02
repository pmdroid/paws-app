import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, isNotNull, ne } from "drizzle-orm";
import { agentFailureOf, type AcpEvent } from "../src/acp";
import {
  CommitAttributionRejected,
  FakeClock,
  JOB_KIND,
  rejectedAttribution,
  SavedWorkRewritten,
  WAIT_REASONS,
  type CloseoutHelpCause,
} from "../src/core";
import {
  answeredItemQuestionCommitsSteps,
  claimNextJob,
  enqueueJob,
  FLOW_QUEUE,
  getWorkItem,
  listCiRounds,
  listCloseoutRecoveries,
  listJobs,
  listMergeQueues,
  putWorkspaceUser,
  recordItemPullRequest,
  recordSessionActivitySteps,
  runnerAnswer,
  saveCheckpoint,
  sessionFinishedSteps,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { applyBypasses } from "../src/closeout/bypass";
import type { CommandExec, EvidenceRecord, ResolvedPolicyPresent } from "../src/closeout-spec";
import { COMMIT_LOOKUP_UNREACHABLE } from "../src/closeout-spec/facade";
import { evaluate, PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION } from "../src/closeout-spec/evaluate";
import { openAfter } from "../src/closeout-spec/policy/after";
import type { RepositoryChecksView } from "../src/dashboard";
import { transcriptPreview } from "../src/dashboard/src/client/issue-transcript";
import {
  policyFiles,
  policyFlag,
  policyReason,
} from "../src/dashboard/src/client/repository-policy";
import { askCloseoutHelp, mergeWaitActions, pluginSettings, questionEffects } from "../src/loop";
import {
  NoSessionModel,
  PREPARATION_FAILED,
  rewrittenSummary,
  type CloseoutCause,
} from "../src/loop/closeout-recovery";
import { afterAgentFailure } from "../src/loop/agent-failure";
import { finishOpenedSessions } from "../src/loop/session-done";
import { parkMerge } from "../src/merge";
import type { PullCi } from "../src/merge/readiness";
import type { MergeStep } from "../src/merge/step";
import { definePlugin, type CodeHost } from "../src/plugins";
import { handlePluginSettings } from "../src/settings";
import { fullAgentTranscript } from "../src/runner-transcripts";
import { askSteps, findOpenQuestion, getQuestion } from "../src/questions";
import { ownParts } from "../src/workflows/own-steps";
import { fakeVmProvider } from "./fake-vm-provider";
import { BEFORE_MERGE, withFlow } from "./flow-run";
import { tempHome } from "./helpers";
import { activityFacts } from "./message-keys";
import {
  createFakeMergeQueue,
  failingTest,
  mergeHarnessPg,
  pendingCi,
  type MergeHarnessPg,
} from "./merge/advance-harness";
import { tempStore } from "./pglite";
import { answerPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { closeRepositoryChecks, CONFIG, FILES, opened } from "./repository-checks-fixture";
import { startTestWork, testIssue } from "./start-work";
import { saveTrackerValues, withTrackers } from "./tracker-settings";
import {
  busyRunner,
  HOUR_MS,
  otherTrackerLimit,
  runWithFault,
  signedOut,
} from "./transient-faults-support";
import {
  attributionReturnHandoff,
  FOREIGN_COMMITS_REASON,
  foreignCommitsQuestion,
  KEEP_FOREIGN_COMMITS,
} from "../src/loop/attribution-return";
import { startupFailure } from "../src/loop/session-activity";
import { toolFailure } from "../src/loop/stage-tool";
import { AgentSignInError, RunnerRequestError } from "../src/runner-daemon";
import {
  RunnerGrantExpired,
  RunnerWorkFencedError,
  type RunnerCommand,
  type RunnerResult,
  type RunnerToolFailure,
} from "../src/runner-protocol";
import { classifyAgentFailure } from "../src/runner-placement";
import { openRunnerRuntime } from "../src/runner-runtime";
import { commitRejection } from "./commit-rejection";
import { workRefusal } from "./paws-refusal";
import { acceptedBundles } from "./run-bundle-fake";
import { waitFor } from "./wait-for";

/* Invariant: Each story runs twice, once with Paws' words and once with every word below replaced.
   The facts stay the same, so the decisions have to be the same. */
const OTHER = "Zzyzx";
const MINUTE = 60_000;

type Words = Readonly<{
  changed: boolean;
  host(host: CodeHost): CodeHost;
  /* Why: What a page or a later pass would read back. */
  saved(db: Db): Promise<void>;
}>;
const SAME: Words = { changed: false, host: (host) => host, saved: async () => {} };
const CHANGED: Words = { changed: true, host: (host) => reworded(host), saved: rewordSaved };

/* Why: Only the parts of a host's answer that are words. `reason` is one only in an unknown answer. */
function otherAnswer(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(otherAnswer);
  if (value === null || typeof value !== "object") return value;
  const unknown = "known" in value && value.known === false;
  return Object.fromEntries(
    Object.entries(value).map(([key, part]) => [
      key,
      typeof part === "string" && (key === "message" || (unknown && key === "reason"))
        ? OTHER
        : otherAnswer(part),
    ]),
  );
}

function reworded<T extends object>(host: T): T {
  return new Proxy(host, {
    get(target, key) {
      const part: unknown = Reflect.get(target, key);
      if (typeof part === "function")
        return async (...args: unknown[]) => otherAnswer(await part.apply(target, args));
      return part !== null && typeof part === "object" ? reworded(part) : part;
    },
  });
}

async function rewordSaved(db: Db): Promise<void> {
  await seed(db, (q) => q.orm.update(q.t.waitRecord).set({ line: OTHER }));
  await seed(db, (q) => q.orm.update(q.t.sessionActivity).set({ body: OTHER }));
  await seed(db, (q) =>
    q.orm.update(q.t.question).set({ body: OTHER }).where(ne(q.t.question.body, "")),
  );
  await seed(db, (q) =>
    q.orm.update(q.t.question).set({ context: OTHER }).where(isNotNull(q.t.question.context)),
  );
  await seed(db, (q) => q.orm.update(q.t.closeoutRecovery).set({ summary: OTHER }));
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ title: OTHER }));
  await seed(db, (q) => q.orm.update(q.t.workflowStep).set({ title: OTHER }));
  await seed(db, (q) => q.orm.update(q.t.workflowStepSaid).set({ line: OTHER, detail: OTHER }));
}

/* Why: The lines that the code itself holds: one for each wait, and one for each state of Paws' own steps. */
async function withOtherLines<T>(run: () => Promise<T>): Promise<T> {
  const never = async () => Promise.reject(new Error("Nothing runs here."));
  const steps = Object.values(ownParts({ save: never, start: never }).steps);
  const lines = [
    ...Object.values(WAIT_REASONS),
    ...steps.flatMap((step) => Object.values(step.states ?? {})),
  ].filter((holder) => holder.line !== null);
  const before = lines.map((holder) => holder.line);
  const set = (line: (index: number) => string | null) =>
    lines.forEach((holder, index) => Object.assign(holder, { line: line(index) }));
  set(() => OTHER);
  try {
    return await run();
  } finally {
    set((index) => before[index]!);
  }
}

async function sameDecisions<T>(story: (words: Words) => Promise<T>): Promise<T> {
  const decided = await story(SAME);
  expect(await withOtherLines(() => story(CHANGED))).toEqual(decided);
  return decided;
}

async function lane(words: Words, options: Parameters<typeof mergeHarnessPg>[1] = {}) {
  const h = await mergeHarnessPg(await tempStore(), options);
  h.state.wrapHost = words.host;
  const steps: unknown[] = [];
  const pass = async (id: string) => {
    const step = await h.pass(id);
    steps.push(decision(id, step));
    await park(h, id, step);
    await words.saved(h.db);
    h.clock.advance(1_000);
  };
  const outcome = async (ids: readonly string[]) => ({
    steps,
    merged: h.github.merged.map(({ number }) => ids[number - 1]),
    queue: (await listMergeQueues(h.db)).map(({ itemId }) => itemId),
    resumes: (await listJobs(h.db))
      .filter((job) => job.queue === JOB_KIND.resume)
      .map((job) => (job.payload as { reason: string }).reason),
    items: await Promise.all(
      ids.map(async (id) => ({
        state: (await getWorkItem(h.db, id))!.state,
        asked: (await findOpenQuestion(h.db, `ses-${id}`))?.reason ?? null,
        rounds: (await listCiRounds(h.db, id)).map(({ next, fix, fixLimit }) => [
          next,
          fix,
          fixLimit,
        ]),
      })),
    ),
  });
  return { h, pass, outcome };
}

function decision(id: string, step: MergeStep) {
  if (step.kind !== "wait") return [id, step.kind];
  return [
    id,
    step.kind,
    step.reason,
    step.fact?.code ?? null,
    step.queued ?? false,
    step.ask ?? false,
  ];
}

/* Why: The loop saves the wait with its line, and the next pass and the pages read it. */
async function park(h: MergeHarnessPg, id: string, step: MergeStep): Promise<void> {
  if (step.kind !== "wait") return;
  const queue = `words-${id}`;
  await enqueueJob(h.db, { queue, payload: { itemId: id }, now: h.clock.now() });
  const job = (await claimNextJob(h.db, { queues: [queue], now: h.clock.now() }))!;
  await parkMerge(h.db, job, h.clock.now(), step, mergeWaitActions);
}

test("a merge waits, asks and merges the same with other words", async () => {
  const story = async (words: Words) => {
    const { h, pass, outcome } = await lane(words);
    try {
      const { accepted } = await h.addItem("ENG-1");
      const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
      await flow.publish(accepted);
      const asked = await flow.states();
      await pass("ENG-1");
      await flow.answer("land", "go");
      h.state.ci = pendingCi;
      await pass("ENG-1");
      h.state.ci = () => undefined;
      h.state.reviews.set(1, "UNREADABLE");
      await pass("ENG-1");
      h.state.reviews.set(1, "REVIEW_REQUIRED");
      await pass("ENG-1");
      h.state.reviews.delete(1);
      await pass("ENG-1");
      return { ...(await outcome(["ENG-1"])), flow: [asked, await flow.states()] };
    } finally {
      await h.cleanup();
    }
  };
  expect(await sameDecisions(story)).toMatchObject({
    steps: [
      ["ENG-1", "wait", "flow"],
      ["ENG-1", "wait", "ci"],
      ["ENG-1", "wait", "review", null],
      ["ENG-1", "wait", "review", "approval"],
      ["ENG-1", "merged"],
    ].map((step) => expect.arrayContaining(step)),
    merged: ["ENG-1"],
    flow: [{ land: "asking" }, { land: "done" }],
  });
}, 60_000);

test("Paws' merge queue keeps the same order with other words", async () => {
  const ids = ["ENG-1", "ENG-2", "ENG-3"];
  const story = async (words: Words) => {
    const { h, pass, outcome } = await lane(words, { settings: { order: "queue" } });
    try {
      for (const id of ids) await h.addItem(id);
      h.state.ci = pendingCi;
      for (const id of ids) await pass(id);
      const waiting = await outcome(ids);
      h.state.ci = () => undefined;
      for (const id of ["ENG-2", "ENG-1", "ENG-3", "ENG-2", "ENG-3"]) await pass(id);
      return [waiting, await outcome(ids)];
    } finally {
      await h.cleanup();
    }
  };
  expect(await sameDecisions(story)).toMatchObject([
    { queue: ids, merged: [] },
    { queue: [], merged: ids },
  ]);
}, 60_000);

test("the host's merge queue is joined, left and joined again with other words", async () => {
  const story = async (words: Words) => {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({ headOf: () => head() });
    const { h, pass, outcome } = await lane(words, { settings: { order: "queue" }, queue });
    try {
      await h.addItem("ENG-1");
      head = () => h.remoteHead("ENG-1");
      await pass("ENG-1");
      queue.move(1, 1, "AWAITING_CHECKS");
      await pass("ENG-1");
      queue.remove(1, "FAILED_CHECKS");
      await pass("ENG-1");
      await h.requeue("ENG-1", "fixed\n");
      await pass("ENG-1");
      queue.merge(1);
      await pass("ENG-1");
      return { ...(await outcome(["ENG-1"])), entered: queue.enqueued.length };
    } finally {
      await h.cleanup();
    }
  };
  expect(await sameDecisions(story)).toMatchObject({
    steps: [
      ["ENG-1", "wait", "ci", "host_queue"],
      ["ENG-1", "wait", "ci", "host_queue"],
      ["ENG-1", "returned"],
      ["ENG-1", "wait", "ci", "host_queue"],
      ["ENG-1", "merged"],
    ].map((step) => expect.arrayContaining(step)),
    resumes: ["ci"],
    entered: 2,
  });
}, 60_000);

test("a fix round starts, and its limit asks, the same with other words", async () => {
  const story = async (words: Words) => {
    const { h, pass, outcome } = await lane(words);
    try {
      await h.addItem("ENG-1");
      h.state.ciFixAttempts = 1;
      h.state.ci = failingTest;
      await pass("ENG-1");
      await h.requeue("ENG-1", "fix 1\n");
      await pass("ENG-1");
      return await outcome(["ENG-1"]);
    } finally {
      await h.cleanup();
    }
  };
  expect(await sameDecisions(story)).toMatchObject({
    steps: [
      ["ENG-1", "returned"],
      ["ENG-1", "asked"],
    ],
    resumes: ["ci"],
    items: [
      {
        state: "awaiting_input",
        rounds: [
          ["agent", 1, 1],
          ["asked", null, 1],
        ],
      },
    ],
  });
}, 60_000);

test("a session ends at the same moment with other words", async () => {
  const story = async (words: Words) => {
    const store = await tempStore();
    const db = withTrackers(store.db);
    try {
      await saveTrackerValues(db, { sessionDone: "ci_green", sessionQuietMinutes: 10 });
      const item = await startTestWork(db, testIssue("ACME-7"));
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ state: "merge_queue", acceptedHead: "head-1" }),
      );
      const at = 1_000_000;
      const pull = { itemId: item.id, pullNumber: 7, pullUrl: null, openedAt: at };
      await recordItemPullRequest(db, pull);
      const sourceKey = `post:pull-request-opened:${item.id}`;
      await db.transaction((q) =>
        recordSessionActivitySteps(q, {
          ...{ sessionId: item.sessionId!, itemId: item.id, kind: "thought", now: at },
          ...{ body: "Opened https://github.com/acme/app/pull/7.", sourceKey },
          ...activityFacts(sourceKey),
        }),
      );
      await words.saved(db);
      const ended: boolean[] = [];
      for (const state of ["pending", "failed", "green", "green"] as const) {
        await finishOpenedSessions(db, {
          now: () => at + MINUTE,
          readPull: async () => ({ head: "head-1", open: true }),
          readPullCi: async () => {
            const conclusion = { pending: "PENDING", failed: "FAILURE", green: "SUCCESS" }[state];
            const checks = [{ name: "test", conclusion, url: null }];
            const message = words.changed ? OTHER : `CI is ${state}.`;
            return { state, checks, failedChecks: [], message } as PullCi;
          },
        });
        ended.push(await db.run((q) => sessionFinishedSteps(q, item.id)));
        await words.saved(db);
      }
      const posts = await db.run((q) =>
        q.all(
          q.orm
            .select({ kind: q.t.sessionActivity.kind, about: q.t.sessionActivity.about })
            .from(q.t.sessionActivity)
            .where(eq(q.t.sessionActivity.itemId, item.id))
            .orderBy(q.t.sessionActivity.id),
        ),
      );
      return { ended, posts };
    } finally {
      await store.close();
    }
  };
  expect(await sameDecisions(story)).toMatchObject({
    ended: [false, false, true, true],
    posts: [{ about: "opened" }, { kind: "response", about: "ready" }],
  });
}, 60_000);

const CHECKS: ResolvedPolicyPresent = {
  ...{ source: "repo", absent: false, entryPath: ".agents/closeout.yaml", files: [], skills: {} },
  ...{ digest: "sha256:policy", retry: { maxFailedAttemptsPerItem: 3, scope: "candidate" } },
  setup: [commandItem("install", "setup")],
  items: [
    commandItem("test", "command"),
    { ...commandItem("web", "command"), paths: ["apps/web/**"] },
    { ...commandItem("image", "command"), after: ["test"] },
  ],
} as unknown as ResolvedPolicyPresent;

function commandItem(id: string, kind: "setup" | "command") {
  return { id, kind, gate: "beforePR", exec: ["true"], timeoutSeconds: 30 };
}

test("a check that never ran stays open, and one that isn't needed doesn't, with other words", async () => {
  const at = { base: "a".repeat(40), head: "b".repeat(40) };
  const tool = { name: PAWS_CLOSEOUT_NAME, version: PAWS_CLOSEOUT_VERSION };
  const story = async (words: Words) => {
    const judged = (exec: Partial<CommandExec>, id = "install") => {
      const record = {
        ...{ specVersion: "0.1", recordType: "command", itemId: id, attempt: 1, artifacts: [] },
        ...{ ...at, policyDigest: CHECKS.digest, evaluator: tool, producer: tool, task: "t" },
        exec: {
          ...{ argv: ["true"], exitCode: 1, timedOut: false, dirty: false, headMoved: false },
          ...{ durationMs: 1, truncated: false, ...exec },
        },
      } as EvidenceRecord;
      const result = evaluate(CHECKS, [record], {
        ...{ ...at, gate: "beforePR", changedPaths: ["README.md"] },
        candidate: { session: "s", model: "m", provider: "p", task: "t" },
      });
      if (words.changed) for (const item of result.items) item.message = OTHER;
      return result;
    };
    const broken = judged({});
    const bypass = (...checkIds: string[]) =>
      applyBypasses(
        { outcome: "rejected", exitCode: 1, decision: broken, reviewFindings: [], head: at.head },
        [
          {
            ...{ questionId: "q", taskId: "t", ...at, policyDigest: CHECKS.digest, checkIds },
            ...{ actor: "person", reason: "ship it", at: 1 },
          },
        ],
      ).outcome;
    const view = { rows: broken.items, bypassed: new Set<string>(), empty: false };
    return {
      states: broken.items.map(({ id, state }) => [id, state]),
      bypasses: [bypass("install"), bypass("install", "test", "image")],
      open: openAfter(["test", "web"], view),
      late: [judged({ timedOut: true }), judged({ exitCode: null })].map(
        ({ items }) => items.find(({ id }) => id === "install")?.code,
      ),
    };
  };
  expect(await sameDecisions(story)).toEqual({
    states: [
      ["install", "failed"],
      ["test", "skipped"],
      ["web", "skipped"],
      ["image", "skipped"],
    ],
    bypasses: ["blocked", "accepted"],
    open: ["test"],
    late: ["timed_out", "not_started"],
  });
});

/* Why: Only what an error says. Whoever catches it may still read what it is. */
function saying(words: Words, error: Error): Error {
  if (words.changed)
    for (let current: unknown = error; current instanceof Error; current = current.cause)
      current.message = OTHER;
  return error;
}

test("a signed-out agent asks, and a busy runner and a tracker's limit wait, with other words", async () => {
  const story = async (words: Words) => {
    const after = async (
      error: () => Error,
      fault: Partial<Parameters<typeof runWithFault>[0]>,
    ) => {
      const given = { times: Infinity, ...fault, error: () => saying(words, error()) };
      const { state, states, questions, errors, faults } = await runWithFault(given);
      return {
        state: state === "recovering" ? "running" : state,
        failed: states.includes("failed"),
        asked: questions.length,
        errors: errors.length,
        again: faults > 1,
      };
    };
    return {
      signedOut: await after(signedOut, {}),
      busy: await after(busyRunner, { clock: new FakeClock(Date.now()), untilMs: HOUR_MS }),
      limited: await after(otherTrackerLimit, { times: 1 }),
    };
  };
  const quiet = { failed: false, asked: 0, errors: 0 };
  expect(await sameDecisions(story)).toMatchObject({
    signedOut: { state: "awaiting_input", failed: false, asked: 1, again: false },
    busy: { ...quiet, state: "running", again: true },
    limited: { ...quiet, state: "merge_queue" },
  });
}, 240_000);

test("settings that someone else changed are refused, and wrong ones too, with other words", async () => {
  const definition = definePlugin({
    ...fakeVmProvider().plugin.definition,
    settings: {
      ...{ schemaVersion: 1, scope: "workspace", defaults: {}, repoOverrideKeys: [], secrets: [] },
      schema: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    },
  });
  const story = async (words: Words) => {
    const { db, close } = await tempStore();
    const home = tempHome();
    try {
      const { workspace } = await workspaceWithRunners(db);
      const person = { linearUserId: "linear-u1", name: "Ada", email: "ada@example.test" };
      await putWorkspaceUser(db, { id: "u1", ...person });
      await syncWorkspaceMember(db, {
        ...{ workspaceId: workspace.id, userId: "u1", role: "admin" },
        ...{ active: true, teamIds: [], now: 1 },
      });
      const installations = [{ definition }];
      const settings = pluginSettings(db, async () => workspace.id, { installations });
      const origin = "http://127.0.0.1:8787";
      const save = async (expectedRevision: number, count: number) => {
        const body = JSON.stringify({
          id: "vm-provider:fake",
          expectedRevision,
          values: { count },
        });
        const headers = { "content-type": "application/json", "x-paws-csrf": "csrf", origin };
        const request = new Request(origin + "/api/settings/plugins", {
          ...{ method: "PUT", headers, body },
        });
        const answer = await handlePluginSettings(request, {
          ...{ home, store: db, csrfToken: "csrf", trustedOrigin: origin },
          principal: {
            ...{ workspaceId: workspace.id, userId: "u1", role: "admin" },
            ...{ authenticatedAt: 0, teamIds: [] },
          },
          plugins: {
            installations,
            forWorkspace: () => ({
              ...settings,
              update: (...saved) =>
                settings.update(...saved).catch((error: Error) => {
                  throw saying(words, error);
                }),
            }),
          },
        });
        return answer.status;
      };
      return [await save(0, 3), await save(0, 4), await save(1, 4), await save(2, 0)];
    } finally {
      await close();
      rmSync(home, { recursive: true, force: true });
    }
  };
  expect(await sameDecisions(story)).toEqual([200, 409, 200, 400]);
}, 60_000);

const REPOSITORY_FAULTS: [string, Record<string, string>, string | null][] = [
  ["a setting of the other file", FILES, "version: 1\ncommands: { setup: 1 }\n"],
  ["a limit", FILES, "version: 1\nmerge: { ci_fix_attempts: 0 }\n"],
  ["the other file", { ".agents/closeout.yaml": "items: nope\n" }, CONFIG],
  ["no file", FILES, null],
];

test("with other words, the same file is marked", async () => {
  const found = new Map<string, RepositoryChecksView>();
  try {
    for (const [name, files, config] of REPOSITORY_FAULTS)
      found.set(name, await (await opened(files, config)).view("?policy=1"));
  } finally {
    await closeRepositoryChecks();
  }
  const story = async (words: Words) =>
    [...found].map(([name, { error, ...rest }]) => {
      const view = { ...rest, error: words.changed ? OTHER : error };
      const marked = policyFiles(view).filter(({ bad }) => bad);
      return [name, policyFlag(view), policyReason(view), marked.map(({ file }) => file)];
    });
  expect(await sameDecisions(story)).toEqual([
    ["a setting of the other file", "Invalid policy", "Review policy", [".agents/paws.yaml"]],
    ["a limit", "Invalid policy", "Invalid CI fix limit", [".agents/paws.yaml"]],
    ["the other file", "Invalid policy", "Review policy", [".agents/closeout.yaml"]],
    ["no file", "Missing policy", "Review policy", [".agents/paws.yaml"]],
  ]);
});

test("with other words, the transcript has the same turns and sessions", async () => {
  const story = async (words: Words) => {
    const say = (text: string) => (words.changed ? OTHER : text);
    const shown = (...events: AcpEvent[]) => {
      const written = events.map((event) => JSON.stringify({ event })).join("\n");
      const at = new Date(MINUTE).toISOString();
      const transcript = [...fullAgentTranscript([Buffer.from(written)], at, {})];
      const filed = transcriptPreview({
        ...{ run: undefined, disconnected: false, transcriptHref: null, transcript },
        ...{ open: () => false, plain: (text) => text, filters: ["events"] },
      });
      return {
        entries: transcript.map(({ session, turnEnded }) => [session, turnEnded ?? false]),
        events: filed.split("<article").length - 1,
      };
    };
    const ended = { type: "prompt_complete", stopReason: say("end_turn") } as const;
    const session = { type: "session_started", role: "implementer", cwd: "/" } as const;
    return [
      shown(
        { type: "progress", text: say("Starting on A in a workspace.\n"), sessionStart: true },
        ended,
        { type: "progress", text: say("Starting a new session on B.\n"), sessionStart: true },
        { type: "error", message: say("Agent turn ended: refusal") },
        { type: "progress", text: say("Starting on the tests.\n") },
      ),
      shown(
        { ...session, sessionId: "1" },
        ended,
        { ...session, sessionId: "2" },
        { type: "progress", text: say("Agent turn ended: I think") },
        ended,
      ),
    ];
  };
  expect(await sameDecisions(story)).toEqual([
    {
      entries: [[1, false], [1, true], ...[1, 2, 3].map(() => [2, false])],
      events: 1,
    },
    {
      entries: [
        [1, true],
        [2, false],
        [2, true],
      ],
      events: 2,
    },
  ]);
});
const TIP = "b".repeat(40);
const ASKED: Record<CloseoutHelpCause, CloseoutCause & { head: string; summary: string }> = {
  preparation_failed: {
    ...{ cause: "preparation_failed", head: "" },
    summary: `${PREPARATION_FAILED}. Paws couldn't start the agent after 3 tries: no model.`,
  },
  branch_rewritten: {
    ...{ cause: "branch_rewritten", causeCommit: TIP, head: "" },
    summary: rewrittenSummary(new SavedWorkRewritten("paws/acme-7", "a".repeat(40), TIP)),
  },
  no_session_model: {
    ...{ cause: "no_session_model", head: "a".repeat(40) },
    summary: new NoSessionModel().message,
  },
  host_unreachable: {
    ...{ cause: "host_unreachable", head: "a".repeat(40) },
    summary: `Closeout: blocked\nMessage: Closeout could not find the head commit.\n${COMMIT_LOOKUP_UNREACHABLE}`,
  },
};

test("each cause of a Closeout question offers and does the same with other words", async () => {
  const ask = async (words: Words, cause: CloseoutHelpCause, reply: string) => {
    const { db, close } = await tempStore();
    try {
      const { id, sessionId } = await startTestWork(db, testIssue("ACME-7"));
      await seed(db, (q) => q.orm.update(q.t.workItem).set({ state: "awaiting_input" }));
      await saveCheckpoint(db, id, { phase: "awaiting_input", baseSha: "", wipCommit: "" });
      const help = {
        ...{ itemId: id, taskId: "ACME-7", base: "", policyDigest: "" },
        ...{ failedChecks: [], retryBaseline: [], ...ASKED[cause] },
      };
      const said = words.changed ? { ...help, summary: OTHER } : help;
      const reason = cause === "host_unreachable" ? "blocked_check" : undefined;
      await askCloseoutHelp(db, sessionId!, said, { now: 1, reason });
      await words.saved(db);
      const [recovery] = await listCloseoutRecoveries(db, id);
      const { options } = (await getQuestion(db, recovery!.questionId))!;
      const before = new Set((await listJobs(db)).map((job) => job.id));
      await answerPg(
        db,
        { sessionId: sessionId!, deliveryId: "reply", body: reply, answeredBy: "person", now: 2 },
        questionEffects(db, { now: 2 }),
      );
      const { state, checkpoint } = (await getWorkItem(db, id))!;
      const jobs = (await listJobs(db)).filter(
        (job) => job.queue !== FLOW_QUEUE && !before.has(job.id),
      );
      return {
        options: options.map((option) => (typeof option === "string" ? option : option.value)),
        did: [state, jobs.map((job) => job.queue), checkpoint?.restartFrom ?? null],
      };
    } finally {
      await close();
    }
  };
  const story = async (words: Words) => {
    const causes: Record<string, unknown> = {};
    for (const cause of Object.keys(ASKED) as CloseoutHelpCause[]) {
      const { options, did } = await ask(words, cause, "Use the other model");
      const answers: Record<string, unknown> = { guidance: did };
      for (const option of options) answers[option] = (await ask(words, cause, option)).did;
      causes[cause] = answers;
    }
    return causes;
  };
  const again = ["queued", [JOB_KIND.resume], null] as const;
  expect(await sameDecisions(story)).toEqual({
    preparation_failed: { guidance: again },
    branch_rewritten: {
      guidance: again,
      "Continue from bbbbbbb": ["queued", [JOB_KIND.resume], { tip: TIP }],
      "Start over from main": ["queued", [JOB_KIND.resume], "main"],
    },
    no_session_model: { guidance: again, "Restart implementation": again },
    host_unreachable: {
      guidance: again,
      "Retry Closeout": ["verifying", [JOB_KIND.reverify], null],
      Stop: ["failed", [], null],
    },
  });
}, 60_000);

const COMMIT = "c".repeat(40);

/* Why: A turn that gets no sign-in, and whose result then meets each answer that Paws can refuse it with. */
async function refusedTurn(words: Words) {
  const root = mkdtempSync(join(tmpdir(), "paws-words-runner-"));
  const own = { runnerUid: process.getuid!() };
  for (const name of ["spool", "results"]) mkdirSync(join(root, name), { mode: 0o700 });
  const at = Date.now();
  let clock = 0;
  const calls: string[] = [];
  const refuse = async (error: Error) => {
    const { status, method, path, reason, code } = await workRefusal(error);
    return new RunnerRequestError(status, method, path, 1, words.changed ? OTHER : reason, code);
  };
  const command = {
    ...{ id: "command", type: "run", runnerId: "runner", workspaceId: "ws", runId: "run" },
    ...{ itemId: "item", generation: 1, issuedAt: at, expiresAt: at + 60 * MINUTE },
    ...{ account: { bindingId: "binding", accountId: "account" }, prompt: "Test" },
    profile: { agent: "claude", model: null },
    repository: { id: "acme/app", baseSha: COMMIT },
  } as RunnerCommand;
  const runtime = await openRunnerRuntime({
    ...{ root, home: root, repositoryRoot: join(root, "repositories") },
    ...{ spool: { root: join(root, "spool"), ...own } },
    ...{ results: { root: join(root, "results"), ...own } },
    ...{ now: () => at, monotonic: () => clock, onError: () => {} },
    networkGit: async () => {},
    broker: {
      start: async () => ({ alreadyAdmitted: false }),
      stop: async () => {},
      alive: () => true,
    },
    daemon: {
      ...acceptedBundles(),
      async prepareCredentials() {
        const error = new AgentSignInError("sign_in_refused");
        if (words.changed) error.message = OTHER;
        throw error;
      },
      status: () => ({
        ...{ phase: "paired", runnerId: "runner", workspaceId: "ws", fingerprint: "f" },
        expiresAt: at + 60 * MINUTE,
      }),
      heartbeat: async () => ({
        leases: [{ runId: "run", generation: 1, expiresAt: at + MINUTE }],
        fenced: [],
      }),
      pollCommands: async () => ({ commands: [command], rejected: [] }),
      pendingCommands: () => [command],
      acknowledgeCommand: async () => {},
      issueRunGrant: async () => ({ token: "token", expiresAt: at + MINUTE }),
      sendEvent: async () => ({ duplicate: false }),
      answers: async () => ({ answers: [] }),
      uploadArtifact: async () => ({ ok: true }),
      uploadTranscript: async (_run, { offset }) => ({ offset, duplicate: false }),
      async finishTranscript() {
        calls.push("finish");
        if (calls.length < 3) throw await refuse(new RunnerGrantExpired());
        return { uri: "transcript" };
      },
      async postResult(_run, _generation, { authRequired }) {
        calls.push(authRequired ? "post: signed out" : "post");
        throw await refuse(new RunnerWorkFencedError("The run is over"));
      },
    },
  });
  try {
    await waitFor(async () => {
      clock += 1_000;
      await runtime.tick();
      return calls.some((call) => call.startsWith("post")) && runtime.status().active === null;
    });
    for (const _ of [1, 2, 3]) {
      clock += MINUTE;
      await runtime.tick();
    }
    return calls;
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux" || process.getuid!() === 0)(
  "a runner that Paws refuses takes the same next step with other words",
  async () => {
    expect(await sameDecisions(refusedTurn)).toEqual([
      ...["finish", "finish", "finish"],
      "post: signed out",
    ]);
  },
  30_000,
);

test("a rejected commit and a failed tool lead to the same next step with other words", async () => {
  const story = async (words: Words) => {
    const { db, close } = await tempStore();
    try {
      const at = 1_000;
      const item = await startTestWork(db, testIssue("ACME-7"));
      const said = (text: string) => (words.changed ? OTHER : text);
      const rejected = (kind: "author" | "coauthor") => {
        const { message, attribution, identities } = commitRejection(kind, COMMIT);
        return new CommitAttributionRejected(said(message), attribution, identities);
      };
      const errors = [rejected("author"), rejected("coauthor"), new Error(said("It broke."))];
      const state = { store: db, options: {}, activitySeqs: new Map(), now: () => at };
      const asker = { itemId: item.id, runId: null, sessionId: item.sessionId! };
      const body = foreignCommitsQuestion("paws/item", rejected("author"));
      const { commits } = rejected("author").attribution;
      const reason = FOREIGN_COMMITS_REASON;
      await db.transaction((q) =>
        askSteps(q, asker, "clarification", body, { now: at, reason, commits }),
      );
      await words.saved(db);
      await seed(db, (q) =>
        q.orm.update(q.t.question).set({ status: "answered", answer: KEEP_FOREIGN_COMMITS }),
      );
      const result = (kind?: RunnerToolFailure) =>
        runnerAnswer({ runId: "run", generation: 1, commandId: "command" }, {
          errorMessage: said("The scanner does not match its checksum and was not run."),
          toolFailure: kind,
        } as RunnerResult);
      return {
        startup: await Promise.all(errors.map((error) => startupFailure(state, item.id, error))),
        back: errors.map((error) => {
          const { attribution } = rejectedAttribution(error);
          return attributionReturnHandoff(attribution, error.message) !== null;
        }),
        kept: await db.run((q) =>
          answeredItemQuestionCommitsSteps(q, item.id, reason, KEEP_FOREIGN_COMMITS),
        ),
        tools: [result("checksum"), result()].map((came) =>
          "failed" in came ? toolFailure(came.code).message : null,
        ),
      };
    } finally {
      await close();
    }
  };
  expect(await sameDecisions(story)).toEqual({
    startup: [false, false, true],
    back: [false, true, false],
    kept: [COMMIT],
    tools: [
      "The check tool checksum did not match.",
      "The runner did not return a complete isolated check tool result.",
    ],
  });
}, 60_000);

test("an agent's own codes lead to the same next step with other words", async () => {
  const now = Date.now();
  const resetsAt = now + HOUR_MS;
  const story = async (words: Words) => {
    const failed = (agent: string, message: string, code: number, data?: object) => {
      const said = words.changed ? OTHER : message;
      const agentFailure = agentFailureOf(agent, Object.assign(new Error(said), { code, data }));
      const result = { stopReason: "error", errorMessage: said, agentFailure } as RunnerResult;
      const { kind, quota } = classifyAgentFailure({ result, now });
      return [afterAgentFailure(agentFailure), kind, quota?.cooldownUntil ?? null];
    };
    const inside = -32603;
    return [
      failed("claude", "You've hit your weekly limit", -32003, {
        resetsAt: new Date(resetsAt).toISOString(),
      }),
      failed("codex", "You've hit your usage limit.", -32003, {
        resetsAt: new Date(resetsAt).toISOString(),
      }),
      failed("claude", "Not logged in", inside, { errorKind: "authentication_failed" }),
      failed("claude", "Overloaded", inside, { errorKind: "overloaded" }),
      failed("codex", "The model does not exist", inside, { codexErrorInfo: "modelNotFound" }),
      failed("codex", "Too long", inside, { codexErrorInfo: "contextWindowExceeded" }),
      failed("codex", "Not allowed", inside, { codexErrorInfo: "cyberPolicy" }),
      failed("acme-agent", "Monthly allowance gone", inside),
    ];
  };
  expect(await sameDecisions(story)).toEqual([
    ["retry", "quota", resetsAt],
    ["retry", "quota", resetsAt],
    [null, "auth", null],
    ["retry", "provider", null],
    ["retry", "model", null],
    ["fail", "task", null],
    ["fail", "task", null],
    ["retry", "task", null],
  ]);
});

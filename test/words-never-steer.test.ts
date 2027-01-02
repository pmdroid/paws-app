import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, isNotNull, ne } from "drizzle-orm";
import {
  CommitAttributionRejected,
  JOB_KIND,
  rejectedAttribution,
  WAIT_REASONS,
} from "../src/core";
import {
  answeredItemQuestionCommitsSteps,
  claimNextJob,
  enqueueJob,
  getWorkItem,
  listCiRounds,
  listJobs,
  listMergeQueues,
  recordItemPullRequest,
  recordSessionActivitySteps,
  runnerAnswer,
  sessionFinishedSteps,
  type Db,
} from "../src/db";
import { applyBypasses } from "../src/closeout/bypass";
import type { CommandExec, EvidenceRecord, ResolvedPolicyPresent } from "../src/closeout-spec";
import { evaluate, PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION } from "../src/closeout-spec/evaluate";
import { openAfter } from "../src/closeout-spec/policy/after";
import { mergeWaitActions } from "../src/loop";
import {
  attributionReturnHandoff,
  FOREIGN_COMMITS_REASON,
  foreignCommitsQuestion,
  KEEP_FOREIGN_COMMITS,
} from "../src/loop/attribution-return";
import { startupFailure } from "../src/loop/session-activity";
import { finishOpenedSessions } from "../src/loop/session-done";
import { toolFailure } from "../src/loop/stage-tool";
import { parkMerge } from "../src/merge";
import type { PullCi } from "../src/merge/readiness";
import type { MergeStep } from "../src/merge/step";
import type { CodeHost } from "../src/plugins";
import { askSteps, findOpenQuestion } from "../src/questions";
import { AgentSignInError, RunnerRequestError } from "../src/runner-daemon";
import {
  RunnerGrantExpired,
  RunnerWorkFencedError,
  type RunnerCommand,
  type RunnerResult,
  type RunnerToolFailure,
} from "../src/runner-protocol";
import { openRunnerRuntime } from "../src/runner-runtime";
import { ownParts } from "../src/workflows/own-steps";
import { commitRejection } from "./commit-rejection";
import { BEFORE_MERGE, withFlow } from "./flow-run";
import { activityFacts } from "./message-keys";
import {
  createFakeMergeQueue,
  failingTest,
  mergeHarnessPg,
  pendingCi,
  type MergeHarnessPg,
} from "./merge/advance-harness";
import { workRefusal } from "./paws-refusal";
import { tempStore } from "./pglite";
import { acceptedBundles } from "./run-bundle-fake";
import { seed } from "./pglite-fixtures";
import { startTestWork, testIssue } from "./start-work";
import { saveTrackerValues, withTrackers } from "./tracker-settings";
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
            ...{ actor: "person", reason: "ship it" },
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

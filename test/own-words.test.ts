import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  ulid,
  WAIT_REASONS,
  type CloseoutStepState,
  type WaitReason,
  type WorkItemState,
} from "../src/core";
import { beginImplementRun, insertStartedRunSteps, type Db, type FixReason } from "../src/db";
import {
  itemDetailedStatusesSteps,
  itemLeavingStatusesSteps,
  outsideOf,
  PLAIN,
  type OwnWords,
  type StatusReads,
} from "../src/item-phase";
import { Refused } from "../src/executions";
import { dashboardPath } from "../src/dashboard-links";
import { FLOW_RULES, SHIPPED_FLOW } from "../src/issue-flows";
import { statesProblem, type Step } from "../src/plugins";
import { ownWords } from "../src/workflows";
import { problems, type Definition } from "../src/workflows/definition";
import { ownParts } from "../src/workflows/own-steps";
import { workflows } from "../packages/plugin-workflows/src/index";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const never = async () => Promise.reject(new Error("Nobody asked for this."));
const own = ownParts({ save: never, start: never });
const kit = {
  triggers: new Map(Object.entries(own.triggers).map(([id, part]) => [`paws/${id}`, part])),
  steps: new Map(Object.entries(own.steps).map(([id, part]) => [`paws/${id}`, part as Step])),
};

const HEAD = "4f2a91c".padEnd(40, "0");
const CHECK = "acme-vault-lint";
const LATER = NOW + 1_000_000;

async function world() {
  const { db, close } = await tempStore();
  closing.push(close);
  return { db, ...(await workspaceWithRunners(db)) };
}
type World = Awaited<ReturnType<typeof world>>;

/* Invariant: What is saved for one piece of work, as Paws saves it. */
type Saved = Readonly<{
  state: WorkItemState;
  agent?: string;
  live?: boolean;
  phase?: string;
  tool?: boolean;
  fix?: Readonly<{ reason: FixReason; limit: number | null }>;
  pull?: number;
  accepted?: boolean;
  checks?: readonly Readonly<[id: string, state: CloseoutStepState, tail?: string]>[];
  decision?: string;
  wait?: Readonly<{ reason: WaitReason; detail?: object }>;
  call?: Readonly<{
    kind: "merge" | "pull-request";
    starts: number;
    state: string;
    input?: object;
  }>;
}>;
/* Invariant: How many of the four steps are behind the work. A pull request that gets a new commit isn't. */
function doneOf({ state, pull, call }: Saved): number {
  if (state === "merged") return 4;
  if (state !== "merge_queue") return state === "verifying" ? 1 : 0;
  const opens = call?.kind === "pull-request" && !(call.input && "early" in call.input);
  return pull === undefined || opens ? 2 : 3;
}
async function save({ db, queue, pair, workspace }: World, id: string, saved: Saved) {
  await queue(id);
  const { run } = await beginImplementRun(db, id, NOW, undefined, saved.agent ?? "claude");
  const { state, live = true } = saved;
  const acceptedHead = saved.accepted ? HEAD : null;
  const set = (values: object) =>
    seed(db, (q) => q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id)));
  await set({ state, acceptedHead });
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.delete(q.t.workflowRun).where(eq(q.t.workflowRun.itemId, id)));
    yield* insertStartedRunSteps(q, id, NOW, doneOf(saved));
  });
  if (live)
    await seed(db, (q) =>
      q.orm.insert(q.t.job).values({
        ...{ queue: "run.resume", payload: { itemId: id }, status: "running" },
        ...{ runAt: NOW, lockedUntil: LATER, createdAt: NOW },
      }),
    );
  if (saved.phase)
    await db.run(function* (q) {
      const { version } = (yield* q.one(
        q.orm
          .select({ version: q.t.workItem.version })
          .from(q.t.workItem)
          .where(eq(q.t.workItem.id, id)),
      ))!;
      yield* q.exec(
        q.orm.insert(q.t.itemPhaseObservation).values({
          ...{ itemId: id, operationId: ulid(), source: `turn:${run.id}`, code: saved.phase! },
          ...{ itemVersion: version, runId: run.id, startedAt: NOW, lastSignalAt: NOW },
        }),
      );
    });
  if (saved.tool) {
    const runnerId = await pair(`box-${id}`);
    const commandId = `command-${id}`;
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runnerCommand).values({
          ...{ id: commandId, runnerId, runId: run.id, generation: 1, kind: "run", envelope: {} },
          ...{ expiresAt: LATER, acknowledgedAt: NOW },
        }),
      (q) =>
        q.orm.insert(q.t.runnerWork).values({
          ...{ runId: run.id, runnerId, workspaceId: workspace.id, generation: 1, runnerFence: 1 },
          ...{ commandId, leaseUntil: LATER },
        }),
      (q) =>
        q.orm
          .insert(q.t.agentWait)
          .values({ runId: run.id, generation: 1, startedAt: NOW, waitingMs: 0 }),
    );
  }
  const { fix } = saved;
  if (fix)
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.fixRecord).values({
          ...{ id: ulid(), itemId: id, linearIdentifier: id, reason: fix.reason, triggers: {} },
          ...{ round: 2, startedAt: NOW },
        }),
      (q) =>
        q.orm.insert(q.t.job).values({
          ...{ queue: "run.resume", status: "done", runAt: NOW, createdAt: NOW },
          payload: { itemId: id, reason: fix.reason, fixRounds: 2, limit: fix.limit },
        }),
    );
  if (saved.pull)
    await seed(db, (q) =>
      q.orm
        .insert(q.t.itemPullRequest)
        .values({ itemId: id, pullNumber: saved.pull!, openedAt: NOW }),
    );
  if (saved.checks) await closeout(db, id, saved.checks, saved.decision ?? null);
  const { wait, call } = saved;
  if (wait)
    await seed(db, (q) =>
      q.orm.insert(q.t.waitRecord).values({
        ...{ itemId: id, reason: wait.reason, itemState: state, line: "Old sentence", since: NOW },
        detail: { ...wait.detail },
      }),
    );
  if (call)
    await seed(db, (q) =>
      q.orm.insert(q.t.execution).values({
        ...{ id: `${call.kind}-${id}`, workspaceId: workspace.id, kind: call.kind, number: 1 },
        ...{ key: `${call.kind}:${id}`, changes: true, limitMs: 90_000, createdAt: NOW },
        ...{ state: call.state as "waiting", starts: call.starts },
        input: { itemId: id, number: 88, head: HEAD, ...call.input },
      }),
    );
}
async function closeout(
  db: Db,
  id: string,
  checks: NonNullable<Saved["checks"]>,
  decision: string | null,
) {
  const finishedAt = decision === null ? null : NOW;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.closeoutProgress).values({
        ...{ id, itemId: id, taskId: id, base: "base", head: HEAD, policyDigest: "policy" },
        ...{ decision, startedAt: NOW, updatedAt: NOW, finishedAt },
      }),
    (q) =>
      q.orm.insert(q.t.closeoutStep).values(
        checks.map(([stepId, state, liveTail = null], ordinal) => ({
          ...{ progressId: id, stepId, kind: "command" as const, command: stepId, attempt: 1 },
          ...{ ordinal, liveTail, state },
        })),
      ),
  );
}

const readsOf = (over: Partial<StatusReads> = {}): StatusReads => ({
  ...{ runnerNames: "all", issues: "all", accessDetail: true, runs: "all" },
  ...{ viewer: { userId: null, admin: false }, flows: FLOW_RULES, path: dashboardPath },
  ...{ words: ownWords, codeHost: "GitHub", ...over },
});
const statuses = (db: Db, ids: readonly string[], over?: Partial<StatusReads>) =>
  db.run((q) => itemDetailedStatusesSteps(q, ids, NOW + 1, readsOf(over)));

const building = { state: "running", phase: "agent_working" } as const;
const merging = { state: "merge_queue", pull: 88, live: false } as const;
const waits = (reason: WaitReason, fact?: object) =>
  ({ ...merging, wait: { reason, detail: fact ? { fact } : {} } }) as const;
const CHECKS = [
  ["format", "passed"],
  ["types", "passed"],
  [CHECK, "running", "Starting\n120 of 400 files\n"],
  ["review", "pending"],
] as const;

/* Invariant: Every state of Paws' four steps, from what is saved, with its line. The last ones show once the step is done. */
const CASES: Readonly<Record<string, readonly [Saved, line: string]>> = {
  "paws/implement.running": [{ state: "running" }, "The agent starts"],
  "paws/implement.building": [building, "Claude builds it"],
  "paws/implement.tool": [{ ...building, tool: true }, "Claude waits for a tool"],
  "paws/implement.fixing": [
    { ...building, fix: { reason: "ci", limit: 3 } },
    "Claude fixes what CI found, try 2 of 3",
  ],
  "paws/implement.conflict": [
    { ...building, fix: { reason: "conflict", limit: 3 } },
    "Claude resolves the conflict with other work",
  ],
  "paws/implement.built": [{ state: "verifying" }, "The change is ready for its checks"],
  "paws/closeout.running": [{ state: "verifying" }, "The checks start"],
  "paws/closeout.checks": [{ state: "verifying", checks: CHECKS }, "2 of 4 checks passed"],
  "paws/closeout.held": [
    {
      state: "verifying",
      wait: { reason: "check_hold", detail: { repository: "acme/web", checkId: CHECK } },
    },
    `${CHECK} fails for several issues, so it is tried again later`,
  ],
  "paws/closeout.passed": [
    {
      ...{ state: "merge_queue", accepted: true, decision: "accepted" },
      checks: [
        ["format", "passed"],
        ["docs", "skipped"],
        [CHECK, "passed"],
      ],
    },
    "All 2 checks passed for 4f2a91c",
  ],
  "paws/pull-request.running": [{ state: "merge_queue" }, "The pull request is being opened"],
  "paws/pull-request.updating": [
    { ...merging, call: { kind: "pull-request", starts: 1, state: "working" } },
    "#88 gets the new commit",
  ],
  "paws/pull-request.open": [merging, "#88 is open"],
  "paws/merge.running": [{ ...merging, live: true }, "The merge is being prepared"],
  "paws/merge.ci": [
    waits("ci", { code: "checks", passed: 6, total: 8 }),
    "6 of 8 CI checks passed",
  ],
  "paws/merge.ci_wait": [waits("ci"), "Waiting for CI"],
  "paws/merge.feedback": [
    waits("review", { code: "feedback" }),
    "The agent gets the feedback before the merge",
  ],
  "paws/merge.review": [
    waits("review", { code: "approval" }),
    "Somebody has to approve #88 in GitHub",
  ],
  "paws/merge.by_hand": [
    waits("github_review", { code: "by_hand", number: 88 }),
    "Somebody has to merge #88 in GitHub",
  ],
  "paws/merge.lane": [waits("ahead", { code: "lane", ahead: 1 }), "1 ahead in the merge lane"],
  "paws/merge.host_lane": [waits("github_queue"), "Waiting in GitHub's merge queue"],
  "paws/merge.leaving": [waits("leaving_queue"), "Waiting until GitHub takes it out of its queue"],
  "paws/merge.unread": [waits("review_unreadable"), "GitHub does not show the reviews yet"],
  "paws/merge.updating": [waits("branch_update"), "The branch is brought up to date"],
  "paws/merge.limit": [waits("rate_limit"), "GitHub accepts no more calls for now"],
  "paws/merge.confirming": [waits("merge_outcome"), "GitHub has not confirmed the merge yet"],
  "paws/merge.merging": [
    { ...merging, call: { kind: "merge", starts: 1, state: "working" } },
    "#88 is being merged",
  ],
};
const BLOCK = ["implement", "closeout", "pull-request", "merge"] as const;
const stateOf = (code: string) => {
  const [use, state] = code.split(".") as [string, string];
  const { means } = (own.steps[use.slice("paws/".length) as "merge"] as Step).states![state]!;
  return { use, state, means };
};
const stepIdOf = (use: string) =>
  Object.keys(SHIPPED_FLOW.steps).find((id) => SHIPPED_FLOW.steps[id]!.use === use)!;

test("every state of Paws' four steps is reached from saved rows, and a workflow file can change its line", async () => {
  const at = await world();
  const all = BLOCK.flatMap((step) =>
    Object.keys(own.steps[step].states!).map((state) => `paws/${step}.${state}`),
  );
  expect(Object.keys(CASES).toSorted()).toEqual(all.toSorted());
  for (const [code, [saved]] of Object.entries(CASES)) await save(at, code, saved);

  const outside = new Map<string, string | null>();
  const words: StatusReads["words"] = (state, says) => {
    const spoken: OwnWords | null = ownWords(state, says);
    if (spoken) outside.set(`${state.use}.${state.state}`, spoken.outside);
    return spoken;
  };
  const found = await statuses(at.db, all, { words });
  for (const [code, [, line]] of Object.entries(CASES)) {
    const { use, means } = stateOf(code);
    const status = found.get(code)!;
    const step = status.steps.find(({ id }) => id === stepIdOf(use))!;
    expect({ code, now: step }).toMatchObject({
      code,
      now: { code, line, means: means === "result" ? "done" : means },
    });
    if (means !== "result") expect(status).toMatchObject({ code, line, means });
  }

  /* Security: The name of a check can say something about a private setup. */
  expect([...outside.keys()].toSorted()).toEqual(all.toSorted());
  for (const line of outside.values()) expect(line).not.toContain(CHECK);
  expect(outside.get("paws/closeout.held")).toBe(
    "A check fails for several issues, so it is tried again later",
  );

  const says = (use: string) =>
    Object.fromEntries(
      all.filter((code) => stateOf(code).use === use).map((code) => [stateOf(code).state, code]),
    );
  const definition = {
    ...SHIPPED_FLOW,
    steps: Object.fromEntries(
      Object.entries(SHIPPED_FLOW.steps).map(([id, step]) => [
        id,
        { ...step, says: says(step.use) },
      ]),
    ),
  };
  expect(problems(kit, definition as unknown as Definition)).toEqual([]);
  await seed(at.db, (q) => q.orm.update(q.t.workflowRun).set({ definition }));
  const changed = await statuses(at.db, all);
  for (const code of all) {
    const id = stepIdOf(stateOf(code).use);
    expect(changed.get(code)!.steps.find((step) => step.id === id)!.line).toBe(code);
  }

  const leaving = await at.db.run((q) => itemLeavingStatusesSteps(q, all, NOW + 1, readsOf()));
  for (const code of all.filter((one) => stateOf(one).means !== "result")) {
    const status = leaving.get(code)!;
    expect(outsideOf(status, { workflowWords: false }).line).toBe(outside.get(code)!);
    expect(outsideOf(status, { workflowWords: true }).line).toBe(code);
  }
});

test("a running check is named with its newest line only for who may see the issue", async () => {
  const at = await world();
  await save(at, "checks", CASES["paws/closeout.checks"]![0]);
  await save(at, "between", {
    state: "verifying",
    checks: [
      ["format", "passed"],
      ["types", "pending"],
    ],
  });
  const secret = `ghp_${"a".repeat(36)}`;
  await save(at, "secret", { state: "verifying", checks: [["types", "running", secret]] });
  const ids = ["checks", "between", "secret"];
  const found = await statuses(at.db, ids);
  expect(found.get("checks")).toMatchObject({
    detail: `${CHECK} runs. 120 of 400 files`,
    facts: { passed: 2, all: 4 },
  });
  expect(found.get("between")).toMatchObject({ line: "1 of 2 checks passed", detail: null });
  expect(JSON.stringify(found.get("secret"))).not.toContain(secret);
  const hidden = await statuses(at.db, ids, { issues: new Set() });
  expect(hidden.get("checks")).toMatchObject({ line: "2 of 4 checks passed", detail: null });
});

test("Claude and Codex say the same apart from the name", async () => {
  const at = await world();
  const codes = Object.keys(CASES).filter((code) => code.startsWith("paws/implement."));
  const ids = (agent: string) => codes.map((code) => `${agent}-${code}`);
  for (const agent of ["claude", "codex"])
    for (const code of codes) await save(at, `${agent}-${code}`, { ...CASES[code]![0], agent });
  const lines = async (agent: string) => {
    const found = await statuses(at.db, ids(agent));
    return ids(agent).map((id) => found.get(id)!.steps[0]!.line);
  };
  const claude = await lines("claude");
  expect(claude.filter((line) => line.startsWith("Claude "))).toHaveLength(4);
  expect(await lines("codex")).toEqual(claude.map((line) => line.replace("Claude", "Codex")));
});

test("the names of an agent and a code host are never made up", async () => {
  const at = await world();
  await save(at, "limit", waits("rate_limit"));
  await save(at, "alone", building);
  await seed(at.db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: null }).where(eq(q.t.workItem.id, "alone")),
  );
  const found = await statuses(at.db, ["limit", "alone"], { codeHost: null });
  expect(found.get("limit")!.line).toBe("The code host accepts no more calls for now");
  expect(found.get("alone")!.line).toBe("The agent starts");
});

test("only a saved wait asks somebody at the code host, and a call that is out asks nobody", async () => {
  const at = await world();
  const review = CASES["paws/merge.review"]![0];
  const call = { kind: "merge", starts: 1, state: "working" } as const;
  const cases = {
    review,
    hand: CASES["paws/merge.by_hand"]![0],
    called: { ...review, call },
    queued: { ...merging, live: true, call: { ...call, input: { queue: true } } },
    looks: { ...merging, call: { ...call, starts: 2 } },
    lane: waits("review", { code: "lane", ahead: 2 }),
    feedback: waits("review", { code: "feedback" }),
    position: waits("ci", { code: "host_queue", position: 1 }),
    nothing: merging,
  } satisfies Record<string, Saved>;
  for (const [id, saved] of Object.entries(cases)) await save(at, id, saved);
  const found = await statuses(at.db, Object.keys(cases));
  expect(
    Object.fromEntries([...found].map(([id, { means, code, who }]) => [id, [means, code, who]])),
  ).toEqual({
    review: ["person", "paws/merge.review", { kind: "outside", name: null }],
    hand: ["person", "paws/merge.by_hand", { kind: "outside", name: null }],
    called: ["working", "paws/merge.merging", null],
    queued: ["working", "paws/merge.running", null],
    looks: ["waiting", "paws/merge.confirming", null],
    lane: ["waiting", "paws/merge.lane", null],
    feedback: ["waiting", "paws/merge.feedback", null],
    position: ["waiting", "paws/merge.host_lane", null],
    nothing: ["waiting", "merge_turn", null],
  });
});

test("a pull request stays at its step while it gets a new commit, and an early draft isn't one", async () => {
  const at = await world();
  const call = { kind: "pull-request", starts: 1, state: "working" } as const;
  await save(at, "update", { ...merging, call });
  await save(at, "early", { ...merging, call: { ...call, input: { early: true } } });
  await save(at, "merged", { ...merging, state: "merged" });
  const found = await statuses(at.db, ["update", "early", "merged"]);
  expect(found.get("update")!.step?.id).toBe("pr");
  expect(found.get("early")!.step?.id).toBe("merge");
  expect(found.get("merged")!.steps.find(({ id }) => id === "pr")!.line).toBe("Done");
});

test("without the numbers a wait keeps its step's words or the plain line, and never those of the saved sentence", async () => {
  const at = await world();
  await save(at, "ci", waits("ci", { code: "no_checks" }));
  await save(at, "review", { ...waits("review"), pull: undefined });
  const found = await statuses(at.db, ["ci", "review"]);
  expect(found.get("ci")).toMatchObject({
    ...{ means: "waiting", code: "paws/merge.ci_wait", line: "Waiting for CI" },
  });
  expect(found.get("review")).toMatchObject({
    ...{ means: "person", code: "review", line: PLAIN.person },
  });
});

const HOUR = 3_600_000;
test.each<[WaitReason, number | null, (typeof WAIT_REASONS)[WaitReason]["atDeadline"]]>([
  ["ci", 6 * HOUR, "ask"],
  ["github_queue", 24 * HOUR, "retry"],
  ["review", 24 * HOUR, "ask"],
  ["review_unreadable", HOUR, "ask"],
  ["github_review", 24 * HOUR, "ask"],
  ["merge_outcome", HOUR, "ask"],
  ["leaving_queue", null, null],
  ["ahead", 15 * 60_000, "retry"],
  ["branch_update", null, null],
  ["rate_limit", null, null],
  ["check_hold", 2 * HOUR, "ask"],
])("the wait %s keeps its limit and what follows it", (reason, after, then) => {
  const { deadlineAfter, atDeadline } = WAIT_REASONS[reason];
  expect([deadlineAfter, atDeadline]).toEqual([after, then]);
});

test("each step of Paws and of the Workflows plugin says what it does, in words that fit", () => {
  const steps = { ...own.steps, ...workflows.steps } as Readonly<Record<string, Step>>;
  for (const [name, { states = {}, run }] of Object.entries(steps)) {
    expect({ name, wrong: statesProblem(states, false) }).toEqual({ name, wrong: null });
    const means = Object.values(states).map((state) => state.means);
    if (name === "decision") expect(means).toEqual(["person"]);
    else expect(states.running?.means).toBe("working");
    if (run && !["decision", "merge"].includes(name)) expect(means).toContain("result");
  }
  for (const { states = {}, run } of Object.values(workflows.steps) as Step[])
    expect(statesProblem(states, run !== undefined)).toBeNull();
});

test("a repository that Paws can't use is a problem of the step, and any other refusal keeps its sentence", async () => {
  const why = "Connect acme/secret first.";
  const call = {
    key: "a",
    subject: "desk:a",
    missing: [],
    settings: {},
    takes: { proposal: { by: "ada", value: {} } },
  };
  for (const name of ["save-work", "start-work"] as const) {
    const end = async (did: object) => {
      const said: string[] = [];
      const answers = async () => did as { work: string };
      const { run } = ownParts({ save: answers, start: answers }).steps[name] as Step;
      const paws = {
        say: async (state: string) => void said.push(state),
        problem: (state: string, facts: object) => Object.assign(new Error(state), { facts }),
      };
      const came = await run!(paws, call).catch((error: unknown) => error);
      return { came, said };
    };
    const repository = "acme/secret";
    expect(await end({ refused: why, repository })).toEqual({
      came: Object.assign(new Error("repository"), { facts: { repository, why } }),
      said: [],
    });
    expect(await end({ refused: why })).toEqual({ came: new Refused(why), said: [] });
    const done = name === "save-work" ? "saved" : "started";
    expect(await end({ work: "1" })).toEqual({ came: { gives: { work: "1" } }, said: [done] });
  }
});

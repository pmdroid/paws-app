import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../src/core";
import { recordWaitSteps, type Q } from "../src/db";
import { createStatusLook, createOutsideStatuses } from "../src/outside-status";
import { ownWords } from "../src/workflows";
import {
  createLinearIssueProvider,
  createLinearSessionMirror,
  createLinearTracker,
  createMemoryLinearMirrorState,
  linearSourceDefinition,
} from "../packages/plugin-linear/src/linear";
import { flowFile, issueWorld, labelled, workOn } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";
import { askPg } from "./questions";
import { saveTrackerValues, withTrackers } from "./tracker-settings";
import { wireSources } from "./wire-sources";

const MINUTE = 60_000;
const FILE = `${flowFile("ask-first")}  after: { use: test/after, takes: { merged: merge } }\n`
  .replace("use: paws/decision", "title: Ask Team Vault\n    use: paws/decision")
  .replace(
    "implement: { use: paws/implement,",
    "implement: { use: paws/implement, title: Build for Vault,",
  );
/* Security: What the people of the workspace see of this work, and nobody in Linear may. */
const PRIVATE =
  /\bada\b|\bbo\b|vault-7|\b403\b|refused the key|colour|Sort A-1|example\.test|href/i;
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/* Why: The real plugin with the real adapter. Only Linear itself is a stand-in that keeps each request. */
async function linear() {
  const world = await issueWorld({ "ask-first.yaml": FILE });
  closers.push(world.end);
  const db = withTrackers(world.db, [linearSourceDefinition]);
  const now = () => world.clock.now();
  const requests: string[] = [];
  const sessions = createLinearTracker({
    async query(query, variables = {}) {
      requests.push(JSON.stringify(variables));
      const { id } = { ...variables, ...(variables["input"] as object | undefined) } as {
        id?: string;
      };
      return {
        agentActivities: { nodes: [], pageInfo: { hasNextPage: false } },
        agentActivityCreate: { success: true, agentActivity: { id } },
        agentSessionUpdate: { success: true, agentSession: { id } },
      };
    },
  });
  const mirror = createLinearSessionMirror({
    ...{ instance: LINEAR_PROVIDER, sessions, state: createMemoryLinearMirrorState(), now },
    settings: async () => ({ mirror: true, detail: "standard" }),
  });
  const statuses = createOutsideStatuses({ words: ownWords, codeHost: "GitHub" });
  const { sessionMirror } = await wireSources(db, {
    issueProviders: [
      {
        ...{ instance: LINEAR_PROVIDER, definition: linearSourceDefinition, sessionMirror: mirror },
        provider: createLinearIssueProvider({
          ...{ tracker: sessions as never, mirror, now },
          ...{ webhookSecret: async () => "secret", connection: async () => ({ connected: true }) },
        }),
      },
    ],
    ...{ now, statuses },
  });
  await sessionMirror.sync();
  const issue = { externalId: "issue-1", key: "A-1", url: "https://linear.app/a/issue/A-1" };
  await mirror.delegated({
    linearSessionId: "s-1",
    issueId: issue.externalId,
    createdAtMs: now() - 1,
  });
  await world.hand("A-1", {
    ...labelled("A-1", "ask first"),
    issue: { ...issue, provider: linearSourceDefinition.name },
  });
  await world.settle();
  await world.decide("A-1", "go", "ada");
  await world.settle();
  const work = await workOn(world, "A-1");
  await work.begin();
  const look = createStatusLook({ db, places: sessionMirror.statusPlaces, statuses, now });
  const { id, sessionId } = await world.itemOf("A-1");
  return {
    ...{ world, db, look, mirror: sessionMirror, requests, item: { id, sessionId }, now },
    share: (on: boolean) =>
      saveTrackerValues(
        db,
        { share_workflow_words: on },
        { definition: linearSourceDefinition, workspaceId: "workspace", now: now() },
      ),
    /* Invariant: What Linear got since the last time. */
    async told() {
      requests.length = 0;
      await look.all();
      await sessionMirror.deliver();
      return requests.join("\n");
    },
  };
}
type Linear = Awaited<ReturnType<typeof linear>>;

const step = (name: string, set: Partial<Q["t"]["workflowStep"]["$inferInsert"]>) => (q: Q) =>
  q.orm.update(q.t.workflowStep).set(set).where(eq(q.t.workflowStep.name, name));

/* Why: Every way in which private words come near a status. */
const STAGES: readonly (readonly [string, (w: Linear) => Promise<unknown>])[] = [
  [
    "a step that says something",
    async (w) => {
      const execution = {
        ...{ id: "e", workspaceId: "workspace", kind: "step", key: "step:e", number: 1 },
        ...{ input: {}, changes: false, limitMs: MINUTE, state: "working" as const },
        createdAt: w.now(),
      };
      const { id: runId } = await w.world.runOf("A-1");
      await seed(
        w.db,
        (q) => q.orm.insert(q.t.execution).values(execution),
        step("after", { state: "running", executionId: "e" }),
        (q) =>
          q.orm.insert(q.t.workflowStepSaid).values({
            ...{ runId, step: "after", executionId: "e", state: "stuck", means: "waiting" },
            ...{ facts: { host: "vault-7" }, line: "Ada's key was refused by vault-7" },
            ...{ detail: "Error: 403 refused the key", who: "team", act: "open-run" },
            ...{ since: w.now(), saidAt: w.now() },
          }),
      );
    },
  ],
  ["the same step that asks", (w) => seed(w.db, step("after", { state: "asking" }))],
  [
    "the same step that failed",
    (w) =>
      seed(
        w.db,
        (q) => q.orm.update(q.t.workflowStepSaid).set({ means: "problem" }),
        step("after", { state: "failed", reason: "403 at vault-7 for Ada" }),
      ),
  ],
  [
    "a wait with a raw error",
    (w) =>
      w.db.transaction((q) =>
        recordWaitSteps(
          q,
          {
            itemId: w.item.id,
            reason: "head_approval",
            line: "403 from vault-7 for Ada",
            detail: { error: "Error: 403 at https://vault-7.example.test" },
          },
          w.now(),
        ),
      ),
  ],
  [
    "a step of Paws that failed",
    (w) => seed(w.db, step("merge", { state: "failed", reason: "403 at vault-7 for Ada" })),
  ],
  [
    "a question of the agent",
    async (w) => {
      const target = { itemId: w.item.id, runId: null, sessionId: w.item.sessionId };
      await askPg(w.db, target, "agent", "Ada, may I restart vault-7?", { now: w.now() });
    },
  ],
];

test.each([false, true])(
  "no private word, raw error, detail or button gets to Linear (workflow words shared: %s)",
  async (on) => {
    const w = await linear();
    await w.share(on);
    let all = await w.told();
    for (const [name, happens] of STAGES) {
      await happens(w);
      w.world.clock.advance(2 * MINUTE);
      const told = await w.told();
      // Why: Else the stage would prove nothing.
      expect([name, told.includes('"plan"')]).toEqual([name, true]);
      all += told;
    }
    /* Why: The question is its own event, and it is there to be read in Linear. */
    const shown = all
      .split("\n")
      .filter((one) => !one.includes("may I restart"))
      .join("\n");
    expect(shown).not.toMatch(PRIVATE);
    expect(shown.includes("Ask Team Vault") && shown.includes("Build for Vault")).toBe(on);
    expect(shown.includes("Build it")).toBe(!on);
  },
);

test("a switch that goes off while a status waits is respected", async () => {
  const w = await linear();
  await w.share(true);
  expect(await w.told()).toContain("Build for Vault");
  await seed(w.db, step("implement", { state: "failed", reason: "403" }));
  await w.look.all();
  const waits = await w.db.run((q) =>
    q.all(
      q.orm
        .select({ payload: q.t.sessionMirrorEvent.payload })
        .from(q.t.sessionMirrorEvent)
        .where(
          and(eq(q.t.sessionMirrorEvent.kind, "status"), eq(q.t.sessionMirrorEvent.attempts, 0)),
        ),
    ),
  );
  expect(JSON.stringify(waits)).not.toContain("Vault");
  await w.share(false);
  w.requests.length = 0;
  await w.mirror.deliver();
  const told = w.requests.join("\n");
  expect(told).toContain("Build it (failed)");
  expect(told).not.toContain("Vault");
});

test("a switch that changed alone is told within the next look", async () => {
  const w = await linear();
  expect(await w.told()).not.toContain("Vault");
  await w.share(true);
  w.world.clock.advance(2 * MINUTE);
  expect(await w.told()).toContain("Ask Team Vault");
});

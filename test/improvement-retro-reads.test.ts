import { afterEach, expect, test } from "bun:test";
import {
  beginRetroCollection,
  createRetro,
  freezeRetroInput,
  recordImprovementProposal,
  saveRetroSettingsRevision,
  type Db,
} from "../src/db";
import { improvementFollowThroughSteps, listImprovementPage } from "../src/improvements";
import {
  createLocalRetroArtifactObjects,
  createRetroArtifacts,
  createRetroReviewHttp,
} from "../src/retros";
import { A, ALL, B, END, START, worldPg } from "./improvement-fixtures";
import { countingStore } from "./query-count";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function world() {
  const w = await worldPg();
  closers.push(w.close);
  return { ...w, ...countingStore(w.db) };
}

async function addImprovements(db: Db, count: number, from = 0) {
  for (let index = from; index < from + count; index++)
    await recordImprovementProposal(db, {
      workspaceId: "ws",
      repository: A,
      source: { kind: "retro_item", key: `r1/extra-${index}` },
      proposal: {
        title: `Extra ${index}`,
        problem: "Repeated repair",
        proposedChange: "Durable recovery",
        actionStep: "issue",
        verificationCriterion: "",
        evidence: ["retro:r1:ev-a1"],
      },
      now: END,
    });
}

test("one improvement's follow-through reads the same rows however many improvements exist", async () => {
  const w = await world();
  const access = { workspaceId: "ws" };
  const read = () =>
    w.measure((store) =>
      store.run((q) => improvementFollowThroughSteps(q, access, w.retro.a, END + 1)),
    );
  const few = await read();
  await addImprovements(w.db, 20);
  expect(await read()).toEqual(few);
});

test("an improvement page opens one store read for its views", async () => {
  const w = await world();
  const page = () =>
    w.measure((store) => listImprovementPage(store, { workspaceId: "ws" }, { limit: 100 }));
  const few = await page();
  await addImprovements(w.db, 10);
  expect((await page()).runs).toBe(few.runs);
});

test("a retro report reads the same rows however many improvements the workspace holds", async () => {
  const w = await world();
  const http = createRetroReviewHttp({
    store: w.store,
    artifacts: createRetroArtifacts({
      store: w.store,
      objects: createLocalRetroArtifactObjects(w.root),
    }),
    now: w.now,
  });
  const report = () =>
    w.measure(async () => {
      const response = await http(
        new Request("http://paws.test/api/retros/reports/r1"),
        w.people.admin!,
        ALL,
      );
      expect(response!.status).toBe(200);
    });
  await report();
  const few = await report();
  await addImprovements(w.db, 10);
  expect((await report()).queries).toBe(few.queries);
});

test("retro history reuses each digest it read once the workspace has more than 16 retros", async () => {
  const w = await world();
  const { revision } = await saveRetroSettingsRevision(w.db, {
    workspaceId: "ws",
    prompt: "Review {{digest}}",
    agentProfile: { agent: "codex" },
    repositories: [A, B],
    outputLimits: {},
    executionLimits: {},
    schedule: {},
    createdBy: "user-admin",
    now: 2,
  });
  const added = 20;
  const nonce = crypto.randomUUID();
  for (let index = 0; index < added; index++) {
    const id = `older-${index}`;
    await createRetro(w.db, {
      id,
      workspaceId: "ws",
      windowStart: START - (index + 1) * 10,
      windowEnd: START - index * 10,
      origin: "manual",
      settingsRevision: revision,
      now: END,
    });
    await beginRetroCollection(w.db, { retroId: id, now: END });
    for (const kind of ["digest", "manifest"] as const)
      await w.artifacts.write({
        retroId: id,
        kind,
        bytes: new TextEncoder().encode(
          JSON.stringify({ version: 1, retroId: id, nonce, sessions: [], records: [] }),
        ),
        now: END,
      });
    await freezeRetroInput(w.db, { retroId: id, endCursors: { [A]: 10, [B]: 10 }, now: END });
    await w.db.run((q) => q.exec(q.orm.delete(q.t.retroCollectionLock)));
  }
  const http = createRetroReviewHttp({
    store: w.store,
    artifacts: createRetroArtifacts({
      store: w.store,
      objects: createLocalRetroArtifactObjects(w.root),
    }),
    now: w.now,
  });
  const history = () =>
    w.measure(async () => {
      const response = await http(
        new Request("http://paws.test/api/retros/history"),
        w.people.admin!,
        ALL,
      );
      expect(response!.status).toBe(200);
    });
  const cold = await history();
  const warm = await history();
  expect(cold.queries - warm.queries).toBeGreaterThanOrEqual(added);
  expect(await history()).toEqual(warm);
});

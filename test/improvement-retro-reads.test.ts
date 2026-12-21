import { afterEach, expect, test } from "bun:test";
import { recordImprovementProposal, type Db } from "../src/db";
import { improvementFollowThroughSteps, listImprovementPage } from "../src/improvements";
import { A, END, worldPg } from "./improvement-fixtures";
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

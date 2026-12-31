import { afterEach, describe, expect, test } from "bun:test";
import { applyWorkItemEvent, getWorkItem, mergeExecutionSteps } from "../src/db";
import { BEFORE_MERGE, withFlow } from "./flow-run";
import { createFakeMergeQueue, mergeHarnessPg } from "./merge/advance-harness";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});
type Options = Parameters<typeof mergeHarnessPg>[1];
async function open(options: Options = {}) {
  const h = await mergeHarnessPg(await tempStore(), options);
  ends.push(() => h.cleanup());
  return h;
}
type World = Awaited<ReturnType<typeof open>>;
const NEXT = "f".repeat(40);
const accepts = (h: World, acceptedHead: string | null) =>
  seed(h.db, (q) => q.orm.update(q.t.workItem).set({ acceptedHead }));
/* Invariant: Happens once, after Paws read everything about the commit and right before it asks whether it may merge. */
const before = (h: World, happens: () => Promise<unknown>) => {
  h.state.mergeResultPolicy = async () => {
    h.state.mergeResultPolicy = async () => undefined;
    await happens();
    return undefined;
  };
};
const calls = (h: World) => h.db.run((q) => mergeExecutionSteps(q, "ENG-1"));

describe("what changes right before the merge call stops it", () => {
  async function ready(flowed: boolean) {
    const h = await open();
    const { accepted } = await h.addItem("ENG-1");
    if (flowed) {
      const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
      await flow.publish(accepted);
      await flow.settle();
      await flow.answer("land", "go");
      await flow.settle();
    }
    return h;
  }
  describe.each([
    ["without a flow", false],
    ["with a yes for the old commit", true],
  ])("%s", (_, flowed) => {
    test("Closeout accepted another commit", async () => {
      const h = await ready(flowed);
      before(h, () => accepts(h, NEXT));
      const step = await h.pass("ENG-1");
      expect(h.github.merged).toEqual([]);
      expect(step.kind).not.toBe("merged");
      expect(await calls(h)).toBeNull();
    });
    test("Closeout took its yes back", async () => {
      const h = await ready(flowed);
      before(h, () => accepts(h, null));
      await h.pass("ENG-1");
      expect(h.github.merged).toEqual([]);
    });
    test("the work went back to Closeout with the same commit", async () => {
      const h = await ready(flowed);
      before(h, () => applyWorkItemEvent(h.db, "ENG-1", "reverify_requested"));
      await h.pass("ENG-1");
      expect(h.github.merged).toEqual([]);
      expect((await getWorkItem(h.db, "ENG-1"))!.state).toBe("verifying");
    });
  });
});

test("the code host's own queue doesn't get a commit that Closeout replaced meanwhile", async () => {
  let head = async () => "";
  const queue = createFakeMergeQueue({ headOf: () => head() });
  const h = await open({ settings: { order: "queue" }, queue });
  await h.addItem("ENG-1");
  head = () => h.remoteHead("ENG-1");
  before(h, () => accepts(h, NEXT));
  await h.pass("ENG-1");
  expect(queue.enqueued).toEqual([]);
});

test("a merge call that main made fail isn't sent again once Closeout accepted another commit", async () => {
  const h = await open();
  await h.addItem("ENG-1");
  let sent = 0;
  h.state.mergeDenial = async () => {
    sent++;
    await accepts(h, NEXT);
    return {
      status: 405,
      body: { message: "Base branch was modified. Review and try the merge again." },
    };
  };
  expect((await h.pass("ENG-1")).kind).not.toBe("merged");
  expect([sent, h.github.merged]).toEqual([1, []]);
});

test("a commit that somebody pushes while a person thinks isn't merged with their yes", async () => {
  const h = await open();
  const { accepted } = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(accepted);
  expect(await flow.states()).toMatchObject({ land: "asking" });
  h.state.pullHead = () => NEXT;
  await h.pass("ENG-1");
  await flow.answer("land", "go");
  await flow.settle();
  expect((await h.pass("ENG-1")).kind).not.toBe("merged");
  expect(h.github.merged).toEqual([]);
  expect(await calls(h)).toBeNull();
});

describe("a commit that Closeout accepts while the merge call for the older one is out", () => {
  test("the older one is merged, because nobody can take the call back, and the newer one isn't sent", async () => {
    const h = await open();
    const { accepted } = await h.addItem("ENG-1");
    const gate = Promise.withResolvers<void>();
    h.state.squashGate = gate.promise;
    const pass = h.pass("ENG-1");
    await waitFor(() => h.state.squashing);
    await accepts(h, NEXT);
    gate.resolve();
    expect(await pass).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([accepted]);
  });

  test("a lost call that merged nothing doesn't stand for the newer one, which Closeout sees again", async () => {
    const h = await open();
    await h.addItem("ENG-1");
    h.state.mergeDenial = async () => {
      await accepts(h, NEXT);
      throw new Error("The connection closed.");
    };
    await h.pass("ENG-1").catch(() => null);
    h.state.mergeDenial = null;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    h.clock.advance(5 * 60_000);
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await getWorkItem(h.db, "ENG-1"))!.state).toBe("verifying");
    expect(h.github.merged).toEqual([]);
  });
});

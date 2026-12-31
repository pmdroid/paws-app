import { afterEach, describe, expect, test } from "bun:test";
import { applyWorkItemEvent, getWorkItem, mergeExecutionSteps } from "../src/db";
import { BEFORE_MERGE, withFlow } from "./flow-run";
import { createFakeMergeQueue, mergeHarnessPg } from "./merge/advance-harness";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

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

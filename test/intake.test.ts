import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { WORK_ITEM_STATES, type DependencyEdge } from "../src/core";
import { orderByBlocks } from "../src/intake";
import { tempStore } from "./pglite";

const nodes = ["a", "b", "c"].map((id) => ({
  linearIssueId: id,
  identifier: `ENG-${id}`,
  title: id,
}));

const blocks = (blocker: string, blocked: string): DependencyEdge => ({
  blockerLinearIssueId: blocker,
  blockedLinearIssueId: blocked,
});

function order(edges: readonly DependencyEdge[]): string[] {
  const result = orderByBlocks(nodes, edges);
  if (!result.ok) throw new Error(`Unexpected ${result.reason}`);
  return result.ordered.map((node) => node.linearIssueId);
}

test("the migrated schema accepts every work-item state", async () => {
  const { db, close } = await tempStore();
  try {
    const check = await db.run((q) =>
      q.one(
        q.orm
          .select({ definition: sql<string>`pg_get_constraintdef(oid)` })
          .from(sql`pg_constraint`)
          .where(sql`conname = 'work_item_check_1'`),
      ),
    );
    for (const state of WORK_ITEM_STATES) expect(check?.definition).toContain(`'${state}'`);
  } finally {
    await close();
  }
});

test("a blocker comes before what it blocks and the rest keep their order", () => {
  expect(order([])).toEqual(["a", "b", "c"]);
  expect(order([blocks("a", "b")])).toEqual(["a", "b", "c"]);
  expect(order([blocks("c", "a")])).toEqual(["b", "c", "a"]);
  expect(order([blocks("c", "b"), blocks("b", "a")])).toEqual(["c", "b", "a"]);
});

test("a blocker outside the group doesn't change the order", () => {
  expect(order([blocks("outside", "a"), blocks("c", "outside")])).toEqual(["a", "b", "c"]);
});

test("a blocks cycle is reported with only the issues in it or behind it", () => {
  expect(orderByBlocks(nodes, [blocks("b", "c"), blocks("c", "b")])).toEqual({
    ok: false,
    reason: "cycle",
    remaining: [nodes[1]!, nodes[2]!],
  });
});

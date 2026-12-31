import { expect, test } from "bun:test";
import { evaluate } from "../src/closeout-spec/evaluate/evaluate";
import type { ResolvedVerify } from "../src/closeout-spec/types";
import { verifyItems, type VerifyStages } from "../src/closeout-spec/verify";
import { insertQueuedItem, keepVerifyReceiptSteps, verifyReceiptSteps } from "../src/db";
import { tempStore } from "./pglite";

test("a result with a text that was cut inside an emoji counts and is kept", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "one", branchName: "paws/one" });
    const item: ResolvedVerify = {
      ...{ id: "shelves", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
    };
    const policy = {
      ...{ source: "repo" as const, entryPath: "policy", digest: "same", files: [], setup: [] },
      items: [item],
    };
    const registry: VerifyStages = {
      receipts: {
        read: (binding) => db.run((q) => verifyReceiptSteps(q, "one", binding)),
        keep: (binding, receipt) =>
          db.run((q) => keepVerifyReceiptSteps(q, "one", binding, receipt, 1)),
      },
      resolve: async () => ({
        ...{ displayName: "Flow", implementationVersion: "1", inputDigests: { scenario: "s" } },
        run: async () => ({ kind: "fail", code: "The page shows \u{1F408}".slice(0, -1) }),
      }),
    };
    for (const execute of [item.id, undefined]) {
      const decision = evaluate(policy, [], {
        ...{ base: "base", head: "head", task: "task", gate: "beforePR" },
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, execute);
      expect(decision.items[0]).toMatchObject({
        ...{ state: "failed", message: "The page shows \uFFFD" },
      });
    }
  } finally {
    await close();
  }
});

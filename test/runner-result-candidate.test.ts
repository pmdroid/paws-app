import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { RunPublication } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { answeredCandidate } from "./published-candidate";
import { runnerWorkFixture } from "./runner-work-fixture";

test("a result counts only when Paws published its commit for that run and attempt", async () => {
  const f = await runnerWorkFixture();
  try {
    const { result, submitUnpublished } = await f.admit(1);
    const head = result.candidateSha!;
    const refused = () =>
      expect(submitUnpublished()).rejects.toThrow("Runner result command binding is invalid.");
    const answer = (publication: RunPublication | null, generation = 1) =>
      seed(f.db, (q) =>
        q.orm
          .update(q.t.runBundle)
          .set({ publication, generation })
          .where(eq(q.t.runBundle.runId, f.run.id)),
      );

    await refused();
    await answeredCandidate(f.db, { runId: f.run.id, generation: 1 }, head, { state: "waiting" });
    await refused();
    await answer(null);
    await refused();
    await answer({ state: "moved", head });
    await refused();
    await answer({ state: "refused", reason: "wrong_author", message: "Another author" });
    await refused();
    await answer({ state: "published", head: "c".repeat(40) });
    await refused();
    await answer({ state: "published", head }, 2);
    await refused();

    await answer({ state: "published", head });
    expect(await submitUnpublished()).toEqual({ duplicate: false });
  } finally {
    await f.close();
  }
}, 30_000);

import { test, expect } from "bun:test";
import {
  bindWorkItemRepository,
  recordItemCandidateSteps,
  recordConfirmedRemoteMerge,
  workForCommitSteps,
} from "../src/db";
import { describeSharedPglite, insertWorkItemSteps, insertWorkStartSteps } from "./pglite-fixtures";

describeSharedPglite((open) => {
  test("starts are excluded, while candidates, rebases and late squash confirmations survive", async () => {
    const db = open();
    for (const itemId of ["first", "second"]) {
      await db.transaction(function* (q) {
        yield* insertWorkItemSteps(q, itemId);
        yield* insertWorkStartSteps(q, itemId, { workspaceId: "one", userId: "u" });
      });
      await bindWorkItemRepository(db, itemId, {
        owner: "Acme",
        repo: "App",
        remoteUrl: "https://example.com/acme/app.git",
      });
    }
    const save = (sha: string, start: boolean, itemId = "first") =>
      db.transaction((q) =>
        recordItemCandidateSteps(q, { itemId, branch: "b", sha, recordedAt: 1 }, { start }),
      );
    const find = (commit: string, workspaceId = "one", repository = "ACME/app") =>
      db.run((q) => workForCommitSteps(q, { workspaceId, repository, commit }));
    const base = "a".repeat(40),
      candidate = "b".repeat(40),
      rebased = "c".repeat(40),
      squash = "d".repeat(40);
    await save(base, true);
    await save(base, false);
    await save(candidate, false);
    await save(candidate, false);
    await save(rebased, false);
    const merge = {
      itemId: "first",
      repositoryOwner: "Acme",
      repositoryName: "App",
      pullNumber: 1,
      pullUrl: null,
      confirmedAt: 2,
    };
    await recordConfirmedRemoteMerge(db, { ...merge, mergeSha: null });
    await recordConfirmedRemoteMerge(db, { ...merge, mergeSha: squash });
    expect(await find(base)).toEqual([]);
    for (const sha of [candidate, rebased, squash]) expect(await find(sha)).toEqual(["first"]);
    expect(await find(squash, "two")).toEqual([]);
    expect(await find(squash, "one", "acme/other")).toEqual([]);
    expect(await find("dddddd")).toEqual([]);
    await save("bbbbbbb" + "1".repeat(33), false, "second");
    expect(await find("BBBBBBB")).toEqual(["first", "second"]);
    await save(rebased, false, "second");
    expect(await find(rebased)).toEqual(["first", "second"]);
    expect(await db.run((q) => q.all(q.orm.select().from(q.t.workCommit)))).toHaveLength(5);
  });
});

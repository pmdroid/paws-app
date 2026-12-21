import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { auditWorkspaceAccessSteps, insertIssueVmSteps, type Db } from "../src/db";
import { itemIssueVmAttemptsSteps } from "../src/issue-vm";
import { describePglite, seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";

const NOW = 1_000_000;
const handles: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});

function vm(db: Db, itemId: string, now: number) {
  return db.run((q) =>
    insertIssueVmSteps(q, {
      workspaceId: "workspace",
      memberUserId: "member",
      itemId,
      provider: "exe-dev",
      now,
    }),
  );
}

describePglite((connect) => {
  test("the issue page reads every VM of the item, failed ones redacted and kept", async () => {
    const handle = await connect();
    handles.push(handle);
    const db = handle.db;
    await withoutForeignKeys(db);
    expect(await db.run((q) => itemIssueVmAttemptsSteps(q, "item"))).toEqual([]);

    const failed = await vm(db, "item", NOW);
    await seed(db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({
          state: "failed",
          stateAt: NOW + 600_000,
          providerVmAt: NOW + 60_000,
          packagesAt: NOW + 120_000,
          failure:
            "\n  runner install failed: token=ghs_abcdefghijklmnopqrstuvwxyz0123456789\nstack line",
        })
        .where(eq(q.t.issueVm.id, failed)),
    );
    const replacement = await vm(db, "item", NOW + 700_000);
    await db.run((q) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: "workspace",
        userId: "member",
        action: "issue_vm_reused",
        subject: `${replacement}:item`,
        now: NOW + 710_000,
      }),
    );
    await vm(db, "other", NOW + 800_000);

    const attempts = await db.run((q) => itemIssueVmAttemptsSteps(q, "item"));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      attempt: 1,
      provider: "exe-dev",
      state: "failed",
      requestedAt: NOW,
      createdAt: NOW + 60_000,
      packagesAt: NOW + 120_000,
      runnerInstallAt: null,
      runnerOnlineAt: null,
      reusedAt: null,
      endedAt: NOW + 600_000,
    });
    expect(attempts[0]!.name).toBe(`paws-iv-${failed.toLowerCase()}`);
    expect(attempts[0]!.failure).toStartWith("runner install failed: token=");
    expect(attempts[0]!.failure).not.toContain("ghs_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(attempts[0]!.failure).not.toContain("stack line");
    expect(attempts[1]).toMatchObject({
      attempt: 2,
      state: "creating",
      reusedAt: NOW + 710_000,
      endedAt: null,
      failure: null,
      // The provider has not created this VM yet, so it has no name.
      name: null,
    });
  });
});

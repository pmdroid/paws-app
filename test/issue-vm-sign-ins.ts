import { isNotNull } from "drizzle-orm";
import { recordRunnerSignInsSteps, type Db } from "../src/db";

// Why: A sleep waits for this heartbeat, which a real runner sends after its last turn and cleanup.
export async function issueVmRunnersSignedOut(db: Db, at: number) {
  const vms = await db.run((q) =>
    q.all(
      q.orm
        .selectDistinct({
          runnerId: q.t.issueVm.runnerId,
          workspaceId: q.t.issueVm.workspaceId,
          memberUserId: q.t.issueVm.memberUserId,
        })
        .from(q.t.issueVm)
        .where(isNotNull(q.t.issueVm.runnerId)),
    ),
  );
  for (const { runnerId, workspaceId, memberUserId } of vms) {
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.runner)
          .values({
            id: runnerId!,
            workspaceId,
            ownerUserId: memberUserId,
            name: runnerId!,
            status: "active",
            createdAt: 0,
            lastSeenAt: at,
          })
          .onConflictDoNothing(),
      ),
    );
    await db.run((q) => recordRunnerSignInsSteps(q, runnerId!, [], at));
  }
}

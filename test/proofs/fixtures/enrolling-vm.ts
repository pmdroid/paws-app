import * as data from "../../../src/db";
import type { createFakeIssueVmDriver } from "../../../src/issue-vm";
import { workspaceId as newId } from "../../../src/workspace";
import { currentRunnerHost, reportFixtureBindings } from "../../pglite-fixtures";

/* Why: A real VM enrolls its own runner while it boots. The fake driver has no guest to do that. */
export function enrollingVmDriver(
  db: data.Db,
  driver: ReturnType<typeof createFakeIssueVmDriver>,
  owner: { workspaceId: string; userId: string },
  repositories: readonly string[],
) {
  const { workspaceId, userId } = owner;
  const now = Date.now();
  const runnerId = newId(now);
  return {
    runnerId,
    driver: {
      ...driver,
      async create(...[id, call]: Parameters<typeof driver.create>) {
        await driver.create(id, call);
        const enrollment = { name: "paws-iv-" + id.toLowerCase(), tokenHash: "fixture", now };
        await db.transaction(function* (q) {
          yield* data.createRunnerEnrollmentSteps(q, {
            ...enrollment,
            id: newId(now),
            workspaceId,
            userId,
            expiresAt: now + 600000,
            issueVmId: id,
          });
          yield* data.enrollRunnerSteps(q, {
            ...enrollment,
            runnerId,
            certificate: {
              fingerprint: "fake",
              serial: "1",
              pem: "pem",
              notBefore: now,
              notAfter: now + 600000,
            },
          });
          yield* data.noteRunnerSeenSteps(q, runnerId, now);
          yield* q.exec(currentRunnerHost(q, runnerId, now));
          yield* data.recordRunnerRepositoriesSteps(q, runnerId, [...repositories], now);
        });
        await reportFixtureBindings(db, workspaceId, runnerId, now);
      },
    },
  };
}

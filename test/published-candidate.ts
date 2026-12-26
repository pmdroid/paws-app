import { eq } from "drizzle-orm";
import type { Db } from "../src/db";
import type { RunPublication } from "../src/runner-protocol";
import { workspaceId as newId } from "../src/workspace";

// Why: What Paws keeps once its publish job has answered for the commits that a run handed over.
export async function answeredCandidate(
  db: Db,
  { runId, generation }: { runId: string; generation: number },
  candidateSha: string,
  publication: RunPublication = { state: "published", head: candidateSha },
) {
  await db.run(function* (q) {
    const { runBundle, runnerWork, run } = q.t;
    const work = yield* q.one(
      q.orm
        .select({
          workspaceId: runnerWork.workspaceId,
          commandId: runnerWork.commandId,
          itemId: run.itemId,
        })
        .from(runnerWork)
        .innerJoin(run, eq(run.id, runnerWork.runId))
        .where(eq(runnerWork.runId, runId)),
    );
    if (!work) throw new Error("The run has no runner work");
    yield* q.exec(
      q.orm
        .insert(runBundle)
        .values({
          ...work,
          ...{ id: newId(), repository: "acme/fixture", runId, generation },
          ...{ kind: "candidate", sequence: 0, status: "ready", candidateSha, publication },
          ...{ reservedAt: 0, createdAt: 0, readyAt: 0 },
        })
        .onConflictDoNothing(),
    );
  });
}

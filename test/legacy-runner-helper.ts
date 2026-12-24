import {
  insertRunnerHelperSteps,
  runnerHelperAvailabilitySteps,
  usableRunnerSteps,
  type Db,
} from "../src/db";
import { runnerHelperLifetime, type RunnerProfile } from "../src/runner-protocol";

// A command already issued by an older server when the current one takes over.
export async function legacyHelper(
  db: Db,
  runnerId: string,
  sessionId: string,
  issuedAt: number,
  purpose: "classify" | "select_repository" = "classify",
  profile: RunnerProfile = { agent: "claude", model: null },
) {
  return db.transaction(function* (q) {
    const { workspaceId, fence } = (yield* usableRunnerSteps(q, runnerId))!;
    if ((yield* runnerHelperAvailabilitySteps(q, runnerId, issuedAt, true)).held)
      throw new Error("Runner is busy");
    const id = crypto.randomUUID();
    const expiresAt = issuedAt + runnerHelperLifetime(purpose);
    const row = { id, runnerId, workspaceId, sessionId, sessionGeneration: 0, purpose, expiresAt };
    const command = { ...row, type: "helper" as const, profile, prompt: "Old request", issuedAt };
    const envelope = JSON.stringify({
      payload: Buffer.from(JSON.stringify(command)).toString("base64url"),
    });
    yield* insertRunnerHelperSteps(q, { ...row, runnerFence: fence, envelope });
    return command;
  });
}

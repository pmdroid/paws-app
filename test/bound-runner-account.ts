import { type SupportedAgent } from "../src/core";
import * as database from "../src/db";
import { runnerHostVersionSteps } from "../src/db";
import { RUNNER_OPENCODE_MEMORY_PROTOCOL } from "../src/runner-protocol";
import {
  bindFixtureAccounts,
  CURRENT_RUNNER_RELEASE,
  offerFixtureModels,
  seed,
  shareIssueVmRunners,
} from "./pglite-fixtures";
import { answeredCandidate } from "./published-candidate";
/* Why: Paws gives work only to issue VM runners. */
export async function boundPlacementAccounts(db: database.Db) {
  await seed(db, (q) => q.orm.update(q.t.runner).set({ isolation: "issue_vm" }));
  await shareIssueVmRunners(db);
  await bindFixtureAccounts(db);
  const rows = await db.run((q) => q.all(q.orm.select().from(q.t.runner)));
  for (const row of rows)
    if ((await db.run((q) => runnerHostVersionSteps(q, row.id))) === null)
      await database.recordRunnerHostStatus(
        db,
        row.id,
        { runnerVersion: CURRENT_RUNNER_RELEASE },
        row.createdAt,
      );
  for (const policy of await db.run((q) => q.all(q.orm.select().from(q.t.runnerAgentPolicy))))
    await offerFixtureModels(db, policy.runnerId, policy.agent, ["model"]);
}
export function* boundAccountSteps(q: database.Q, runnerId: string) {
  const runner = yield* database.getRunnerSteps(q, runnerId);
  const row =
    runner &&
    (yield* database.listAgentBindingsSteps(q, runner.workspaceId)).find(
      (binding) => binding.runnerId === runnerId,
    );
  if (!row) throw new Error("Missing fixture binding");
  return { accountId: row.accountId, bindingId: row.id, named: true };
}
export function boundHeartbeat(
  db: database.Db,
  work: ReturnType<typeof import("../src/runner-work").createRunnerWork>,
) {
  const heartbeat = work.heartbeat;
  work.heartbeat = async (...args) => {
    const runner = await db.run((q) => database.getRunnerSteps(q, args[0]));
    const bindings = runner ? await database.listAgentBindings(db, runner.workspaceId) : [];
    args[11] = {
      protocol: RUNNER_OPENCODE_MEMORY_PROTOCOL,
      bindings: bindings
        .filter((b) => b.runnerId === args[0])
        .map((b) => ({ bindingId: b.id, agent: b.agent as SupportedAgent })),
    };
    return heartbeat(...args);
  };
}
export function boundResultSubmissions(
  db: database.Db,
  results: ReturnType<typeof import("../src/runner-results").createRunnerResults>,
  health: ReturnType<typeof import("../src/runner-health").createRunnerHealth>,
) {
  async function echo<T extends { commandId: string }>(result: T): Promise<T> {
    const account = await db.run((q) => database.commandAccountSteps(q, result.commandId));
    return account?.named
      ? { ...result, account: { accountId: account.accountId, bindingId: account.bindingId } }
      : result;
  }
  const submit = results.submit;
  // Why: A runner names a commit only once Paws has published it.
  results.submit = async (input) => {
    const { candidateSha } = input.result;
    if (candidateSha) await answeredCandidate(db, input, candidateSha);
    return submit({ ...input, result: await echo(input.result) });
  };
  const probe = health.submit;
  health.submit = async (runnerId, result) => probe(runnerId, await echo(result));
}

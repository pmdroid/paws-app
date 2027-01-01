import { RestorableAgentSchema } from "../agent-sessions";
import {
  agentFacts,
  currentRunnerAgentVersionSteps,
  currentVmSessionSteps,
  isIssueVmTargetSteps,
  lastRunCommandAccountSteps,
  latestSealedSnapshotSteps,
  runnerTargetForRestoreSteps,
  workAccountPolicySteps,
  type Q,
  type Steps,
} from "../db";
import { sessionHolderSteps, type PlacementAccount } from "../runner-placement";
import type { RunnerCommand } from "../runner-protocol";

type RestoreSession = NonNullable<Extract<RunnerCommand, { type: "run" }>["restoreSession"]>;

export type SessionRestoreFailure =
  | "no_snapshot"
  | "other_account"
  | "not_installed"
  | "download"
  | "integrity"
  | "unpack"
  | "load";

export type SessionRestorePlan =
  | {
      eligible: true;
      restoreSession: RestoreSession;
      commitSha: string;
      turn: number;
      sourceRunnerId: string;
      targetVersion: string;
    }
  | { eligible: false; failure: SessionRestoreFailure };

export type SessionRestoreInput = {
  runId: string;
  agent: string;
  targetRunnerId: string;
  targetAccount?: { accountId: string; named: boolean };
};

export function* planSessionRestoreSteps(
  q: Q,
  input: SessionRestoreInput,
): Steps<SessionRestorePlan> {
  const snapshot = yield* latestSealedSnapshotSteps(q, input.runId);
  if (
    !snapshot ||
    !RestorableAgentSchema.safeParse(snapshot.agent).success ||
    snapshot.agent !== input.agent ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(snapshot.sessionId)
  )
    return { eligible: false, failure: "no_snapshot" };
  const target = yield* runnerTargetForRestoreSteps(q, input.targetRunnerId);
  if (!target) return { eligible: false, failure: "other_account" };
  const policy = yield* workAccountPolicySteps(q, {
    workspaceId: target.workspaceId,
    requesterId: snapshot.ownerUserId,
  });
  if (!policy.carriesPayer({ ownerId: target.ownerUserId }))
    return { eligible: false, failure: "other_account" };
  const source = yield* lastRunCommandAccountSteps(q, input.runId, snapshot.generation);
  const sourceNamed = source?.named === 1;
  const targetNamed = input.targetAccount?.named === true;
  if (
    sourceNamed !== targetNamed ||
    (sourceNamed && source!.accountId !== input.targetAccount!.accountId)
  )
    return { eligible: false, failure: "other_account" };
  if (
    agentFacts(q, input.agent)?.turnDatabase === true &&
    (yield* isIssueVmTargetSteps(q, input.targetRunnerId)) &&
    !(yield* currentVmSessionSteps(
      q,
      input.runId,
      snapshot.generation,
      targetNamed ? input.targetAccount?.accountId : undefined,
    ))
  )
    return { eligible: false, failure: "no_snapshot" };
  const installed = yield* currentRunnerAgentVersionSteps(q, input.targetRunnerId, snapshot.agent);
  if (installed === null) return { eligible: false, failure: "not_installed" };
  return {
    eligible: true,
    restoreSession: {
      generation: snapshot.generation,
      agent: snapshot.agent as RestoreSession["agent"],
      agentVersion: snapshot.agentVersion,
      sessionId: snapshot.sessionId,
      sha256: snapshot.sha256,
      sizeBytes: snapshot.sealedSize,
    },
    commitSha: snapshot.commitSha,
    turn: snapshot.turn,
    sourceRunnerId: snapshot.runnerId,
    targetVersion: installed,
  };
}

export function restoreForRun(runId: string, agent: string) {
  return function* (q: Q, targetRunnerId: string, targetAccount?: PlacementAccount) {
    const plan = yield* planSessionRestoreSteps(q, { runId, agent, targetRunnerId, targetAccount });
    return plan.eligible
      ? { sameVersion: plan.restoreSession.agentVersion === plan.targetVersion }
      : null;
  };
}

/* Invariant: How an agent's next turn goes on with its conversation on the chosen runner: the session that is still
 * there, or the saved one that has to be restored. Neither means a new session.
 */
export function* sessionOnRunnerSteps(
  q: Q,
  turn: {
    itemId: string;
    runId: string;
    agent: string;
    runner: { id: string; account?: PlacementAccount };
    previousRunnerId?: string;
    /* Why: A turn that failed on this runner starts over there. */
    excluded?: readonly string[];
  },
): Steps<{ here?: string; restore?: SessionRestorePlan; replacedEachTurn: boolean }> {
  const { itemId, runId, agent, runner, previousRunnerId, excluded = [] } = turn;
  const replacedEachTurn =
    agentFacts(q, agent)?.turnDatabase === true && (yield* isIssueVmTargetSteps(q, runner.id));
  const restore =
    previousRunnerId && (replacedEachTurn || previousRunnerId !== runner.id)
      ? yield* planSessionRestoreSteps(q, {
          ...{ runId, agent, targetRunnerId: runner.id },
          ...(runner.account ? { targetAccount: runner.account } : {}),
        })
      : undefined;
  const mayBeHere =
    !replacedEachTurn &&
    !excluded.includes(runner.id) &&
    (!previousRunnerId || previousRunnerId === runner.id);
  const holder = mayBeHere ? yield* sessionHolderSteps(q, itemId) : undefined;
  const here =
    holder?.runnerId === runner.id &&
    holder.agent === agent &&
    (runner.account === undefined || holder.bindingId === runner.account.bindingId)
      ? holder.sessionId
      : undefined;
  return { ...(here ? { here } : {}), ...(restore ? { restore } : {}), replacedEachTurn };
}

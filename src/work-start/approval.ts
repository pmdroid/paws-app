import { isTerminalWorkItemState } from "../core";
import {
  applyWorkItemEventSteps,
  clearMcpWorkStartRequestSteps,
  connectedRepositorySteps,
  getWorkItemSteps,
  mcpWorkOriginSteps,
  recordWorkStartAuditSteps,
  workStartSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartAuditAction,
  type WorkStartWayIn,
} from "../db";
import { journalCaught } from "../journal";
import {
  actorRefusalSteps,
  approveWorkSteps,
  settled,
  startWorkSteps,
  type StartActor,
  type StartRefusal,
} from "./start";

/** The one answer for a GitHub read that failed or timed out. */
export const GITHUB_UNCONFIRMED = "GitHub could not confirm access to this repository. Try again.";

/** Why a person's start or dismiss was refused. `github` means GitHub was not read or refused. */
export type DecisionRefusal = { reason: StartRefusal["reason"] | "github"; message: string };

export type ProposedWorkDecision =
  | { ok: true; item: WorkItemRecord }
  | { ok: false; refusal: DecisionRefusal };

/**
 * Whether the GitHub App can read `owner/repo` now, read live from GitHub. False when it can't;
 * throws when GitHub can't be read at all.
 */
export type ReadRepositoryAccess = (repository: string, signal: AbortSignal) => Promise<boolean>;

export type ProposedWorkDecisionInput = {
  actor: StartActor;
  itemId: string;
  wayIn: WorkStartWayIn;
  /** The request version the person saw. A start of a changed request runs nothing. */
  expectedVersion?: number;
  now?: number;
};

const GITHUB_READ_MS = 15_000;

const refused = (reason: DecisionRefusal["reason"], message: string) =>
  ({ ok: false, refusal: { reason, message } }) as const;

const NOT_FOUND = refused("not_found", "Paws has no such work in this workspace.");

type Checked = {
  item: WorkItemRecord;
  version: number;
  needsApproval: boolean;
  approvedVersion: number | null;
  repository: string | null;
  grantId: string | null;
};

/**
 * The checks both decisions share, read now before anything is written: the item belongs to the
 * workspace and is still proposed, the person may act, and its repository is still connected.
 */
function* checkSteps(
  q: Q,
  input: ProposedWorkDecisionInput,
  action: WorkStartAuditAction,
): Steps<{ ok: true; checked: Checked } | { ok: false; refusal: DecisionRefusal; audit: boolean }> {
  const start = yield* workStartSteps(q, input.itemId);
  const item = start ? yield* getWorkItemSteps(q, input.itemId) : null;
  if (!start || !item || start.workspaceId !== input.actor.workspaceId)
    return { ...NOT_FOUND, audit: false };
  const origin = yield* mcpWorkOriginSteps(q, input.itemId);
  const checked: Checked = {
    item,
    version: start.version,
    needsApproval: start.needsApproval,
    approvedVersion: start.approvedVersion,
    repository: start.repository,
    grantId: origin?.startRequest?.grantId ?? origin?.grantId ?? null,
  };
  const deny = (refusal: DecisionRefusal) => ({ ok: false as const, refusal, audit: true });
  if (item.state !== "proposed" || start.startedAt !== null)
    return deny({
      reason: "not_proposed",
      message:
        start.startedAt !== null
          ? "This work already started."
          : isTerminalWorkItemState(item.state)
            ? "This work was closed before it started."
            : "This work is not waiting to start.",
    });
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return deny(actor);
  if (action === "start" && start.repository !== null) {
    const binding = yield* connectedRepositorySteps(q, input.actor.workspaceId, start.repository);
    if (binding === null)
      return deny({
        reason: "repository",
        message: `${start.repository} is no longer connected to this workspace.`,
      });
  }
  return { ok: true, checked };
}

async function audit(
  store: Db,
  input: ProposedWorkDecisionInput,
  action: WorkStartAuditAction,
  grantId: string | null,
  refusal: DecisionRefusal | null,
): Promise<void> {
  await store.run((q) => auditSteps(q, input, action, grantId, refusal));
}

function* auditSteps(
  q: Q,
  input: ProposedWorkDecisionInput,
  action: WorkStartAuditAction,
  grantId: string | null,
  refusal: DecisionRefusal | null,
): Steps<void> {
  yield* recordWorkStartAuditSteps(q, {
    workspaceId: input.actor.workspaceId,
    itemId: input.itemId,
    userId: input.actor.userId,
    action,
    wayIn: input.wayIn,
    grantId,
    outcome: refusal ? "denied" : "allowed",
    reason: refusal?.reason ?? null,
    now: input.now ?? Date.now(),
  });
}

/** A refusal thrown out of a decision's transaction, so what it wrote rolls back. */
class Refused extends Error {
  constructor(readonly refusal: DecisionRefusal) {
    super(refusal.message);
  }
}

/** Read the shared checks; a refusal of a visible item is audited before it is returned. */
async function precheck(
  store: Db,
  input: ProposedWorkDecisionInput,
  action: WorkStartAuditAction,
): Promise<{ ok: true; checked: Checked } | { ok: false; refusal: DecisionRefusal }> {
  const result = await store.run((q) => checkSteps(q, input, action));
  if (result.ok) return result;
  if (result.audit) {
    const origin = await store.run((q) => mcpWorkOriginSteps(q, input.itemId));
    await audit(store, input, action, origin?.grantId ?? null, result.refusal);
  }
  return { ok: false, refusal: result.refusal };
}

async function decided(
  store: Db,
  input: ProposedWorkDecisionInput,
  action: WorkStartAuditAction,
  grantId: string | null,
  steps: (q: Q) => Steps<WorkItemRecord>,
): Promise<ProposedWorkDecision> {
  try {
    return { ok: true, item: await settled(store, steps) };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    await audit(store, input, action, grantId, error.refusal);
    return { ok: false, refusal: error.refusal };
  }
}

/**
 * A person starts proposed work. Before anything is written it reads, now, that they may act and
 * that the repository is still connected and readable by the GitHub App; a GitHub read that fails
 * refuses with `GITHUB_UNCONFIRMED`. The start command then starts it once and makes the person
 * its owner, approving the current request first where one waits for an approval. A waiting MCP
 * start request is cleared, and the start or the refusal is audited.
 */
export async function startProposedWork(
  store: Db,
  input: ProposedWorkDecisionInput & { readRepository: ReadRepositoryAccess },
): Promise<ProposedWorkDecision> {
  const check = await precheck(store, input, "start");
  if (!check.ok) return check;
  const { repository, grantId } = check.checked;
  if (repository !== null) {
    let readable: boolean;
    try {
      readable = await input.readRepository(repository, AbortSignal.timeout(GITHUB_READ_MS));
    } catch (caughtError) {
      journalCaught(caughtError, "work-start.startProposedWork.readRepository", input.itemId);
      const refusal = { reason: "github" as const, message: GITHUB_UNCONFIRMED };
      await audit(store, input, "start", grantId, refusal);
      return { ok: false, refusal };
    }
    if (!readable) {
      const refusal = {
        reason: "github" as const,
        message: `The GitHub App can no longer read ${repository}. Check Workspace › Integrations.`,
      };
      await audit(store, input, "start", grantId, refusal);
      return { ok: false, refusal };
    }
  }
  const expectedVersion = input.expectedVersion ?? check.checked.version;
  const now = input.now ?? Date.now();
  return decided(store, input, "start", grantId, function* (q) {
    const start = yield* workStartSteps(q, input.itemId);
    if (start?.needsApproval && start.approvedVersion !== start.version) {
      const approved = yield* approveWorkSteps(q, {
        actor: input.actor,
        itemId: input.itemId,
        version: expectedVersion,
        now,
      });
      if (!approved.ok) throw new Refused(approved.refusal);
    }
    const started = yield* startWorkSteps(q, {
      actor: input.actor,
      itemId: input.itemId,
      expectedVersion,
      now,
    });
    if (!started.ok) throw new Refused(started.refusal);
    if (!started.started)
      throw new Refused({ reason: "not_proposed", message: "This work already started." });
    yield* clearMcpWorkStartRequestSteps(q, input.itemId);
    yield* auditSteps(q, input, "start", grantId, null);
    return started.item;
  });
}

/** A person dismisses proposed work: it is cancelled, a waiting MCP start is cleared and audited. */
export async function dismissProposedWork(
  store: Db,
  input: ProposedWorkDecisionInput,
): Promise<ProposedWorkDecision> {
  const check = await precheck(store, input, "dismiss");
  if (!check.ok) return check;
  const { grantId } = check.checked;
  const now = input.now ?? Date.now();
  return decided(store, input, "dismiss", grantId, function* (q) {
    const again = yield* checkSteps(q, input, "dismiss");
    if (!again.ok) throw new Refused(again.refusal);
    if (input.expectedVersion !== undefined && input.expectedVersion !== again.checked.version)
      throw new Refused({
        reason: "changed",
        message: "The work changed after you looked at it. Check it again first.",
      });
    const item = yield* applyWorkItemEventSteps(q, input.itemId, "cancel", {
      actor: input.actor.userId,
      reason: "dismissed",
      now,
    });
    yield* clearMcpWorkStartRequestSteps(q, input.itemId);
    yield* auditSteps(q, input, "dismiss", grantId, null);
    return item;
  });
}

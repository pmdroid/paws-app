import {
  type AgentSignInNeed,
  RunnerCapacityWait,
  RunnerModelUnavailable,
  RunnerSetupRequired,
  type RunnerSetupNeed,
  RunnerUnavailableError,
  UserFacingError,
} from "../core";
import {
  agentLabel,
  anyActiveRunnerSteps,
  followWorkspacePayerSteps,
  getWorkItemSteps,
  itemOwnerScopeRowSteps,
  itemStartedRunnerWorkSteps,
  latestItemIssueVmSteps,
  missingModelOptions,
  onlineMemberRunnersSteps,
  prioritySlotsReservedSteps,
  providerLabel,
  ranTurnOnSteps,
  RUNNER_FULL,
  runnerHasCapacitySteps,
  runnerNameSteps,
  runnerOccupancySteps,
  runnerRejectionsLine,
  runnerSlotsHeldBetweenCommandsSteps,
  unassignedRunnerReservationsSteps,
  usageLimitResetSteps,
  workPayerSteps,
  workspaceKeyWaitLine,
  type AgentUse,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import {
  isInRunnerScope,
  itemSignInNeedSteps,
  quotaOnlyRefusal,
  SESSION_GRACE_MS,
  sessionPreferenceSteps,
  type PlacementCandidate,
  type PlacementRefusal,
  type PlacementRequest,
  type RunnerPlacement,
} from "../runner-placement";
import { accountLimits, busyRunners, modelMissWait, waitsOutRefusals } from "./model-wait";
import { USAGE_LIMIT_RESUME_SLACK_MS, UsageLimitPause, type UsageLimit } from "./usage-limit";

/* Invariant: What placement said about each runner, so the wait or the refusal can name it. */
export type HeardRunners = { rejected: PlacementRefusal[]; offered: string[]; untils: number[] };

/* Why: Whoever catches it decides by the codes. The details are only for people. */
export class NoRunnerError extends UserFacingError {
  constructor(
    readonly agent: string,
    readonly refusals: readonly Pick<PlacementRefusal, "runnerId" | "code" | "eligibilityReason">[],
    readonly details: readonly string[],
  ) {
    const message = `No runner can run ${agent} for this issue right now: ${details.join("; ")}. Check runner availability and usage limits, then retry.`;
    super(message, { cause: new RunnerUnavailableError(message) });
  }
}

export const heardNothing = (): HeardRunners => ({ rejected: [], offered: [], untils: [] });

type PlacedRequest = PlacementRequest & { itemId: string };

/* Invariant: Finds the runner and the account for an agent's turn, or says what the work waits for. It reserves nothing:
 * whoever sends the command counts the slots again in the transaction that takes one.
 */
export function createAgentPlaces(options: {
  store: Db;
  placement?: RunnerPlacement;
  now?: () => number;
  /* Why: A run that is being placed right now waits for no other runner. */
  placing?: (runId: string) => Promise<boolean>;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  function usageLimitReset(agent: string, sessionId: string | null) {
    return store.run((q) => usageLimitResetSteps(q, agent, sessionId, now()));
  }
  async function runnerName(runnerId: string) {
    return (await store.run((q) => runnerNameSteps(q, runnerId))) ?? "the runner";
  }
  async function offered(
    runId: string,
    placement: PlacementRequest,
    heard: HeardRunners,
  ): Promise<readonly PlacementCandidate[]> {
    let candidates: readonly PlacementCandidate[] = options.placement
      ? await options.placement.candidates({
          ...placement,
          reserved: await unassigned(runId),
          onRejected: (refusal) => {
            if (!isInRunnerScope(refusal.eligibilityReason)) return;
            heard.rejected.push(refusal);
            if (refusal.until !== undefined) heard.untils.push(refusal.until);
          },
        })
      : await store.run((q) => onlineMemberRunnersSteps(q, now() - 60_000));
    if (!options.placement) {
      const { priority, waiting } = await store.run(function* (q) {
        return yield* sessionPreferenceSteps(
          q,
          store,
          { ...placement, reserved: yield* unassignedSteps(q, runId) },
          candidates,
          now(),
          runId,
        );
      });
      candidates = [...candidates].sort((a, b) => priority(a.id) - priority(b.id));
      if (waiting) candidates = candidates.slice(0, 1);
    }
    placement.signal?.throwIfAborted();
    heard.offered.push(...new Set(candidates.map((runner) => runner.id)));
    return candidates;
  }
  function* fullSteps(
    q: Q,
    itemId: string,
    runId: string,
    runnerId: string,
  ): Steps<Omit<PlacementRefusal, "runnerId"> | null> {
    const { capacity, occupied } = yield* runnerOccupancySteps(q, runnerId, now(), runId);
    const pending = (yield* unassignedSteps(q, runId)).get(runnerId) ?? 0;
    const between = yield* runnerSlotsHeldBetweenCommandsSteps(q, runnerId, now(), runId);
    const holders = yield* runnerSlotsHeldBetweenCommandsSteps(q, runnerId, now());
    const reservedSlots = yield* prioritySlotsReservedSteps(q, runnerId, itemId, now());
    const holdsOwnSlot = holders > between && occupied + pending < capacity;
    return holdsOwnSlot || occupied + pending + between + reservedSlots < capacity
      ? null
      : {
          code: "no_free_capacity",
          detail: `${RUNNER_FULL} (work ${occupied}, unassigned ${pending}, between commands ${between}, reserved ${reservedSlots} of ${capacity})`,
        };
  }
  /* Why: Nothing here holds a slot, so a runner that filled up in between only makes the next one the choice. */
  async function withRoom(placement: PlacedRequest): Promise<readonly PlacementCandidate[]> {
    const { itemId } = placement;
    const heard = heardNothing();
    const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId ?? "";
    const free: PlacementCandidate[] = [];
    for (const candidate of await offered(runId, placement, heard)) {
      const full = await store.run((q) => fullSteps(q, itemId, runId, candidate.id));
      if (full) heard.rejected.push({ runnerId: candidate.id, ...full });
      else free.push(candidate);
    }
    return free.length ? free : await refused(itemId, placement, heard);
  }
  /* Invariant: Always throws: a wait, a setup that a person has to finish, or that nothing can do it. */
  async function refused(
    itemId: string,
    placement: PlacementRequest,
    { rejected, offered: offers, untils }: HeardRunners,
    limit?: UsageLimit,
  ): Promise<never> {
    const details: string[] = [];
    const names = new Map<string, string>();
    for (const runnerId of new Set(rejected.map((refusal) => refusal.runnerId))) {
      const reasons = rejected.filter((refusal) => refusal.runnerId === runnerId);
      const name = await store.run((q) => runnerNameSteps(q, runnerId));
      if (!name) continue;
      names.set(runnerId, name);
      const line = `${name}: ${reasons.map(({ detail }) => detail).join(", ")}`;
      details.push(line);
    }
    if (!details.length) details.push("no runners in the task workspace");
    console.warn("Runner placement failed", {
      itemId,
      role: placement.role,
      purpose: placement.purpose,
      rejected: rejected.map(({ runnerId, detail }) => ({ runnerId, detail })),
    });
    const busy = [...new Set([...busyRunners(rejected)])];
    const busyRunnersForWait = { ids: busy, names: busy.flatMap((id) => names.get(id) ?? []) };
    const agent = placement.profile?.agent;
    const model = placement.profile?.model;
    const alternatives = offers.length ? null : missingModelOptions(rejected);
    if (agent && model && alternatives)
      throw new RunnerModelUnavailable(placement.role, agent, model, alternatives, details);
    const placementReasons = [runnerRejectionsLine(details)];
    const need =
      offers.length === 0 ? ((await options.placement?.setupNeed?.(placement)) ?? null) : null;
    const unpaid = await payerNeed(itemId, need);
    if (unpaid) throw await signInWait(itemId, unpaid, placement.role);
    if (agent && !offers.length && rejected.some(({ code }) => code === "not_signed_in")) {
      const vm = await store.run((q) => latestItemIssueVmSteps(q, itemId));
      if (
        vm?.runnerId &&
        vm.state === "awake" &&
        rejected.some(({ runnerId, code }) => runnerId === vm.runnerId && code === "not_signed_in")
      )
        throw new NoRunnerError(
          agent,
          [{ runnerId: vm.runnerId, code: "not_signed_in" }],
          [`${await runnerName(vm.runnerId)}: agent not signed in`],
        );
    }
    if (!busy.length && offers.length && !limit && waitsOutRefusals(rejected))
      throw new RunnerCapacityWait([], undefined, placementReasons);
    if (!busy.length && !offers.length && rejected.some(({ code }) => code === "runner_fault"))
      throw new RunnerCapacityWait([], undefined, placementReasons, false, [], undefined, true);
    if (need && !(await startedWork(itemId))) {
      // Why: Setup is complete when Paws can make a VM. A setup hold would wait for a runner that nobody starts.
      if (need.reason === "no-runner" && (await options.placement?.canCreateIssueVm?.(placement)))
        throw new NoRunnerError(
          agent ?? "the agent",
          rejected.filter(({ runnerId }) => names.has(runnerId)),
          details,
        );
      throw new RunnerSetupRequired(need);
    }
    const accountCheck = untils.filter((until) => until > now()).sort((a, b) => a - b)[0];
    const resetsAt = agent
      ? (accountCheck ??
        (await usageLimitReset(
          agent,
          (await store.run((q) => getWorkItemSteps(q, itemId)))?.sessionKey ?? null,
        )))
      : null;
    const heldForSession =
      (placement.previousRunnerId ?? placement.session?.runnerId) !== undefined &&
      offers.length === 1 &&
      offers[0] === (placement.previousRunnerId ?? placement.session?.runnerId);
    const modelProbeRunners = rejected
      .filter(({ code }) => code === "model_not_offered")
      .map(({ runnerId }) => runnerId);
    const modelWait = Boolean(busy.length === 0 && agent && model && modelProbeRunners.length);
    if (
      (resetsAt === null || heldForSession || busy.length > 0) &&
      (busy.length > 0 ||
        (offers.length === 0 && (await store.run((q) => anyActiveRunnerSteps(q)))))
    )
      throw new RunnerCapacityWait(
        busyRunnersForWait,
        resetsAt === null
          ? heldForSession
            ? SESSION_GRACE_MS
            : undefined
          : Math.min(heldForSession ? SESSION_GRACE_MS : Infinity, Math.max(0, resetsAt - now())),
        placementReasons,
        modelWait,
        accountLimits(rejected),
        agent && modelProbeRunners.length ? { agent, runnerIds: modelProbeRunners } : undefined,
      );
    if (agent && limit && limit.resumeAt > now())
      throw new UsageLimitPause(agent, limit.resumeAt, limit.resetsAt, limit.runnerId);
    if (!agent || resetsAt === null)
      throw new RunnerUnavailableError(
        `No available runner can access this task's repository${agent ? ` with agent ${agent}` : ""} (${details.join("; ")})`,
      );
    throw new UsageLimitPause(
      agent,
      resetsAt + USAGE_LIMIT_RESUME_SLACK_MS,
      resetsAt,
      null,
      quotaOnlyRefusal(rejected.map(({ code }) => code)),
    );
  }
  /* Invariant: The runners that could take this turn now. */
  async function readyRunners(itemId: string, placement: PlacementRequest): Promise<string[]> {
    const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
    if (!options.placement) return [];
    const candidates = await options.placement.candidates({
      ...placement,
      reserved: await unassigned(runId ?? undefined),
    });
    if (!runId || (await options.placing?.(runId))) return [];
    const pending = await unassigned(runId);
    const ready: string[] = [];
    for (const runner of candidates) {
      const free = await store.run(function* (q) {
        const held =
          (yield* runnerSlotsHeldBetweenCommandsSteps(q, runner.id, now(), runId)) +
          (yield* prioritySlotsReservedSteps(q, runner.id, itemId, now()));
        return yield* runnerHasCapacitySteps(
          q,
          runner.id,
          now(),
          runId,
          (pending.get(runner.id) ?? 0) + held,
        );
      });
      if (free) ready.push(runner.id);
    }
    return ready;
  }
  async function modelMissing(
    itemId: string,
    runnerId: string,
    model: string,
    placement: PlacementRequest,
  ) {
    const name = await runnerName(runnerId);
    journal(`item ${itemId} runner ${runnerId} no longer offers model ${model}; placing again`);
    const rejected: PlacementRefusal[] = [];
    const offers = options.placement
      ? await options.placement.candidates({
          ...placement,
          onRejected: (refusal) => {
            if (isInRunnerScope(refusal.eligibilityReason)) rejected.push(refusal);
          },
        })
      : [];
    const alternatives = offers.length ? null : missingModelOptions(rejected);
    const agent = placement.profile?.agent;
    if (agent && placement.profile?.model && alternatives)
      return new RunnerModelUnavailable(
        placement.role,
        agent,
        placement.profile.model,
        alternatives,
        [`${name}: ${agent} doesn't offer ${model}`],
      );
    return modelMissWait(
      rejected,
      offers.map((runner) => runner.id),
      `${name}: the agent no longer offers ${model}`,
    );
  }
  /* Why: Work whose payer changed starts again on accounts that nobody checked for it, so it waits for those like new work does. */
  async function payerNeed(
    itemId: string,
    need: RunnerSetupNeed | null,
  ): Promise<AgentSignInNeed | null> {
    if (need?.reason !== "no-agent-account" && need?.reason !== "sign-in-expired") return null;
    const workspacePays = need.reason === "no-agent-account" ? need.workspace : need.workspaceKey;
    return workspacePays || (await store.run((q) => ranTurnOnSteps(q, itemId, "workspace")))
      ? need
      : null;
  }
  /* Why: Only a person can end this wait, so it spends no recovery and rules out no VM. Closeout and the merge queue keep their state, so there it is a runner wait instead of a hold. */
  async function signInWait(
    itemId: string,
    { agent, provider }: AgentUse,
    role: PlacementRequest["role"],
  ): Promise<Error> {
    const use = { agent, ...(provider ? { provider } : {}) };
    return store.transaction(function* (q) {
      yield* followWorkspacePayerSteps(q, itemId, now());
      const name = provider ? providerLabel(q, provider) : agentLabel(q, agent);
      const workspaceId = (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId ?? "";
      const workspacePays = (yield* workPayerSteps(q, workspaceId, itemId)) === "workspace";
      const found = yield* itemSignInNeedSteps(q, itemId, use);
      const need: AgentSignInNeed | null =
        found?.reason === "no-agent-account" && role === "reviewer"
          ? { ...found, forReviews: true }
          : (found ??
            (workspacePays
              ? { reason: "sign-in-expired", ...use, key: true, workspaceKey: true }
              : null));
      const wait = (line: string, signIn?: AgentSignInNeed) =>
        new RunnerCapacityWait([], undefined, [line], false, [], undefined, true, signIn);
      // Why: The member is signed in already, so the work only has to be placed again.
      if (!need) return wait(`${name}: now on the requester's own account`);
      const state = (yield* getWorkItemSteps(q, itemId))?.state;
      if (state !== "verifying" && state !== "merge_queue") return new RunnerSetupRequired(need);
      return workspacePays
        ? wait(workspaceKeyWaitLine(name))
        : wait(`${name}: waiting for the requester's sign-in`, need);
    });
  }
  function startedWork(itemId: string) {
    return store.run((q) => itemStartedRunnerWorkSteps(q, itemId));
  }
  function unassigned(excludeRunId = "") {
    return store.run((q) => unassignedSteps(q, excludeRunId));
  }
  function unassignedSteps(q: Q, excludeRunId = "") {
    return unassignedRunnerReservationsSteps(q, now(), null, excludeRunId);
  }
  return {
    ...{ offered, withRoom, fullSteps, refused, modelMissing, signInWait, runnerName },
    ...{ readyRunners, unassigned, unassignedSteps },
  };
}

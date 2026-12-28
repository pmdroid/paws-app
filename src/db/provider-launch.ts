import { eq } from "drizzle-orm";
import {
  externalProvider,
  RunnerAccountCapabilitySchema,
  sameProvider,
  type RunnerCommand,
} from "../runner-protocol";
import {
  runnerAccountUnsupportedSteps,
  runnerAgentBindingsSteps,
  getAgentAccountSteps,
  lockAgentAccountSteps,
  runnerSignInsOnDiskSteps,
} from "./agent-accounts";
import { requireAgentId } from "./agent-id";
import type { Q } from "./db";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { availableRunnerIdentitySteps } from "./runners";
import { workAccountPolicySteps } from "./work-account-policy";

export function* providerAccountSteps(
  q: Q,
  command: Extract<RunnerCommand, { type: "run" }>,
  recordAt?: number,
  delivered = false,
) {
  const { runnerId, workspaceId, provider, account, itemId } = command;
  if (!provider || !account) throw new Error("Missing provider binding.");
  const agent = provider.providerId;
  requireAgentId(q, agent, "active");
  const runner = yield* availableRunnerIdentitySteps(q, runnerId);
  const owner = yield* itemOwnerScopeRowSteps(q, itemId);
  if (
    !runner ||
    runner.status !== "active" ||
    runner.workspaceId !== workspaceId ||
    owner?.workspaceId !== workspaceId
  )
    throw new Error("Provider is unavailable to this member.");
  const policy = yield* workAccountPolicySteps(q, {
    workspaceId,
    itemId,
    requesterId: owner.ownerUserId ?? owner.startedBy,
  });
  if (!policy.carriesPayer({ ownerId: runner.userId }))
    throw new Error("Provider is unavailable to this member.");
  yield* lockAgentAccountSteps(q, account.accountId);
  const candidate = (yield* runnerAgentBindingsSteps(q, { workspaceId, runnerId, agent })).find(
    (entry) => entry.binding.id === account.bindingId,
  );
  const identity = yield* getAgentAccountSteps(q, workspaceId, account.accountId);
  if (
    !identity.enabled ||
    identity.removedAt !== null ||
    identity.agent !== agent ||
    !candidate ||
    candidate.binding.accountId !== identity.id ||
    !policy.mayPay(candidate) ||
    !identity.ownerUserId ||
    !policy.carriesPayer({ ownerId: identity.ownerUserId })
  )
    throw new Error("Provider account is unavailable.");
  const c = q.t.runnerAccountCapability;
  const report = yield* q.one(
    q.orm
      .select({ protocol: c.protocol, bindings: c.bindings })
      .from(c)
      .where(eq(c.runnerId, runnerId)),
  );
  const capability = RunnerAccountCapabilitySchema.safeParse(report);
  const plugin = provider.runnerIntegrationId === "plugin";
  if (
    !capability.success ||
    (plugin &&
      !delivered &&
      (yield* runnerAccountUnsupportedSteps(q, runnerId, account.bindingId, agent))) ||
    (!(plugin && !capability.data.bindings.some((b) => b.bindingId === account.bindingId)) &&
      !capability.data.bindings.some(
        (b) =>
          b.bindingId === account.bindingId &&
          b.agent === agent &&
          sameProvider(b.provider, externalProvider(command)),
      )) ||
    (yield* runnerSignInsOnDiskSteps(q, runnerId))
  )
    throw new Error("Upgrade the runner and sign in with a compatible provider binding.");
  if (recordAt !== undefined)
    yield* q.exec(
      q.orm.insert(q.t.runnerCommandAccount).values({
        commandId: command.id,
        workspaceId,
        runnerId,
        agent,
        ...account,
        named: 1,
        recordedAt: recordAt,
      }),
    );
}

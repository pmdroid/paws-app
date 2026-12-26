import { vmProviders } from "../config";
import { auditWorkspaceAccessSteps, readSettingSteps, updateSettingSteps, type Q } from "../db";

const providerIds = (q: Q) => (q.vmProviders ?? vmProviders()).map(({ id }) => id);

const key = (workspaceId: string) => `issue_vm.provider_order:${workspaceId}`;

export function isProviderOrder(q: Q, value: unknown): value is string[] {
  const defaults = providerIds(q);
  return (
    Array.isArray(value) &&
    value.length === defaults.length &&
    defaults.every((name) => value.includes(name))
  );
}

export function* providerOrderSteps(q: Q, workspaceId: string) {
  const stored = yield* readSettingSteps(q, key(workspaceId));
  const available = new Set(providerIds(q));
  const saved = stored?.split(",").filter((id) => available.delete(id)) ?? [];
  return [...saved, ...available];
}

export function* saveProviderOrderSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  order: string[],
  now: number,
) {
  yield* updateSettingSteps(
    q,
    key(workspaceId),
    (stored) => {
      // Why: Keep a missing provider’s slot when another process saves the visible order.
      const old = [...new Set(stored?.split(",").filter(Boolean))];
      let next = 0;
      return [
        ...old.map((id) => (order.includes(id) ? order[next++]! : id)),
        ...order.slice(next),
      ].join(",");
    },
    now,
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "settings.issue_vm_provider_order",
    subject: `Set cloud issue VM order to ${order.join(", ")}`,
    now,
  });
}

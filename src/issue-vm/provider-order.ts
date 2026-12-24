import {
  ISSUE_VM_PROVIDERS,
  auditWorkspaceAccessSteps,
  readSettingSteps,
  updateSettingSteps,
  type Q,
} from "../db";

const defaults = ISSUE_VM_PROVIDERS.filter((name) => name !== "host");
type Cloud = (typeof defaults)[number];

const key = (workspaceId: string) => `issue_vm.provider_order:${workspaceId}`;

export function isProviderOrder(value: unknown): value is Cloud[] {
  return (
    Array.isArray(value) &&
    value.length === defaults.length &&
    defaults.every((name) => value.includes(name))
  );
}

export function* providerOrderSteps(q: Q, workspaceId: string) {
  const stored = yield* readSettingSteps(q, key(workspaceId));
  const order = stored?.split(",");
  return isProviderOrder(order) ? order : defaults;
}

export function* saveProviderOrderSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  order: Cloud[],
  now: number,
) {
  yield* updateSettingSteps(q, key(workspaceId), () => order.join(","), now);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "settings.issue_vm_provider_order",
    subject: `Set cloud issue VM order to ${order.join(", ")}`,
    now,
  });
}

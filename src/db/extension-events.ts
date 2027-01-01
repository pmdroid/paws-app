import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Q } from "./db";
import { jsonField } from "./json-text";
import {
  deleteSettingSteps,
  readSettingsByPrefixSteps,
  readSettingSteps,
  updateSettingSteps,
} from "./settings";

const failure = z.object({
  event: z.string(),
  at: z.number(),
  attempt: z.number(),
  reason: z.string(),
  /* Invariant: False once Paws gave up on the event. */
  again: z.boolean(),
});
export type ExtensionFailure = z.infer<typeof failure>;

const PREFIX = "extension-failure.v1:";
type Owner = { workspaceId: string; package: string };
const key = (owner: Owner) => `${PREFIX}${owner.package}:${owner.workspaceId}`;

export function* extensionFailureSteps(q: Q, owner: Owner) {
  const value = yield* readSettingSteps(q, key(owner));
  return value === null ? null : failure.parse(JSON.parse(value));
}

/* Security: The outbox and the log only say that the plugin failed. Its own words can quote a finding, so they stand here alone. */
export function* saveExtensionFailureSteps(q: Q, owner: Owner, failed: ExtensionFailure) {
  yield* updateSettingSteps(q, key(owner), () => JSON.stringify(failed), failed.at);
}

export function* forgetExtensionFailuresSteps(q: Q, name: string) {
  for (const saved of (yield* readSettingsByPrefixSteps(q, `${PREFIX}${name}:`)).keys())
    yield* deleteSettingSteps(q, saved);
}

/* Invariant: Without a workspace it ends the plugin's events in all of them. */
export function* endExtensionEventsSteps(
  q: Q,
  { plugin, workspaceId }: { plugin: string; workspaceId?: string },
  reason: string,
) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: reason })
      .where(
        and(
          eq(outbox.target, "extension"),
          eq(outbox.status, "pending"),
          eq(jsonField(outbox.payload, "plugin"), plugin),
          workspaceId === undefined
            ? undefined
            : eq(jsonField(outbox.payload, "workspaceId"), workspaceId),
        ),
      ),
  );
}

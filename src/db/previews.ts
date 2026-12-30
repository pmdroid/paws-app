import { getWorkItemSteps } from "./items";
import { workspaceReachesItemSteps } from "./item-workspace";
import { readSettingSteps, readSettingForUpdateSteps, updateSettingSteps } from "./settings";
import type { Db, Q, Steps } from "./db";

type Preview = {
  itemId: string;
  runId: string;
  state: "starting" | "ready" | "stopped";
  expiresAtMs: number;
  url?: string;
  head?: string;
  checks?: string[];
  approvedBy?: string;
  approvedAt?: number;
  reason?: string;
};
type Event =
  | { type: "preview"; state: Preview["state"]; url?: string; reason?: string }
  | { type: "preview_review"; head: string; checks: string[] };
const key = (item: string, run: string) => "item-preview.v1:" + item + ":" + run;

export function* recordPreviewSteps(
  q: Q,
  itemId: string,
  runId: string,
  event: Event,
  limit: number,
  now: number,
) {
  const id = key(itemId, runId);
  const previous = JSON.parse(
    (yield* readSettingForUpdateSteps(q, id)) ?? "null",
  ) as Preview | null;
  if (event.type === "preview_review" && previous?.state !== "ready") return;
  const next: Preview =
    event.type === "preview_review"
      ? { ...previous!, head: event.head, checks: event.checks }
      : {
          itemId,
          runId,
          state: event.state,
          expiresAtMs:
            event.state === "starting" || !previous ? now + limit * 60000 : previous.expiresAtMs,
          url: event.url,
          reason: event.reason,
        };
  yield* updateSettingSteps(q, id, () => JSON.stringify(next), now);
  if (event.type === "preview" && event.state === "ready" && event.url)
    yield* updateSettingSteps(
      q,
      "network-preview.v1",
      () => JSON.stringify({ at: now, url: new URL(event.url!).origin }),
      now,
    );
  if (event.type === "preview" && event.state === "ready")
    yield* updateSettingSteps(q, "preview-last.v1:" + itemId, () => runId, now);
}

export function* livePreviewSteps(q: Q, itemId: string, runId: string, now: number) {
  const value = yield* readSettingSteps(q, key(itemId, runId));
  const row = value ? (JSON.parse(value) as Preview) : null;
  return row?.state === "ready" && row.url && row.expiresAtMs > now ? row : null;
}
export function approvePreview(
  store: Db,
  viewer: { workspaceId: string; userId: string; sessionIds: readonly string[] },
  input: { itemId: string; runId: string; head: string; url: string },
) {
  return store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, input.itemId);
    if (
      !item ||
      item.currentRunId !== input.runId ||
      !(yield* workspaceReachesItemSteps(q, item, viewer))
    )
      return false;
    const id = key(item.id, input.runId);
    const row = JSON.parse((yield* readSettingForUpdateSteps(q, id)) ?? "null") as Preview | null;
    const now = Date.now();
    if (
      !row ||
      row.state !== "ready" ||
      !row.checks?.length ||
      row.head !== input.head ||
      row.url !== input.url ||
      row.expiresAtMs <= now ||
      row.approvedBy
    )
      return false;
    const saved = { ...row, approvedBy: viewer.userId, approvedAt: now };
    yield* updateSettingSteps(q, id, () => JSON.stringify(saved), now);
    yield* updateSettingSteps(
      q,
      "preview-approval.v1:" + item.id,
      () => JSON.stringify(saved),
      now,
    );
    return true;
  });
}
export function* latestPreviewSteps(q: Q, itemId: string, now: number) {
  const runId = yield* readSettingSteps(q, "preview-last.v1:" + itemId);
  return runId ? { live: yield* livePreviewSteps(q, itemId, runId, now) } : null;
}
/* Invariant: Names the item's latest preview, also after it stopped, so an open request outlives the preview that it shows. */
export function* previewIdentitySteps(q: Q, itemId: string): Steps<string | null> {
  const runId = yield* readSettingSteps(q, "preview-last.v1:" + itemId);
  const row = runId ? yield* readSettingSteps(q, key(itemId, runId)) : null;
  return row ? JSON.stringify([runId, (JSON.parse(row) as Preview).url ?? null]) : null;
}
export function* previewApprovalsSteps(q: Q, itemId: string, task: string) {
  const row = JSON.parse(
    (yield* readSettingSteps(q, "preview-approval.v1:" + itemId)) ?? "null",
  ) as Preview | null;
  return (
    row?.checks?.map((checkId) => ({
      task,
      checkId,
      commit: row.head!,
      url: row.url!,
      approvedAt: new Date(row.approvedAt!).toISOString(),
      approvedBy: row.approvedBy!,
      evidenceIds: [] as string[],
    })) ?? []
  );
}

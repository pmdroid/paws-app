import { createHash } from "node:crypto";
import { findOpenQuestionSteps } from "../questions";
import { OUTBOX_ACTIVITY } from "../core";
import {
  enqueueOutboxOnceSteps,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  type Q,
  type Steps,
} from "../db";
import { itemIssueVmStatusSteps, type IssueVmPhase } from "../issue-vm";
import { canReportProgressSteps } from "./activity-policy";
import { questionSession } from "./item-reads";

function thought({ phase, provider, detail }: IssueVmPhase): string | null {
  switch (phase) {
    case "waiting":
      return detail?.startsWith("Waiting for an issue VM:")
        ? detail
        : `Waiting for an issue VM: ${detail}`;
    case "requested":
      return `Requested an issue VM on ${provider}.`;
    case "creating":
      return `${provider} is creating the issue VM.`;
    case "packages":
      return "Installing the repository's packages on the issue VM.";
    case "installing":
      return "Installing the Paws runner on the issue VM.";
    case "connecting":
      return "Waiting for the issue VM's runner to connect.";
    case "online":
      return detail ?? "The issue VM is online; waiting for the scheduler to start the agent.";
    case "ready":
      return "The issue VM is ready; starting the agent.";
    case "waking":
      return detail;
    case "failed":
      return `The issue VM failed: ${detail?.replace(/\.+$/, "") || "no failure detail was recorded"}. Paws replaces it.`;
    default:
      return null;
  }
}

export function* reportIssueVmPhaseSteps(
  q: Q,
  itemId: string,
  now: number,
  placementWait: string | null = null,
): Steps<void> {
  const { vm, phase } = yield* itemIssueVmStatusSteps(q, itemId, now, placementWait);
  const body = phase && thought(phase);
  if (!phase || !body) return;
  const item = yield* getWorkItemSteps(q, itemId);
  const sessionId = item && questionSession(item);
  if (
    !item ||
    !sessionId ||
    item.cancelRequested ||
    !["queued", "running", "recovering", "verifying"].includes(item.state)
  )
    return;
  const generation = yield* getLinearSessionGenerationSteps(q, sessionId);
  if (
    (yield* findOpenQuestionSteps(q, sessionId)) !== null ||
    !(yield* canReportProgressSteps(q, sessionId, generation))
  )
    return;
  yield* enqueueOutboxOnceSteps(q, {
    ...OUTBOX_ACTIVITY,
    orderingKey: sessionId,
    idempotencyKey: `issue-vm:${vm && (phase.phase === "online" || phase.detail === "Reused issue VM") ? `${vm.id}:${itemId}` : (vm?.id ?? itemId)}:${phase.phase}${phase.phase === "online" ? `:${createHash("sha256").update(body).digest("hex").slice(0, 16)}` : ""}`,
    payload: { sessionId, itemId, issueId: item.linearIssueId, kind: "thought", body },
    now,
  });
}

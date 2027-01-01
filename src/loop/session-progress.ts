import type { SessionPlanStep } from "../core";
import { randomUUID } from "node:crypto";
import {
  activeCloseoutChecksSteps,
  closeoutSelectedFileCount,
  enqueueOutboxOnceSteps,
  getWorkItemSteps,
  listAgentCloseoutSteps,
  saveSessionProgressSteps,
  sessionFenceGenerationSteps,
  sessionLinkQueuedSteps,
  sessionProgressRowSteps,
  type SavedSessionProgress,
  type Db,
  type CloseoutTestSelection,
  type Q,
  type Steps,
  pullRequestPostedSteps,
} from "../db";

type Phase =
  | "implementing"
  | "fixing"
  | "verifying"
  | "publishing"
  | "waiting_ci"
  | "merging"
  | "completed";

export const CLOSEOUT_KEEPALIVE_MS = 10 * 60_000;

type RunningCloseout = {
  id: string;
  attempt: number;
  startedAt: number;
  selectedFileCount?: number;
};

export function* runningCloseoutSteps(q: Q, itemId: string): Steps<RunningCloseout | null> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.state === "verifying") {
    const checks = yield* activeCloseoutChecksSteps(q, itemId);
    const running = checks.find((check) => check.state === "running");
    if (running?.startedAt != null)
      return {
        id: running.id,
        attempt: running.attempt,
        startedAt: running.startedAt,
        selectedFileCount:
          running.id === "test"
            ? closeoutSelectedFileCount(running.testSelection as CloseoutTestSelection | null)
            : undefined,
      };
  }
  if (item?.state !== "running" || !item.currentRunId) return null;
  const events = yield* listAgentCloseoutSteps(q, [item.currentRunId]);
  const head = events.at(-1)?.progress.head;
  const active = new Map<string, RunningCloseout>();
  for (const { at, progress } of events) {
    if (progress.head !== head || progress.type === "report") continue;
    if (progress.type === "started") {
      active.set(progress.id, { id: progress.id, attempt: progress.attempt, startedAt: at });
    } else if (active.get(progress.id)?.attempt === progress.attempt) active.delete(progress.id);
  }
  return active.values().next().value ?? null;
}

export function closeoutKeepaliveLine(check: RunningCloseout, now: number): string {
  const count = check.selectedFileCount;
  const files = count === undefined ? "" : ` (${count} ${count === 1 ? "file" : "files"})`;
  const minutes = Math.max(0, Math.floor((now - check.startedAt) / 60_000));
  return `Closeout is running \`${check.id}\`${files}, ${minutes} min so far.`;
}

const PHASE_LINES: Record<Phase, string> = {
  implementing: "Implementing",
  fixing: "Fixing Closeout findings for",
  verifying: "Verifying",
  publishing: "Opening the pull request for",
  waiting_ci: "Waiting for GitHub CI on",
  merging: "Merging",
  completed: "Finishing",
};

export type LinearSessionProgress = Awaited<ReturnType<typeof createLinearSessionProgress>>;

export async function createLinearSessionProgress(
  store: Db,
  sessionId: string,
  identifier: string,
  now: () => number = Date.now,
  itemId?: string,
) {
  const progress = await store.run((q) =>
    linearSessionProgressSteps(q, sessionId, identifier, now, itemId),
  );
  return {
    steps: progress,
    plan: (plan: readonly SessionPlanStep[]) => store.transaction((q) => progress.plan(q, plan)),
    phase: (next: Phase) => store.transaction((q) => progress.phase(q, next)),
    keepalive: (lastLine: string | null) => store.run((q) => progress.keepalive(q, lastLine)),
    link: (label: string, url: string) => store.transaction((q) => progress.link(q, label, url)),
  };
}

/* Invariant: The list that the agent made for itself and how far the work is. A place outside shows the list beside the steps of its status. */
export function* linearSessionProgressSteps(
  read: Q,
  sessionId: string,
  identifier: string,
  now: () => number = Date.now,
  itemId?: string,
) {
  const owner = itemId === undefined ? {} : { itemId };
  const generation = yield* sessionFenceGenerationSteps(read, sessionId);
  const progressOwner = { sessionId, generation, identifier };
  const savedSteps = (q: Q) =>
    sessionProgressRowSteps(q, progressOwner) as Steps<
      (SavedSessionProgress & { phase?: Phase }) | undefined
    >;

  return {
    *plan(q: Q, agentSteps: readonly SessionPlanStep[]): Steps<void> {
      const saved = yield* savedSteps(q);
      yield* saveSessionProgressSteps(q, progressOwner, {
        ...{ phase: saved?.phase ?? "implementing", agentSteps },
      });
    },
    *phase(q: Q, next: Phase): Steps<void> {
      const saved = yield* savedSteps(q);
      const writes = next === "implementing" || next === "fixing";
      /* Invariant: With an open pull request the work is past these, also while it is fixed again. */
      const past =
        (writes || next === "verifying" || next === "publishing") &&
        (yield* pullRequestPostedSteps(q, sessionId));
      const agentSteps = (saved?.agentSteps ?? []).map((step) =>
        writes || step.status === "canceled" ? step : { ...step, status: "completed" as const },
      );
      const phase = past ? (saved?.phase ?? "merging") : next;
      yield* saveSessionProgressSteps(q, progressOwner, { phase, agentSteps });
    },
    *keepalive(q: Q, lastLine: string | null): Steps<string> {
      const running = itemId ? yield* runningCloseoutSteps(q, itemId) : null;
      if (running) return closeoutKeepaliveLine(running, now());
      const saved = yield* savedSteps(q);
      const current = saved?.phase ?? "implementing";
      const agentSteps = saved?.agentSteps ?? [];
      if (current === "implementing" || current === "fixing") {
        const active = agentSteps.findIndex((step) => step.status === "inProgress");
        const index =
          active >= 0 ? active : agentSteps.findIndex((step) => step.status === "pending");
        const step = agentSteps[index]?.content.trim();
        if (step)
          return `Step ${index + 1} of ${agentSteps.length}: ${step}${/[.!?]$/.test(step) ? "" : "."}`;
      }
      if (lastLine !== null && lastLine.trim() !== "") return lastLine;
      return `${PHASE_LINES[current]} ${identifier}.`;
    },
    *link(q: Q, label: string, url: string): Steps<void> {
      if (yield* sessionLinkQueuedSteps(q, sessionId, generation, url)) return;
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "linear.session.links",
        orderingKey: sessionId,
        priority: 5,
        generation,
        idempotencyKey: `linear.session.links:${sessionId}:${randomUUID()}`,
        payload: { sessionId, addedExternalUrls: [{ label, url }], identifier, ...owner },
        now: now(),
      });
    },
  };
}

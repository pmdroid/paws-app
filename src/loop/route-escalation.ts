import {
  emitJobReady,
  getRunProfileSteps,
  getWorkItemSteps,
  saveCheckpointSteps,
  saveCloseoutRecoverySteps,
  saveRunProfileSteps,
  type CloseoutProgressRecord,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { shortCommit, type QuestionOption, type StoredQuestion } from "../questions";
import type { CloseoutHelp } from "./closeout-help";
import { askSteps } from "./operations";

export const ROUTE_ESCALATION_REASON = "route_escalation";

type Profile = { agent?: string; model?: string | null };
type RouteSnapshot = {
  profiles?: { reviewer?: Profile };
  sources?: { implementer?: string; reviewer?: string };
  route?: { name?: string; unrouted?: Profile; unroutedSource?: string } | { none: string };
  routeDisabled?: string;
  routeEscalation?: string;
  /** The route as it was when Paws asked; settings saves can rewrite `route` meanwhile. */
  escalationRoute?: { name?: string; unrouted?: Profile; unroutedSource?: string };
};

export function routeEscalationOptions(stored: unknown): [string, string] | null {
  const snapshot = stored as RouteSnapshot | null;
  const route = snapshot?.route;
  if (!route || "none" in route || typeof route.name !== "string") return null;
  if (snapshot.sources?.implementer !== "route") return null;
  if (snapshot.routeDisabled || snapshot.routeEscalation) return null;
  const { agent, model } = route.unrouted ?? {};
  const target = agent ? [agent, model].filter(Boolean).join(" ") : "the default implementer";
  return [`Restart on ${target}`, `Keep the ${route.name} route`];
}

export async function askRouteEscalation(
  store: Db,
  sessionId: string,
  help: CloseoutHelp,
  input: { now: number; version: number; reviews: readonly string[] },
): Promise<boolean> {
  const asked = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, help.itemId);
    const runId = item?.currentRunId;
    if (!item || !runId || item.version !== input.version) return false;
    const snapshot = (yield* getRunProfileSteps(q, runId)) as RouteSnapshot | null;
    const options = routeEscalationOptions(snapshot);
    if (options === null) return false;
    // Asked once per run, even when the question is later cancelled unanswered.
    yield* saveRunProfileSteps(
      q,
      runId,
      { ...snapshot, routeEscalation: "asked", escalationRoute: snapshot?.route },
      input.now,
    );
    const { question } = yield* askSteps(
      q,
      { itemId: item.id, runId, sessionId, version: input.version },
      "closeout-help",
      [
        `Review ${input.reviews.join(", ")} failed again on ${shortCommit(help.head)}, and the routed implementer is fixing it.`,
        `Choose **${options[0]}** to start a fresh run on the implementer the item would use without the route, or **${options[1]}** to send the findings back to the routed implementer. A reply with guidance keeps the route and goes to the agent.`,
      ].join("\n\n"),
      { now: input.now, reason: ROUTE_ESCALATION_REASON, options },
    );
    yield* saveCloseoutRecoverySteps(q, { ...help, questionId: question.id });
    yield* saveCheckpointSteps(q, item.id, {
      phase: "awaiting_input",
      baseSha: help.base,
      wipCommit: help.head,
    });
    return true;
  });
  if (asked) emitJobReady(store);
  return asked;
}

/**
 * Reviews that have now failed at least twice on this run. Closeout numbers a
 * review's attempts per head, so a head counts its latest failed attempt and
 * the run's failures are the sum over its heads: a second attempt failing on
 * one head counts, and so do two heads failing once each. The team chose this
 * over a literal `attempt >= 2`, which a fix round on a new head never reaches.
 */
export function reviewsFailedTwice(
  rounds: readonly CloseoutProgressRecord[],
  checks: readonly { id: string; kind: string; state: string }[],
  since: number,
): string[] {
  const failures = (check: (typeof checks)[number]) => {
    // Closeout numbers attempts per head and policy digest.
    const heads = new Map<string, number>();
    for (const round of rounds) {
      if (round.startedAt < since || round.decision === "superseded") continue;
      for (const step of round.steps)
        if (
          step.id === check.id &&
          step.kind === "review" &&
          (step.state === "failed" || step.state === "exhausted")
        )
          heads.set(
            `${round.head}:${round.policyDigest}`,
            Math.max(heads.get(`${round.head}:${round.policyDigest}`) ?? 0, step.attempt, 1),
          );
    }
    return [...heads.values()].reduce((sum, attempts) => sum + attempts, 0);
  };
  return checks
    .filter((check) => check.kind === "review" && check.state === "failed")
    .filter((check) => failures(check) >= 2)
    .map((check) => check.id);
}

const optionValue = (option: QuestionOption | undefined) =>
  (typeof option === "string" ? option : option?.value)?.trim().toLowerCase();

export function* answerRouteEscalationSteps(
  q: Q,
  question: StoredQuestion,
  now: number,
): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, question.itemId);
  const runId = item?.currentRunId;
  if (item?.state !== "awaiting_input" || !runId || runId !== question.runId) return false;
  const snapshot = (yield* getRunProfileSteps(q, runId)) as RouteSnapshot | null;
  const route = snapshot?.escalationRoute ?? snapshot?.route;
  if (!snapshot || !route || "none" in route || !route.name || !route.unrouted) return false;
  const restart = (question.answer ?? "").trim().toLowerCase() === optionValue(question.options[0]);
  yield* saveRunProfileSteps(
    q,
    runId,
    restart
      ? {
          ...snapshot,
          routeDisabled: "escalated",
          routeExceeded: {
            runId,
            rule: route.name,
            reason: "a person chose the default implementer.",
            implementer: route.unrouted,
            reviewer: snapshot.profiles?.reviewer,
            sources: {
              implementer: route.unroutedSource ?? "workspace",
              reviewer: snapshot.sources?.reviewer ?? "workspace",
            },
          },
        }
      : { ...snapshot, routeEscalation: "kept" },
    now,
  );
  return restart;
}

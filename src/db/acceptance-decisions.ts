import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { freezeAcceptance } from "./acceptance";
import { getCloseoutProgressSteps, latestCloseoutIdentitySteps } from "./closeout-progress";
import type { Q } from "./db";
import { acceptanceSnapshotSteps } from "./items";

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function* acceptanceJudgementSteps(q: Q, itemId: string) {
  const snapshot = (yield* acceptanceSnapshotSteps(q, itemId)) ?? freezeAcceptance(null);
  const { acceptanceDecision: d, workspaceUser: u } = q.t;
  const decisions = yield* q.all(
    q.orm
      .select({ hash: d.pointHash, by: u.name, decision: d.decision, at: d.at })
      .from(d)
      .innerJoin(u, eq(u.id, d.byUserId))
      .where(eq(d.itemId, itemId)),
  );
  const choices = new Map(decisions.map((row) => [row.hash, row]));
  return {
    hash: snapshot.hash,
    points: snapshot.scenarios.map(({ id, text }) => {
      const pointHash = digest(text);
      const choice = choices.get(pointHash);
      return { id, text, pointHash, settled: !!choice, choice };
    }),
  };
}

export function* latestMatchSteps(q: Q, itemId: string) {
  const identity = yield* latestCloseoutIdentitySteps(q, itemId);
  if (!identity) return null;
  const run = yield* getCloseoutProgressSteps(q, itemId, identity.head);
  const step = run?.steps.find((s) => s.kind === "review" && s.issueMatch);
  const match = step?.issueMatch;
  if (!run || !step || !match || identity.policyDigest !== run.policyDigest) return null;
  const snapshot = yield* acceptanceJudgementSteps(q, itemId);
  if (match.hash !== snapshot.hash) return null;
  const points = snapshot.points.map(({ id, text, choice, pointHash }) => {
    const answer = match.points.find((p) => p.id === id);
    return {
      id,
      text,
      pointHash,
      choice,
      verdict: answer?.verdict ?? ("not_checked" as const),
      reason: answer?.reason ?? "",
      proof: answer?.proof,
    };
  });
  return {
    itemId,
    review: digest(JSON.stringify([run.id, step.id, step.attempt, match])),
    head: run.head,
    block: match.block,
    points,
    notAskedFor: match.notAskedFor,
  };
}

export function* decidePointSteps(
  q: Q,
  input: {
    itemId: string;
    review: string;
    point: string;
    decision: "counts_as_met" | "not_needed" | "undo";
  },
  byUserId: string,
  at: number,
) {
  const { itemId, decision } = input;
  const match = yield* latestMatchSteps(q, itemId);
  if (!match || match.review !== input.review) return null;
  const point = match.points.find((p) => p.id === input.point);
  if (
    !point ||
    (decision === "undo"
      ? !point.choice
      : point.choice || !["missing", "unclear"].includes(point.verdict))
  )
    return null;
  const { pointHash } = point;
  const d = q.t.acceptanceDecision;
  if (decision === "undo")
    yield* q.exec(q.orm.delete(d).where(and(eq(d.itemId, itemId), eq(d.pointHash, pointHash))));
  else yield* q.exec(q.orm.insert(d).values({ itemId, pointHash, decision, byUserId, at }));
  const affectsGate =
    match.block && match.points.some((p) => p.pointHash === pointHash && p.verdict === "missing");
  const others = match.points.some(
    (p) => p.pointHash !== pointHash && p.verdict === "missing" && !p.choice,
  );
  return { head: match.head, rejudge: affectsGate && !others };
}

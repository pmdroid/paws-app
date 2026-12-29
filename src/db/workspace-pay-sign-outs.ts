import { and, eq, exists, isNotNull, isNull, ne, notInArray, or } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import { agentCredentialSecretJoin } from "./agent-account-credentials";
import { accountSlotsInUseSteps } from "./agent-accounts";
import type { Q, Steps } from "./db";
import { workspacePayerSteps } from "./work-payer";

export function* unusedPersonalSignInsSteps(
  q: Q,
  input: { workspaceId?: string; accountId?: string; now: number },
): Steps<{ id: string; workspaceId: string }[]> {
  const { agentAccount: a, agentAccountCredential: c, secret: s } = q.t;
  const { agentAccountBinding: b, issueVm: v, workItem: w } = q.t;
  const unfinished = and(
    eq(w.paidBy, "member"),
    notInArray(w.state, [...TERMINAL_WORK_ITEM_STATES, "failed"]),
  );
  const personal = and(
    isNotNull(a.ownerUserId),
    isNull(a.removedAt),
    input.workspaceId === undefined ? undefined : eq(a.workspaceId, input.workspaceId),
    input.accountId === undefined ? undefined : eq(a.id, input.accountId),
  );
  const signedIn = yield* q.all(
    q.orm
      .select({
        id: a.id,
        workspaceId: a.workspaceId,
        needed: or(
          exists(
            q.orm
              .select({ id: w.id })
              .from(w)
              .where(and(eq(w.ownerUserId, a.ownerUserId), unfinished)),
          ),
          exists(
            q.orm
              .select({ id: w.id })
              .from(b)
              .innerJoin(v, eq(v.runnerId, b.runnerId))
              .innerJoin(w, eq(w.id, v.itemId))
              .where(and(eq(b.accountId, a.id), isNull(b.removedAt), unfinished)),
          ),
        )!.mapWith(Boolean),
      })
      .from(a)
      .innerJoin(c, eq(c.accountId, a.id))
      .leftJoin(s, agentCredentialSecretJoin(q))
      .where(and(personal, or(isNotNull(c.runnerId), ne(s.ciphertext, "")))),
  );
  const payers = new Map<string, string>();
  const unused: { id: string; workspaceId: string }[] = [];
  for (const { id, workspaceId, needed } of signedIn) {
    if (needed) continue;
    const payer = payers.get(workspaceId) ?? (yield* workspacePayerSteps(q, workspaceId));
    payers.set(workspaceId, payer);
    if (payer !== "workspace") continue;
    if ((yield* accountSlotsInUseSteps(q, id, input.now)) === 0) unused.push({ id, workspaceId });
  }
  return unused;
}

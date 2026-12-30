import { send } from "../http-contract";
import { needsInputContract as contract } from "./http-contracts";
import {
  recentResultsSteps,
  seeResultSteps,
  needsInputSteps,
  questionDeliverySteps,
  RISK_WAIT_REASON,
  START_WAIT_KIND,
  type Db,
} from "../db";

/* Why: `GET /api/needs-input`: the waits on work the signed-in person started, with their count. The same actionable waits that send the waiting event, so a person who started work in Paws sees the question without opening the item's page, with no Hoot and no Linear installation. */
export const NEEDS_INPUT_PATH = "/api/needs-input";

export type NeedsInputItem = {
  questionId: string | null;
  undeliveredTo?: string;
  itemId: string;
  itemKey: string;
  title: string;
  wait: "question" | "rounds" | "closeout" | "start" | "risk";
  askedAt: number;
};

export type NeedsInputList = {
  count: number;
  items: NeedsInputItem[];
  results?: { itemId: string; itemKey: string; title: string; state: string; endedAt: number }[];
};

export type NeedsInputOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  sessionIds: readonly string[] | undefined;
};

const waitOf = (kind: string, reason: string | null): NeedsInputItem["wait"] =>
  kind === "link"
    ? reason === RISK_WAIT_REASON
      ? "risk"
      : "rounds"
    : kind === "closeout-help"
      ? "closeout"
      : kind === START_WAIT_KIND
        ? "start"
        : "question";

export async function handleNeedsInput(
  request: Request,
  options: NeedsInputOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const seen = url.pathname === "/api/needs-input/seen";
  if (!seen && url.pathname !== NEEDS_INPUT_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return seen
      ? Response.json({ error: "Sign in to Paws." }, { status: 401 })
      : send(contract, 401, { error: "Sign in to Paws." });
  const reader = { workspaceId: principal.workspaceId, userId: principal.userId, sessionIds };
  if (seen) {
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    const itemId = url.searchParams.get("itemId");
    const endedAt = Number(url.searchParams.get("endedAt"));
    if (!itemId || !Number.isSafeInteger(endedAt) || endedAt <= 0)
      return new Response(null, { status: 400 });
    await store.transaction((q) => seeResultSteps(q, reader, itemId, endedAt));
    return new Response(null, { status: 204 });
  }
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { allow: "GET" } });
  const rows = await store.run((q) => needsInputSteps(q, reader));
  const failed = await store.run((q) =>
    questionDeliverySteps(
      q,
      rows.flatMap((row) => (row.questionId ? [row.questionId] : [])),
    ),
  );
  const results = await store.run((q) => recentResultsSteps(q, reader, Date.now()));
  const body: NeedsInputList = {
    count: rows.length,
    ...(results.length ? { results } : {}),
    items: rows.map((row) => ({
      questionId: row.questionId,
      ...(row.questionId && failed.has(row.questionId)
        ? { undeliveredTo: failed.get(row.questionId)!.undeliveredTo }
        : {}),
      itemId: row.itemId,
      itemKey: row.itemKey,
      title: row.title,
      wait: waitOf(row.kind, row.reason),
      askedAt: row.askedAt,
    })),
  };
  return send(contract, 200, body);
}

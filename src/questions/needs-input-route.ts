import { needsInputSteps, RISK_WAIT_REASON, START_WAIT_KIND, type Db } from "../db";

/**
 * `GET /api/needs-input`: the waits on work the signed-in person started, with their count.
 * The same actionable waits that send the waiting event, so a person who started work in Paws
 * sees the question without opening the item's page, with no Hoot and no Linear installation.
 */
export const NEEDS_INPUT_PATH = "/api/needs-input";

export type NeedsInputItem = {
  questionId: string | null;
  itemId: string;
  itemKey: string;
  title: string;
  /**
   * `question` for a question to answer, `rounds` for spent review rounds to decide, `closeout`
   * for a blocked Closeout, `start` for work asked to start through MCP that waits for approval on
   * its page, `risk` for a merge waiting on a risk approval.
   */
  wait: "question" | "rounds" | "closeout" | "start" | "risk";
  askedAt: number;
};

export type NeedsInputList = { count: number; items: NeedsInputItem[] };

export type NeedsInputOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  /** Linear sessions the signed-in person can see. */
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
  if (url.pathname !== NEEDS_INPUT_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401 });
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { allow: "GET" } });
  const rows = await store.run((q) =>
    needsInputSteps(q, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      sessionIds,
    }),
  );
  const body: NeedsInputList = {
    count: rows.length,
    items: rows.map((row) => ({
      questionId: row.questionId,
      itemId: row.itemId,
      itemKey: row.itemKey,
      title: row.title,
      wait: waitOf(row.kind, row.reason),
      askedAt: row.askedAt,
    })),
  };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}

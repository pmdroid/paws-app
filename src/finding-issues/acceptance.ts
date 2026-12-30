import { JOB_KIND } from "../core";
import {
  workspaceMemberSteps,
  workspaceMemberUsable,
  getWorkItemSteps,
  itemVisibleWith,
  decidePointSteps,
  itemQuestionRowsSteps,
  applyWorkItemEventSteps,
  enqueueJobSteps,
  emitJobReady,
  type Db,
} from "../db";
import { cancelQuestionSteps } from "../questions";
import { validWorkspaceCsrf } from "../workspace";
import { readBody, send } from "../http-contract";
import { acceptanceContract as contract } from "./http-contracts";
import type { FindingIssueAccess } from "./route";

export async function acceptPoint(
  db: Db,
  request: Request,
  access: FindingIssueAccess | undefined,
  now: number,
) {
  if (!access) return send(contract, 401, { error: "Sign in to Paws." });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (
    request.headers.get("origin") !== access.origin ||
    !validWorkspaceCsrf(request, access.session)
  )
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const body = await readBody(contract, request, 4096).catch(() => null);
  if (!body)
    return send(contract, 400, { error: "Send the work, review, acceptance point and decision." });
  const { workspaceId, userId } = access.principal;
  const { itemId } = body;
  const result = await db.transaction(function* (q) {
    if (!workspaceMemberUsable(yield* workspaceMemberSteps(q, workspaceId, userId)))
      return send(contract, 403, { error: "Only active members can decide." });
    const item = yield* getWorkItemSteps(q, itemId, true);
    if (!item || !itemVisibleWith(item, access.sessionIds))
      return send(contract, 404, { error: "Issue not found." });
    const changed = yield* decidePointSteps(q, body, userId, now);
    if (!changed)
      return send(contract, 409, { error: "This answer has changed. Refresh the work page." });
    if (changed.rejudge && !item.cancelRequested) {
      let retry = item.state === "merge_queue" || item.state === "verifying";
      if (item.state === "awaiting_input" && body.decision !== "undo") {
        const question = (yield* itemQuestionRowsSteps(q, itemId)).find(
          (row) =>
            row.status === "open" &&
            ["link:rounds", "link:bypass", "budget_spent", "closeout_help"].includes(
              row.reason ?? "",
            ),
        );
        if (question) {
          yield* cancelQuestionSteps(q, question.id, now);
          retry = true;
        }
      }
      if (retry) {
        yield* applyWorkItemEventSteps(q, itemId, "reverify_requested", { now });
        yield* enqueueJobSteps(q, {
          queue: JOB_KIND.reverify,
          payload: { itemId, decide: true },
          now,
        });
      }
    }
    return send(contract, 200, { saved: true });
  });
  if (result.ok) emitJobReady(db);
  return result;
}

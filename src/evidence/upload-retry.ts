import {
  emitJobReady,
  getEvidenceUploadSteps,
  getWorkItemSteps,
  itemVisibleWith,
  retryEvidenceUploadSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
} from "../db";
import { readBody, send } from "../http-contract";
import { evidenceUploadRetry as contract } from "./http-contracts";

export async function handleEvidenceUploadRetry(
  request: Request,
  options: {
    store: Db;
    principal: { workspaceId: string; userId: string } | undefined;
    sessionIds: readonly string[] | undefined;
    now?: () => number;
  },
): Promise<Response> {
  const { store, principal, sessionIds } = options;
  if (!principal || !sessionIds) return send(contract, 401, { error: "Sign in to Paws." });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = await readBody(contract, request, 4096).catch(() => null);
  if (!body) return send(contract, 400, { error: "Send the upload to try again." });
  const now = (options.now ?? Date.now)();
  const response = await store.transaction(function* (q) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    if (!workspaceMemberUsable(member))
      return send(contract, 403, { error: "Only active members can upload evidence again." });
    const upload = yield* getEvidenceUploadSteps(q, body.uploadId);
    const item = upload && (yield* getWorkItemSteps(q, upload.itemId));
    if (!item || !itemVisibleWith(item, sessionIds))
      return send(contract, 404, { error: "Upload not found." });
    return (yield* retryEvidenceUploadSteps(q, upload.id, now))
      ? send(contract, 200, { saved: true })
      : send(contract, 409, { error: "Only a failed upload can be tried again." });
  });
  if (response.ok) emitJobReady(store);
  return response;
}

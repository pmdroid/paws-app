import { encodePolicyChunk, type PolicyFilesLoad } from "../acp";
import type { RunnerEvent } from "../runner-protocol";

export function answerPolicyRequest(
  policy: PolicyFilesLoad,
  request: Extract<RunnerEvent, { type: "closeout_policy" }>,
): string {
  if (request.offset === undefined)
    return JSON.stringify({ error: "Paws refused a malformed Closeout policy request" });
  // Invariant: Older runners validate the original response shape strictly.
  const response =
    !request.includeRulecheckMode && policy.ok && !policy.absent
      ? { ...policy, rulecheckMode: undefined }
      : policy;
  return encodePolicyChunk(response, request.offset, request.hash);
}

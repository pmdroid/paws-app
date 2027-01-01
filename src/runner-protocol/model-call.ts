export const MODEL_CALL_BODY_LIMIT = 32 * 1024 * 1024;

/* Invariant: On an answer only when the provider did not get the call, so sending it again can't cost twice. */
export const MODEL_CALL_NOT_SENT_HEADER = "x-paws-not-sent";

export function isModelCallPath(path: string): boolean {
  return /^\/v1\/(?:runs\/[^/]+\/[^/]+|helpers\/[^/]+)\/model(?:\/|$)/.test(path);
}

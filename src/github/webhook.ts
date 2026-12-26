import { createHmac, timingSafeEqual } from "node:crypto";

/* Invariant: Every event that Paws acts on. */
export const GITHUB_APP_EVENTS = [
  "check_run",
  "check_suite",
  "status",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "merge_group",
  "push",
  "release",
] as const;

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "missing_signature" | "missing_secret" | "invalid_signature";
    };

export type GitHubDelivery = { deliveryId: string; event: string; payload: string; body?: unknown };

export function deliveryBody(delivery: GitHubDelivery): unknown {
  return delivery.body !== undefined ? delivery.body : JSON.parse(delivery.payload);
}

export function checkGitHubSignature(input: {
  signature: string | null;
  secret: string | null;
  body?: Uint8Array;
}): SignatureCheck {
  if (!input.signature) return { ok: false, reason: "missing_signature" };
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  if (!input.body || !/^sha256=[a-f0-9]{64}$/.test(input.signature))
    return { ok: false, reason: "invalid_signature" };
  const expected = `sha256=${createHmac("sha256", input.secret).update(input.body).digest("hex")}`;
  return timingSafeEqual(Buffer.from(input.signature), Buffer.from(expected))
    ? { ok: true }
    : { ok: false, reason: "invalid_signature" };
}

export function hasGitHubSignatureFormat(signature: string | null): signature is string {
  return signature !== null && /^sha256=[a-f0-9]{64}$/.test(signature);
}

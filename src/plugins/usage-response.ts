import type { AgentUsageResult } from "./agent-api";

export const usageTokenExpired: AgentUsageResult = {
  state: "unavailable",
  code: "token-expired",
  message: "Sign in again to see usage",
};

export function usageHttpError(status: number): AgentUsageResult {
  return {
    state: "unavailable",
    code: status === 403 ? "no-access" : "vendor-error",
    message: `Usage unavailable (HTTP ${status})`,
  };
}

/* Invariant: Throws when the sign-in has no such file, so the poll reports the usage as unavailable. */
export function credentialJson(
  credential: Readonly<{ files: readonly Readonly<{ path: string; data: string }>[] }>,
  path: string,
): unknown {
  const file = credential.files.find((entry) => entry.path === path);
  if (!file) throw new Error("Usage credential unavailable");
  return JSON.parse(Buffer.from(file.data, "base64").toString());
}

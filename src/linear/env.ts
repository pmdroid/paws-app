import type { EnvSource } from "../../packages/plugin-linear/src/linear";

export function webhookChecksNeeded(source: EnvSource = process.env): boolean {
  const value = source["PAWS_WEBHOOKS"];
  return value === "1" || value === "true";
}

export type LinearClientRead = () => Promise<{
  clientId: string | null;
  clientSecret: string | null;
}>;

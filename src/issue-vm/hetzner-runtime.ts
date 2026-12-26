import { z } from "zod";
import type { EnvSource } from "../config";
import { MINIMUM_RUNNER_VERSION, runnerReleaseAtLeast } from "../runner-protocol";

const cloudKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const installation = z.strictObject({
  placement: z.boolean().default(false),
  serverType: cloudKey,
  image: z.string().regex(/^ubuntu-[0-9]{2}\.[0-9]{2}$/),
  location: cloudKey,
  firewallId: positive.optional(),
  installationId: cloudKey,
  size: z.strictObject({ vcpus: positive, memoryGb: positive, diskGb: positive }),
  runnerVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  runnerSha256: z
    .strictObject({ amd64: digest.optional(), arm64: digest.optional() })
    .refine(({ amd64, arm64 }) => amd64 !== undefined || arm64 !== undefined),
  controlPlaneUrl: z.url(),
  runnerApiUrl: z.url(),
  serverCaFile: z.string().min(1).optional(),
  quote: z.strictObject({
    currency: z.literal("USD"),
    location: cloudKey,
    serverType: cloudKey,
    serverHourlyUsdMicros: positive,
    primaryIpv4HourlyUsdMicros: positive,
    hourlyCeilingUsdMicros: positive,
    expiresAt: positive,
  }),
});

export function loadHetznerIssueVmConfig(
  source: EnvSource,
  purpose: "create" | "cleanup" = "create",
) {
  const raw = source.PAWS_HETZNER_ISSUE_VM;
  if (raw === undefined || raw.trim() === "") return null;
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("PAWS_HETZNER_ISSUE_VM must be valid JSON.");
  }
  const parsed = installation.safeParse(input);
  if (!parsed.success)
    throw new Error(
      "PAWS_HETZNER_ISSUE_VM requires an approved stock Ubuntu profile, runner release, and USD quote.",
    );
  const config = parsed.data;
  if (purpose === "create" && !runnerReleaseAtLeast(config.runnerVersion, MINIMUM_RUNNER_VERSION))
    throw new Error("The Hetzner issue VM runner package is below the minimum supported version.");
  return config;
}

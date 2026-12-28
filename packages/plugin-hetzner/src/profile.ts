import { z } from "zod";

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
  serverCaFile: z.string().min(1).optional(),
  // Why: Runners had an address of their own before. A profile that still has it must keep its servers deletable, so it is ignored.
  runnerApiUrl: z.unknown().optional(),
  // Why: Paws builds this from Hetzner's price list. A quote in an operator's profile is read and ignored.
  quote: z
    .strictObject({
      currency: z.literal("USD"),
      location: cloudKey,
      serverType: cloudKey,
      serverHourlyUsdMicros: positive,
      primaryIpv4HourlyUsdMicros: positive,
      hourlyCeilingUsdMicros: positive,
      expiresAt: positive,
    })
    .optional(),
});

export function loadHetznerIssueVmConfig(
  source: Readonly<{ PAWS_HETZNER_ISSUE_VM?: string | undefined }>,
  // Why: Without it, any runner release passes, because cleanup installs none.
  accepts: (runnerVersion: string) => boolean = () => true,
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
      "PAWS_HETZNER_ISSUE_VM requires an approved stock Ubuntu profile and runner release.",
    );
  const config = parsed.data;
  if (!accepts(config.runnerVersion))
    throw new Error("The Hetzner issue VM runner package is below the minimum supported version.");
  return config;
}

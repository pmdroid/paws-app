import { z } from "zod";

export const MAX_RUNNER_PACKAGES = 200;

export const RunnerPackageRequestsSchema = z
  .array(z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,99}$/))
  .max(MAX_RUNNER_PACKAGES);

export const RunnerPackageStatusSchema = z
  .array(
    z.strictObject({
      name: z.string().max(100),
      state: z.enum(["installed", "failed"]),
      version: z.string().max(128).nullable(),
      error: z.string().max(160).nullable(),
    }),
  )
  .max(200);

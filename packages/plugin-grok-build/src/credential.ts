import { z } from "zod";

export const GROK_BUILD_CREDENTIAL_PATH = ".paws/grok-build-credential.json";

/* Invariant: Everything Paws stores for one Grok Build sign-in. Only this plugin reads inside it. */
export const grokBuildCredential = z.object({
  type: z.literal("oauth"),
  methodID: z.literal("device"),
  access: z.string().min(1),
  refresh: z.string().min(1).nullable(),
  expires: z.number().finite(),
  userId: z.string().nullable(),
  email: z.string().nullable(),
});
export type StoredGrokBuildCredential = z.infer<typeof grokBuildCredential>;

import { z } from "zod";

const secret = z.string().regex(/^\S+$/, "has a space or is empty");

/* Why: A server needs the key of the provider it uses, and of no other. */
const providers = {
  boat: z.object({
    PAWS_REAL_VM_PROVIDER: z.literal("boat"),
    PAWS_REAL_BOAT_KEY: secret,
    PAWS_REAL_BOAT_ACCOUNT: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "is not an account ID"),
  }),
  "exe-dev": z.object({
    PAWS_REAL_VM_PROVIDER: z.literal("exe-dev"),
    PAWS_REAL_EXE_DEV_KEY: secret,
    PAWS_REAL_EXE_DEV_ACCOUNT: z.email("is not an email address"),
  }),
};
const vm = {
  PAWS_REAL_TAILSCALE_SECRET: z
    .string()
    .regex(/^tskey-client-\w+-\w+$/, "is not a Tailscale OAuth client secret"),
};
const linear = {
  ...vm,
  PAWS_REAL_HOME: z.string().startsWith("/", "is not an absolute path"),
  PAWS_REAL_LINEAR_KEY: secret,
  PAWS_REAL_LINEAR_TEAM: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/, "is not a team key such as TEST"),
  PAWS_REAL_GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "is not owner/name"),
  PAWS_REAL_WEBHOOK_URL: z.url({ protocol: /^https$/, error: "is not an https address" }),
};

const schemas = {
  provider: z.object({}),
  vm: z.object(vm),
  linear: z.object(linear),
};

export type ProviderSettings = z.infer<(typeof providers)[keyof typeof providers]>;
export type RealSettings = {
  provider: ProviderSettings;
  vm: ProviderSettings & z.infer<typeof schemas.vm>;
  linear: ProviderSettings & z.infer<typeof schemas.linear>;
};

/* Security: A real run creates and deletes things in the accounts that these settings name, so it
 * refuses a shell that also points at a normal Paws.
 */
export function realSettings<Kind extends keyof RealSettings>(
  kind: Kind,
  env: NodeJS.ProcessEnv,
): RealSettings[Kind] {
  const normal = ["PAWS_HOME", "PAWS_DATABASE_URL"].filter((name) => env[name]);
  if (normal.length > 0)
    throw new Error(`Unset ${normal.join(" and ")}: a real test run never uses a normal Paws.`);
  const provider = env.PAWS_REAL_VM_PROVIDER || "boat";
  if (provider !== "boat" && provider !== "exe-dev")
    throw new Error("Fix the test settings first: PAWS_REAL_VM_PROVIDER is not boat or exe-dev.");
  const read = providers[provider]
    .extend(schemas[kind].shape)
    .safeParse({ ...env, PAWS_REAL_VM_PROVIDER: provider });
  if (read.success) return read.data as unknown as RealSettings[Kind];
  // Security: The value itself may be a key, so the message only names the setting.
  const wrong = read.error.issues.map(({ path, message }) => {
    const name = String(path[0]);
    return env[name] ? `${name} ${message}` : `${name} is missing`;
  });
  throw new Error(`Fix the test settings first: ${[...new Set(wrong)].join(", ")}.`);
}

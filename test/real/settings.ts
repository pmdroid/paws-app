import { z } from "zod";

const secret = z.string().regex(/^\S+$/, "has a space or is empty");

const providers = {
  boat: z.object({
    PAWS_REAL_BOAT_KEY: secret,
    PAWS_REAL_BOAT_ACCOUNT: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "is not an account ID"),
  }),
  "exe-dev": z.object({
    PAWS_REAL_EXE_DEV_KEY: secret,
    PAWS_REAL_EXE_DEV_ACCOUNT: z.email("is not an email address"),
  }),
};
type ProviderName = keyof typeof providers;
const names = Object.keys(providers) as ProviderName[];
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

export type ProviderSettings = {
  [Name in ProviderName]: { provider: Name } & z.infer<(typeof providers)[Name]>;
}[ProviderName];
export type RealSettings = {
  provider: ProviderSettings;
  vm: ProviderSettings & z.infer<typeof schemas.vm>;
  linear: ProviderSettings & z.infer<typeof schemas.linear>;
};

/* Why: One entry for each VM provider that the settings name, or for the chosen one alone. A provider
 * with half of its settings is a mistake, never a provider to leave out.
 *
 * Security: A real run creates and deletes things in the accounts that these settings name, so it
 * refuses a shell that also points at a normal Paws.
 */
export function realSettings<Kind extends keyof RealSettings>(
  kind: Kind,
  env: NodeJS.ProcessEnv,
  only?: string,
): RealSettings[Kind][] {
  const normal = ["PAWS_HOME", "PAWS_DATABASE_URL"].filter((name) => env[name]);
  if (normal.length > 0)
    throw new Error(`Unset ${normal.join(" and ")}: a real test run never uses a normal Paws.`);
  if (only !== undefined && !names.some((name) => name === only))
    throw new Error(`"${only}" is not ${names.join(" or ")}.`);
  const used = names.filter((name) =>
    only === undefined
      ? Object.keys(providers[name].shape).some((setting) => env[setting])
      : name === only,
  );
  if (used.length === 0)
    throw new Error("Fix the test settings first: add the key and the account of a VM provider.");
  const wrong = new Set<string>();
  const all = used.flatMap((name) => {
    const read = providers[name].extend(schemas[kind].shape).safeParse(env);
    if (read.success) return [{ provider: name, ...read.data } as unknown as RealSettings[Kind]];
    // Security: The value itself may be a key, so the message only names the setting.
    for (const { path, message } of read.error.issues) {
      const setting = String(path[0]);
      wrong.add(env[setting] ? `${setting} ${message}` : `${setting} is missing`);
    }
    return [];
  });
  if (wrong.size > 0) throw new Error(`Fix the test settings first: ${[...wrong].join(", ")}.`);
  return all;
}

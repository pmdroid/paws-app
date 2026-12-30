import type { Client, ResolveAllResponse, ResolveReferenceError } from "@1password/sdk";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type SecretsProvider,
  type SecretResolution,
} from "../../../src/plugins/api";
const settings = z.strictObject({
  vaults: z
    .array(
      z.strictObject({
        name: z
          .string()
          .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,99}$/)
          .meta({ title: "Name" }),
        repositories: z.array(z.string().min(1)).max(50).meta({ title: "Repositories" }),
      }),
    )
    .max(20)
    .default([])
    .meta({ title: "Vaults" }),
});
const secrets = z.strictObject({
  "service-account-token": z.string().meta({
    title: "Service account token",
    description: "Allow read access only to dedicated test vaults.",
    credentialKind: "1password-service-account",
  }),
});
const definition = definePlugin({
  kind: "secrets-provider",
  name: "1password",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values: settings, secrets }),
});
type Settings = z.output<typeof settings>;

type Reader = {
  secrets: Pick<Client["secrets"], "resolveAll">;
  vaults: Pick<Client["vaults"], "list">;
};

async function connectSdk(token: string): Promise<Reader> {
  // Why: The SDK compiles 15 MB of WebAssembly when it loads, so a workspace that never reads a secret never loads it.
  const { createClient } = await import("@1password/sdk");
  return createClient({
    auth: token,
    integrationName: "Paws",
    integrationVersion: definition.implementationVersion,
  });
}

const REFERENCE =
  /^op:\/\/([a-zA-Z0-9_][a-zA-Z0-9_. -]*)\/[a-zA-Z0-9_][a-zA-Z0-9_. -]*\/[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/;

const NOT_FOUND: readonly ResolveReferenceError["type"][] = [
  "vaultNotFound",
  "itemNotFound",
  "fieldNotFound",
  "noMatchingSections",
];

/* Why: The SDK takes no signal, so a cancelled call returns at once and starts no further SDK call. One already under way can finish unseen.
 * Security: An SDK error can quote what it was given, so it stays here and only "no answer" leaves. */
async function ask<T>(
  connect: (token: string) => Promise<Reader>,
  token: string | null,
  signal: AbortSignal,
  send: (client: Reader) => Promise<T>,
): Promise<T | null> {
  if (!token || signal.aborted) return null;
  const aborted = Promise.withResolvers<null>();
  const abort = () => aborted.resolve(null);
  signal.addEventListener("abort", abort, { once: true });
  const answer = async () => {
    const client = await connect(token);
    return signal.aborted ? null : send(client);
  };
  try {
    return await Promise.race([answer().catch(() => null), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createProvider(connect = connectSdk): SecretsProvider {
  return {
    definition,
    references: ["op://"],
    async resolve(context, request) {
      const token = await context.secret("service-account-token");
      const { vaults } = (await context.settings()) as Settings;
      const allowed = ({ ref }: { ref: string }) => {
        const vault = REFERENCE.exec(ref)?.[1];
        return (
          vault !== undefined &&
          vault === vault.trim() &&
          vaults.some((v) => v.name === vault && v.repositories.includes(request.repository))
        );
      };
      const refs = [...new Set(request.refs.filter(allowed).map(({ ref }) => ref))];
      const answer = refs.length
        ? await ask(connect, token, context.signal, (client) => client.secrets.resolveAll(refs))
        : null;
      const responses: Partial<ResolveAllResponse["individualResponses"]> =
        answer?.individualResponses ?? {};
      const values: Record<string, string> = {};
      const missing: SecretResolution["missing"][number][] = [];
      for (const item of request.refs) {
        const { name, ref } = item;
        const response = responses[ref];
        if (!allowed(item)) missing.push({ name, reason: "not_allowed" });
        else if (response?.content) values[name] = response.content.secret;
        else if (response?.error && NOT_FOUND.includes(response.error.type))
          missing.push({ name, reason: "not_found" });
        else missing.push({ name, reason: "unavailable" });
      }
      return { values, missing };
    },
    async check(context) {
      const token = await context.secret("service-account-token");
      const { vaults } = (await context.settings()) as Settings;
      const found = await ask(connect, token, context.signal, (client) =>
        client.vaults.list({ decryptDetails: true }),
      );
      return [
        { label: "Service account", ok: found !== null },
        ...vaults.map(({ name }) => ({
          label: name,
          ok: found?.filter(({ id, title }) => title === name || id === name).length === 1,
        })),
      ];
    },
  };
}
export default function plugin() {
  return createProvider();
}

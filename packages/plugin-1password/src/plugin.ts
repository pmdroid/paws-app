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
async function command(token: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const proc = Bun.spawn(["op", ...args], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OP_SERVICE_ACCOUNT_TOKEN: token,
      OP_CACHE: "false",
    },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    signal,
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code === 0) return out;
  if (/not found|isn't an item|doesn't have a field|isn't a field/i.test(err)) return null;
  throw new Error("1Password unavailable");
}
export function createProvider(read = command): SecretsProvider {
  return {
    definition,
    references: ["op://"],
    async resolve(context, request) {
      const token = await context.secret("service-account-token");
      const { vaults } = (await context.settings()) as Settings;
      const values: Record<string, string> = {};
      const missing: SecretResolution["missing"][number][] = [];
      for (const { name, ref } of request.refs) {
        const vault =
          /^op:\/\/([a-zA-Z0-9_][a-zA-Z0-9_. -]*)\/[a-zA-Z0-9_][a-zA-Z0-9_. -]*\/[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/.exec(
            ref,
          )?.[1];
        if (
          !vault ||
          vault !== vault.trim() ||
          !vaults.some((v) => v.name === vault && v.repositories.includes(request.repository))
        ) {
          missing.push({ name, reason: "not_allowed" });
          continue;
        }
        if (!token) {
          missing.push({ name, reason: "unavailable" });
          continue;
        }
        try {
          const value = await read(token, ["read", "--no-newline", ref], context.signal);
          if (value === null) missing.push({ name, reason: "not_found" });
          else values[name] = value;
        } catch {
          missing.push({ name, reason: "unavailable" });
        }
      }
      return { values, missing };
    },
    async check(context) {
      const token = await context.secret("service-account-token");
      const { vaults } = (await context.settings()) as Settings;
      const probe = async (args: string[]) =>
        !!token && (await read(token, args, context.signal).catch(() => null)) !== null;
      return [
        { label: "Service account", ok: await probe(["whoami"]) },
        ...(await Promise.all(
          vaults.map(async ({ name }) => ({
            label: name,
            ok: await probe(["vault", "get", name, "--format=json"]),
          })),
        )),
      ];
    },
  };
}
export default function plugin() {
  return createProvider();
}

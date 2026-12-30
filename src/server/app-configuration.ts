import { createHash } from "node:crypto";
import { MOVED_PLUGINS, type ConnectedApp } from "../plugins";
import { readSetting, type Db } from "../db";

export type AppRegistration = {
  app: ConnectedApp;
  id: string;
  package: string;
  current(): Promise<boolean>;
};
export type AppEnvironment = Record<string, string | undefined>;

// Invariant: Existing grants and request IDs belong to this package alone, even before it declared setup.
const legacy = MOVED_PLUGINS.find(({ kind, id }) => kind === "connected-app" && id === "hoot")!;
const legacyPrefix = "PAWS_HOOT_";

export const appHash = (fields: string[]) =>
  createHash("sha256").update(fields.join("\0")).digest();

function httpsUrl(value: string | undefined, path: string) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && url.href === url.origin + path ? url : null;
}

function configured(env: AppEnvironment, prefix: string) {
  return ["WORKSPACE_ID", "TOKEN_SHA256", "CALLBACK_URL", "CREATES"].some(
    (key) => env[prefix + key],
  );
}

export type AppConfiguration = {
  id: string;
  label: string;
  workspaceId: string;
  callback: string;
  origin: string;
  digest: Buffer;
  verifier: Buffer;
  scope: string[];
  appKey?: string;
};

export function configureApp(
  { app, id, package: name }: AppRegistration,
  env: AppEnvironment,
): { config: AppConfiguration | null; problem: string | null } {
  const compatible = id === legacy.id;
  const label = compatible ? legacy.label : id;
  const prefix = compatible
    ? legacyPrefix
    : "PAWS_APP_" + id.toUpperCase().replaceAll("-", "_") + "_";
  const off = (reason: string) => ({ config: null, problem: `${label} is off. ${reason}` });
  if (compatible && name !== legacy.package) return off(`This route belongs to ${legacy.package}.`);
  if (!configured(env, prefix)) return { config: null, problem: null };

  const creates = env[prefix + "CREATES"];
  if (compatible && creates !== undefined && creates !== "paws_work")
    return off(`Set ${prefix}CREATES to paws_work and restart Paws.`);
  const workspaceId = env[prefix + "WORKSPACE_ID"];
  const verifier = env[prefix + "TOKEN_SHA256"];
  const target = env[prefix + "CALLBACK_URL"];
  const callback = httpsUrl(target, "/auth/paws/callback");
  const site = httpsUrl(env.PAWS_PUBLIC_URL, "/");
  if (
    !workspaceId ||
    !/^[a-z0-9_-]{1,64}$/i.test(workspaceId) ||
    !verifier ||
    !/^[0-9a-f]{64}$/.test(verifier) ||
    !target ||
    !callback ||
    !site
  )
    return off(
      app.setup?.configurationHelp ??
        `Set ${prefix}TOKEN_SHA256, ${prefix}WORKSPACE_ID, ${prefix}CALLBACK_URL and PAWS_PUBLIC_URL together. Check the HTTPS addresses and restart Paws.`,
    );

  // Security: The service verifier and the stored links keep their original scopes during upgrades.
  const identity = [name, id, workspaceId, target];
  const digest = Buffer.from(verifier, "hex");
  return {
    config: {
      id,
      label,
      workspaceId,
      callback: compatible ? callback.href : target,
      origin: site.origin,
      verifier: digest,
      digest: compatible ? digest : appHash([...identity, verifier]),
      scope: compatible
        ? ["paws-hoot-token-v3", workspaceId, callback.href]
        : ["paws-app-v1", ...identity],
      appKey: compatible ? undefined : appHash([name, id]).toString("hex"),
    },
    problem: null,
  };
}

export async function appChecks(store: Db, apps: readonly AppRegistration[], env: AppEnvironment) {
  const rows = [];
  for (const entry of apps) {
    const { problem } = configureApp(entry, env);
    if (problem)
      rows.push({
        name: entry.id === legacy.id ? legacy.label : entry.id,
        ok: false,
        detail: problem,
      });
  }
  const installed = apps.find(
    (entry) => entry.id === legacy.id && entry.package === legacy.package,
  );
  if (!installed && configured(env, legacyPrefix))
    rows.push({
      name: legacy.label,
      ok: false,
      detail: `The ${legacyPrefix} settings are set. Your links stay saved. Ask an admin to install ${legacy.package} or see why it isn't running under Workspace › Plugins.`,
    });
  if (await readSetting(store, "integration.hoot.revokeFailed"))
    rows.push({
      name: `${legacy.label} sign-ins`,
      ok: false,
      detail:
        installed?.app.setup?.revocationHelp ??
        `Remove ${legacy.label} from the authorized apps in your previous issue tracker. Paws could not confirm every revocation.`,
    });
  return rows;
}

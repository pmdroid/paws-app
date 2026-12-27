import { createHash } from "node:crypto";
import { z } from "zod";
import { experimentalSettings, pawsPaths } from "../config";
import { openSecret, sealSecret } from "../credentials";
import {
  auditWorkspaceAccess,
  memberRepositoriesSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  readSecretSteps,
  replaceSecretSteps,
  type Db,
  type VmProviderCheckState,
} from "../db";
import {
  createPluginRegistry,
  PluginConfigError,
  resolvePluginInputs,
  runSettingsOf,
  type PluginInstallation,
} from "../plugins";
import { trustedPluginOverrides, type RepositoryConfigReader } from "../repository-config";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const PLUGINS_SETTINGS_PATH = "/api/settings/plugins";
export const PLUGIN_PACKAGES_PATH = "/api/settings/plugin-packages";

type Health = { state: VmProviderCheckState; facts: readonly { name: string; text: string }[] };
type Values = Record<string, unknown>;
export type PluginAdministration = {
  /* Why: Turning the plugin system on takes a restart, so the saved switch can be ahead of what this process loaded. */
  loaded: boolean;
  githubIssues?: {
    enabled(workspaceId: string): Promise<string[]>;
    toggle(workspaceId: string, repository: string, enabled: boolean): Promise<boolean>;
  };
  installations: readonly PluginInstallation[];
  forWorkspace(workspaceId: string): {
    current(): Promise<Record<string, { revision: number; values: Values }>>;
    update(
      role: string,
      pluginId: string,
      revision: number,
      values: Values,
    ): Promise<{ revision: number }>;
  };
  checks?: ReadonlyMap<
    string,
    (
      workspaceId: string,
      signal: AbortSignal,
      bindings: ReadonlyMap<string, string>,
    ) => Promise<Health>
  >;
};
type RequestOptions = {
  home: string;
  store: Db;
  principal: WorkspacePrincipal;
  csrfToken: string;
  trustedOrigin?: string;
  plugins?: PluginAdministration;
  readRepositoryConfig?: RepositoryConfigReader;
};

const revisionSchema = z.number().int().nonnegative();
const save = z.strictObject({
  id: z.string(),
  expectedRevision: revisionSchema,
  values: z.record(z.string(), z.unknown()),
});
const bind = z.strictObject({
  id: z.string(),
  slot: z.string(),
  version: revisionSchema,
  secret: z.string().trim().min(1).max(8192).optional(),
});
const check = z.strictObject({ id: z.string() });

function bindingName(workspace: string, id: string, slot: string, kind: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([workspace, id, slot, kind]))
    .digest("hex");
  return "plugin-binding-" + hash;
}

export async function handlePluginSettings(request: Request, options: RequestOptions) {
  const { store, home, principal, plugins } = options;
  const unavailable = () => json({ error: "Plugins unavailable." }, 404);
  const enabled = plugins?.loaded === true && experimentalSettings(home).pluginSystem;
  if (!plugins || (!enabled && !plugins.githubIssues)) return unavailable();
  const { workspaceId, userId } = principal;
  const denied = () => json({ error: "Workspace access denied." }, 403);
  if (!localRequest(request, options.trustedOrigin)) return denied();
  const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
  if (!workspaceMemberUsable(member)) return denied();
  const admin = isWorkspaceAdmin(principal.role) && isWorkspaceAdmin(member.role);
  if (
    request.method !== "GET" &&
    (!admin || !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
  )
    return denied();
  const registry = createPluginRegistry(plugins.installations);
  const definitions = new Map(
    plugins.installations.map(({ definition: d }) => [d.kind + ":" + d.name, d]),
  );
  const settingsOf = (id: string) => {
    const definition = definitions.get(id);
    return definition ? runSettingsOf(definition) : null;
  };
  const settings = plugins.forWorkspace(workspaceId);
  const audit = (subject: string) =>
    auditWorkspaceAccess(store, {
      workspaceId,
      userId,
      action: "settings.plugins",
      subject,
      now: Date.now(),
    });
  const invalid = () => json({ error: "Check the plugin settings and try again." }, 400);
  const stale = () => json({ error: "Settings changed. Reload before saving again." }, 409);
  try {
    if (request.method === "GET") {
      if (!enabled && !admin) return unavailable();
      const repositories = options.readRepositoryConfig
        ? await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId))
        : [];
      if (!enabled)
        return json({
          admin,
          repositories,
          entries: [],
          githubIssues: await plugins.githubIssues!.enabled(workspaceId),
        });
      const repo = new URL(request.url).searchParams.get("repository");
      if (repo && !repositories.includes(repo)) return denied();
      const file = repo ? await options.readRepositoryConfig?.(repo) : undefined;
      if (repo && (!file || file.error || !file.mainCommit))
        return json({ error: "Cannot read the selected repository’s settings on main." }, 409);
      const overrides = file && trustedPluginOverrides(file);
      const saved = await settings.current();
      const resolved = resolvePluginInputs(
        registry,
        Object.fromEntries(
          Object.entries(saved).flatMap(([id, { values }]) =>
            Object.keys(values).length ? [[id, values]] : [],
          ),
        ),
        overrides && { ...overrides, source: "trusted-main" },
        "settings",
      );
      const entries = await Promise.all(
        [...definitions].map(async ([id, d]) => {
          const spec = settingsOf(id);
          const effective = resolved.find((item) => item.pluginId === id);
          const bindings = await Promise.all(
            (spec?.secrets ?? []).map(async (slot) => {
              const name = bindingName(workspaceId, id, slot.id, slot.credentialKind);
              const row = await store.run((q) => readSecretSteps(q, name));
              return { id: slot.id, version: row?.value ? row.version : 0 };
            }),
          );
          return {
            id,
            version: d.implementationVersion,
            schemaVersion: spec?.schemaVersion,
            schema: spec?.schema ?? false,
            revision: saved[id]?.revision ?? 0,
            workspace: saved[id]?.values ?? {},
            defaults: spec?.defaults ?? {},
            effective: effective?.values ?? {},
            sources: effective?.provenanceByKey ?? {},
            mainCommit: effective?.mainCommit,
            bindings,
            canCheck: plugins.checks?.has(id) === true,
          };
        }),
      );
      const githubIssues = admin ? await plugins.githubIssues?.enabled(workspaceId) : undefined;
      return json({ admin, repositories, entries, githubIssues });
    }
    const body = await readJson(request).catch(() => null);
    if (request.method === "POST" && plugins.githubIssues) {
      const toggle = z
        .strictObject({ repository: z.string(), githubIssues: z.boolean() })
        .safeParse(body);
      if (toggle.success) {
        const { repository, githubIssues } = toggle.data;
        if (
          !(await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId))).includes(
            repository,
          )
        )
          return denied();
        if (!(await plugins.githubIssues.toggle(workspaceId, repository, githubIssues)))
          return json(
            {
              error:
                "Check the GitHub App installation, Issues write access and Issues events. Refresh and try again.",
            },
            409,
          );
        await audit((githubIssues ? "Enabled" : "Disabled") + " GitHub Issues for " + repository);
        return json({ saved: true });
      }
    }
    if (!enabled) return unavailable();
    if (request.method === "PUT") {
      const parsed = save.safeParse(body);
      if (!parsed.success) return invalid();
      const { id, expectedRevision, values } = parsed.data;
      const { revision } = await settings.update(member.role, id, expectedRevision, values);
      await audit("Updated settings of " + id);
      return json({ saved: true, revision });
    }
    if (request.method !== "POST" && request.method !== "DELETE")
      return json({ error: "Method not allowed" }, 405);
    const dir = pawsPaths(home).secretsDir;
    const health = check.safeParse(body);
    if (request.method === "POST" && health.success) {
      const id = health.data.id;
      const run = plugins.checks?.get(id);
      if (!run || !definitions.has(id)) return invalid();
      const bindings = new Map<string, string>();
      for (const slot of settingsOf(id)?.secrets ?? []) {
        const name = bindingName(workspaceId, id, slot.id, slot.credentialKind);
        const row = await store.run((q) => readSecretSteps(q, name));
        if (!row?.value) continue;
        const secret = openSecret(dir, name, row.value);
        bindings.set(slot.id, secret);
      }
      const result = await run(workspaceId, AbortSignal.timeout(10000), new Map(bindings));
      const facts = result.facts
        .slice(0, 32)
        .map(({ name, text }) => ({ name: String(name), text: String(text) }));
      for (const secret of bindings.values()) {
        for (const fact of facts) {
          fact.name = fact.name.replaceAll(secret, "[redacted]");
          fact.text = fact.text.replaceAll(secret, "[redacted]");
        }
      }
      const state = z.enum(["working", "limited", "rejected", "unreachable"]).parse(result.state);
      await audit("Checked " + id);
      return json({ state, facts });
    }
    const parsed = bind.safeParse(body);
    if (!parsed.success) return invalid();
    const { id, slot, version, secret } = parsed.data;
    const binding = settingsOf(id)?.secrets?.find((s) => s.id === slot);
    if (!binding || (request.method === "DELETE") !== (secret === undefined)) return invalid();
    const name = bindingName(workspaceId, id, slot, binding.credentialKind);
    const value = secret ? sealSecret(dir, name, secret) : null;
    if ((await store.run((q) => replaceSecretSteps(q, name, value, version))) === null)
      return stale();
    await audit((secret ? "Saved" : "Removed") + " credential for " + id);
    return json({ saved: true });
  } catch (error) {
    if (error instanceof PluginConfigError)
      return error.message.includes("revision conflict")
        ? stale()
        : json({ error: error.message }, 400);
    return json({ error: "Plugin settings unavailable. Reload and try again." }, 503);
  }
}

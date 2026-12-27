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
  pluginSettingsOf,
  VM_KEY_SLOT,
  type PluginDefinition,
  type PluginInstallation,
} from "../plugins";
import { pluginIdOf } from "../plugin-settings";
import { trustedPluginOverrides, type RepositoryConfigReader } from "../repository-config";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";
import { vmPluginForm, type VmFormPlugin } from "./vm-plugin-settings";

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
  /* Why: The VM providers that work without the plugin system. Their settings show with or without it. */
  vms?: readonly VmFormPlugin[];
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
  secrets: z
    .record(
      z.string(),
      z
        .string()
        .trim()
        .regex(/^\S{1,8192}$/),
    )
    .optional(),
});
const bind = z.strictObject({
  id: z.string(),
  slot: z.string(),
  version: revisionSchema,
  secret: z.string().trim().min(1).max(8192).optional(),
});
const check = z.strictObject({ id: z.string() });

const isVmProvider = (definition: PluginDefinition): definition is VmFormPlugin["definition"] =>
  definition.kind === "vm-provider";
const sourcesOf = (values: Values | undefined, source: string) =>
  Object.fromEntries(Object.keys(values ?? {}).map((key) => [key, source]));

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
  if (!plugins) return unavailable();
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
  const installations = enabled ? plugins.installations : [];
  const vms = new Map<string, VmFormPlugin>();
  for (const { definition } of installations)
    if (isVmProvider(definition)) vms.set(pluginIdOf(definition), { definition });
  for (const plugin of plugins.vms ?? []) vms.set(pluginIdOf(plugin.definition), plugin);
  const forms = new Map([...vms].map(([id, plugin]) => [id, vmPluginForm(store, home, plugin)]));
  const definitions = new Map<string, PluginDefinition>([
    ...[...forms].map(([id, { definition }]) => [id, definition] as const),
    ...installations.flatMap(({ definition }) =>
      isVmProvider(definition) ? [] : [[pluginIdOf(definition), definition] as const],
    ),
  ]);
  const settingsOf = (id: string) => {
    const definition = definitions.get(id);
    return definition ? pluginSettingsOf(definition) : null;
  };
  // Why: A VM provider's key is saved with the other VM keys or by the provider itself.
  const slotsOf = (id: string) =>
    (forms.get(id)?.secrets.length ? [] : (settingsOf(id)?.secrets ?? [])).filter(
      (slot) => !forms.has(id) || slot.id !== VM_KEY_SLOT,
    );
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
      const repositories = options.readRepositoryConfig
        ? await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId))
        : [];
      const repo = new URL(request.url).searchParams.get("repository");
      if (repo && !repositories.includes(repo)) return denied();
      const file = repo ? await options.readRepositoryConfig?.(repo) : undefined;
      if (repo && (!file || file.error || !file.mainCommit))
        return json({ error: "Cannot read the selected repository’s settings on main." }, 409);
      const overrides = file && trustedPluginOverrides(file);
      const saved = enabled ? await settings.current() : {};
      const resolved = resolvePluginInputs(
        createPluginRegistry(installations),
        Object.fromEntries(
          Object.entries(saved).flatMap(([id, { values }]) =>
            Object.keys(values).length ? [[id, values]] : [],
          ),
        ),
        enabled && overrides ? { ...overrides, source: "trusted-main" } : undefined,
        "settings",
      );
      const entries = await Promise.all(
        [...definitions].map(async ([id, d]) => {
          const spec = settingsOf(id);
          const form = forms.get(id);
          const { revision, values } = (await form?.read(workspaceId)) ??
            saved[id] ?? { revision: 0, values: {} };
          const run = resolved.find((item) => item.pluginId === id);
          const trusted = Object.entries(run?.provenanceByKey ?? {}).flatMap(([key, source]) =>
            source === "trusted-main" ? [key] : [],
          );
          const bindings = await Promise.all(
            slotsOf(id).map(async (slot) => {
              const name = bindingName(workspaceId, id, slot.id, slot.credentialKind);
              const row = await store.run((q) => readSecretSteps(q, name));
              const { label, help } = slot;
              return { id: slot.id, label, help, version: row?.value ? row.version : 0 };
            }),
          );
          return {
            id,
            version: d.implementationVersion,
            label: d.vm?.label ?? d.name,
            schemaVersion: spec?.schemaVersion,
            schema: spec?.schema ?? false,
            scope: spec?.scope,
            fields: spec?.fields,
            restartRequired: spec?.restartRequired === true,
            repositoryKeys: spec?.repoOverrideKeys ?? [],
            canEdit: admin && form?.canEdit() !== false,
            secrets: form?.secrets.map(({ id: slot, label, help }) => ({ id: slot, label, help })),
            revision,
            workspace: values,
            defaults: spec?.defaults ?? {},
            effective: {
              ...spec?.defaults,
              ...values,
              ...Object.fromEntries(trusted.map((key) => [key, run!.values[key]])),
            },
            sources: {
              ...sourcesOf(spec?.defaults, "default"),
              ...sourcesOf(values, "workspace"),
              ...Object.fromEntries(trusted.map((key) => [key, "trusted-main"])),
            },
            mainCommit: run?.mainCommit,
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
    if (!enabled && !forms.has(String((body as { id?: unknown } | null)?.id))) return unavailable();
    if (request.method === "PUT") {
      const parsed = save.safeParse(body);
      if (!parsed.success) return invalid();
      const { id, expectedRevision, values, secrets = {} } = parsed.data;
      const form = forms.get(id);
      const slots = form?.secrets.map((slot) => slot.id) ?? [];
      if (!Object.keys(secrets).every((slot) => slots.includes(slot))) return invalid();
      const { revision } = form
        ? await form.save({ workspaceId, expectedRevision, values, secrets })
        : await settings.update(member.role, id, expectedRevision, values);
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
      for (const slot of slotsOf(id)) {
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
    const binding = slotsOf(id).find((s) => s.id === slot);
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

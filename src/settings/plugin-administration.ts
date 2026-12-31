import { createHash } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import { pawsPaths, vmProviderTokenPath } from "../config";
import { openSecret, refreshStoredSecrets, sealSecret } from "../credentials";
import {
  agentProviderChoicesSteps,
  changeProjectControlsSteps,
  projectDirectorySteps,
  projectControlsSteps,
  connectedProjectTrackerSteps,
  lockWorkspacePluginSwitchesSteps,
  PROJECT_TRACKER,
  auditWorkspaceAccess,
  listPluginAuditSteps,
  releaseNetworkIssueVmHoldsSteps,
  deleteVmProviderCheckSteps,
  extensionFailureSteps,
  PluginChanges,
  PluginSwitch,
  setPluginChangesSteps,
  workspacePluginSwitchesSteps,
  setWorkspacePluginSwitchSteps,
  memberRepositoriesSteps,
  listLocalRepositoriesSteps,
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
  secretSlots,
  settingEntries,
  settingNames,
  settingsPart,
  VM_KEY_SLOT,
  vmSettingValues,
  workLineKey,
  type NetworkPlugin,
  type PluginSecretSlot,
  type InferenceProvider,
  type PluginDefinition,
  type PluginInstallation,
  type EntrySecretSlot,
  type SettingsEntry,
} from "../plugins";
import {
  readPluginSettingsSteps,
  sessionOf,
  pluginIdOf,
  type PluginValues,
} from "../plugin-settings";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { readBody, send, ContractResponseError, type RouteContract } from "../http-contract";
import { pluginContracts as routes, save, bind, check, skip } from "./http-contracts";
import { localRequest, sameToken } from "./handler";
import { pluginHealth, pluginList, type InstalledPackages, type PluginCheck } from "./plugin-list";
import {
  PLUGIN_ACTIONS_PATH,
  PLUGIN_VALUES_PATH,
  pressPluginButton,
  readPluginParts,
  savePluginValues,
  secretStays,
  secretText,
  type PluginButtons,
  type PluginParts,
} from "./plugin-parts";
import { vmPluginForm, type VmFormPlugin } from "./vm-plugin-settings";
import { readSkips, saveSkip, workLines, type EntryTools } from "./works-with";

export const PROJECT_SETTINGS_PATH = routes.projects.path;
export const PLUGINS_SETTINGS_PATH = "/api/settings/plugins";
export const PLUGIN_PACKAGES_PATH = "/api/settings/plugin-packages";

type Health = {
  state: VmProviderCheckState;
  facts: readonly { name: string; text: string; level?: "ok" | "warn" | "error" }[];
};
export type PluginCheckRun = (
  workspaceId: string,
  signal: AbortSignal,
  bindings: ReadonlyMap<string, string>,
) => Promise<Health>;
type Values = Record<string, unknown>;
export type PluginAdministration = PluginButtons & {
  probeProvider?: string;
  /* Why: The plugins whose tools come from the MCP servers in their own settings. */
  servers?: ReadonlySet<string>;
  inspectRepository?: (workspaceId: string, repository: string) => Promise<unknown>;
  availableSources?: () => readonly { id: string; label: string }[];
  installations: readonly PluginInstallation[];
  /* Why: Our own VM plugins start through their own wiring, so they aren't in `installations`. */
  vms?: readonly VmFormPlugin[];
  networks?: readonly NetworkPlugin[];
  inferenceProviders?: readonly InferenceProvider[];
  packages?: () => Promise<InstalledPackages>;
  forWorkspace(
    workspaceId: string,
    stopped?: readonly PluginInstallation[],
  ): {
    current(): Promise<Record<string, { revision: number; values: Values }>>;
    update(
      role: string,
      pluginId: string,
      revision: number,
      values: Values,
    ): Promise<{ revision: number }>;
  };
  // Why: The Prerequisites page keeps check results for a while; a save makes them old. A running export takes its new settings here, before the page shows them as saved.
  saved?: (pluginId: string) => void | Promise<void>;
  // Why: A connected tracker uses new settings and secrets at once.
  changed?: (workspaceId: string, pluginId: string) => Promise<void>;
  // Why: A new or removed VM key makes the saved check result old, so Paws checks again at once.
  vmKeyChanged?: (provider: string) => Promise<unknown>;
  checks?: ReadonlyMap<string, PluginCheckRun>;
  // Why: What the checklist of a plugin asks about the others.
  helpersReady?: (workspaceId: string) => Promise<boolean>;
  entryTools?: (workspaceId: string, id: string, entry: string) => Promise<EntryTools>;
};
type RequestOptions = {
  home: string;
  store: Db;
  principal: WorkspacePrincipal;
  csrfToken: string;
  trustedOrigin?: string;
  plugins?: PluginAdministration;
  doctor?: (scope: { workspaceId: string; fresh: boolean }) => Promise<readonly PluginCheck[]>;
};

const SETTINGS_PROBLEM =
  "Some of these settings are missing or no longer fit this version of the plugin. Check them and save.";
const UNREADABLE = "Paws can’t read the saved settings of this plugin. Reload and try again.";

const isVmProvider = (definition: PluginDefinition): definition is VmFormPlugin["definition"] =>
  definition.kind === "vm-provider" && definition.settings !== undefined;

/* Invariant: Null for a plugin whose settings count for the whole installation. Its secrets do too. */
export function bindingName(workspace: string | null, id: string, slot: string, kind: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([id.startsWith("network:") ? null : workspace, id, slot, kind]))
    .digest("hex");
  return "plugin-binding-" + hash;
}

export async function handlePluginSettings(request: Request, options: RequestOptions) {
  const { store, home, principal, plugins } = options;
  const { pathname } = new URL(request.url);
  const mutation: RouteContract & { request: z.ZodType } =
    pathname === PLUGIN_ACTIONS_PATH
      ? routes.actions
      : pathname === PLUGIN_VALUES_PATH
        ? routes.values
        : request.method === "PUT"
          ? routes.save
          : request.method === "POST"
            ? routes.bind
            : routes.remove;
  const op =
    request.method === "GET" && pathname === PLUGINS_SETTINGS_PATH ? routes.list : mutation;
  const failure = (status: number, error: string) => send(op, status, { error });
  const unavailable = () => failure(404, "Plugins unavailable.");
  if (!plugins) return unavailable();
  const { workspaceId, userId } = principal;
  const denied = () => failure(403, "Workspace access denied.");
  if (!localRequest(request, options.trustedOrigin)) return denied();
  const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
  if (!workspaceMemberUsable(member)) return denied();
  const admin = isWorkspaceAdmin(principal.role) && isWorkspaceAdmin(member.role);
  // Security: A member reaches these two, and each checks what they may do there.
  const forMembers = pathname === PLUGIN_ACTIONS_PATH || pathname === PLUGIN_VALUES_PATH;
  if (
    request.method !== "GET" &&
    (!(admin || forMembers) || !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
  )
    return denied();
  if (pathname === PROJECT_SETTINGS_PATH) {
    if (!admin) return denied();
    const change = request.method === "PUT";
    const endpoint = change ? routes.editProject : routes.projects;
    if (!change && request.method !== "GET")
      return send(endpoint, 405, { error: "Method not allowed." });
    const tracker = plugins.installations.find(
      (entry) =>
        entry.definition.kind === "issue-provider" && entry.definition.name === PROJECT_TRACKER,
    );
    if (!tracker) return unavailable();
    const edit = change
      ? await readBody(routes.editProject, request, 8192).catch(() => null)
      : null;
    if (change && !edit)
      return send(endpoint, 400, { error: "Check the project, running limit and quiet time." });
    return await store.transaction(function* (q) {
      if (change) yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
      const current = yield* workspaceMemberSteps(q, workspaceId, userId);
      if (!workspaceMemberUsable(current) || !isWorkspaceAdmin(current.role)) return denied();
      if (!(yield* connectedProjectTrackerSteps(q, workspaceId, change)))
        return send(endpoint, 404, { error: "Connect the project tracker first." });
      if (edit) {
        const result = yield* changeProjectControlsSteps(q, workspaceId, userId, edit);
        if (result === "stale")
          return send(endpoint, 409, {
            error: "Project settings have changed. Reload before saving.",
          });
        if (result === "unknown")
          return send(endpoint, 404, { error: "Unknown workspace project." });
        if (result === "ceiling")
          return send(endpoint, 400, {
            error: "Project limits must be within the workspace ceiling.",
          });
      }
      const { definition } = tracker;
      const stored = yield* readPluginSettingsSteps(q, { workspaceId, definition });
      const { sessionDone, sessionQuietMinutes } = sessionOf(
        vmSettingValues(definition, stored.values).values,
      );
      const { revision, ceiling, overrides } = yield* projectControlsSteps(q, workspaceId);
      const directory = yield* projectDirectorySteps(q, workspaceId);
      return send(endpoint, 200, {
        revision,
        ceiling,
        tracker: pluginIdOf(definition),
        trackerLabel: q.trackerLabels?.get(definition.name) ?? definition.name,
        defaults: { sessionDone, sessionQuietMinutes },
        projects: directory.map((project) => ({
          ...project,
          override: overrides[project.id] ?? { runningLimit: null, timing: null },
        })),
      });
    });
  }
  const packages = (await plugins.packages?.()) ?? { plugins: [], removed: [] };
  const list = pluginList(plugins.installations, plugins.vms ?? [], packages);
  const installations = [...plugins.installations, ...list.stopped];
  const vms = new Map<string, VmFormPlugin>();
  for (const { definition } of installations)
    if (isVmProvider(definition)) vms.set(pluginIdOf(definition), { definition });
  for (const plugin of plugins.vms ?? []) vms.set(pluginIdOf(plugin.definition), plugin);
  const forms = new Map([...vms].map(([id, plugin]) => [id, vmPluginForm(store, plugin)]));
  const definitions = new Map<string, PluginDefinition>([
    ...[...forms].map(([id, { definition }]) => [id, definition] as const),
    ...installations.flatMap(({ definition }) =>
      isVmProvider(definition) ? [] : [[pluginIdOf(definition), definition] as const],
    ),
  ]);
  const settings = plugins.forWorkspace(workspaceId, list.stopped);
  const settingsOf = (id: string) => {
    const spec = definitions.get(id)?.settings;
    return spec ? settingsPart(spec, "workspace") : null;
  };
  const perEntry = (id: string) => settingEntries(settingsOf(id)) !== null;
  const entriesIn = [...definitions.keys()].some(perEntry) ? await settings.current() : undefined;
  // Why: A VM provider that takes its key with its settings has it in its form.
  const slotsOf = (id: string): EntrySecretSlot[] =>
    forms.get(id)?.secrets.length ? [] : secretSlots(settingsOf(id), entriesIn?.[id]?.values);
  const usedSlots = (id: string) => [...slotsOf(id), ...(forms.get(id)?.secrets ?? [])];
  const vmKeyOwner = (id: string, slot: string) =>
    forms.has(id) && slot === VM_KEY_SLOT ? forms.get(id)!.definition.name : null;
  // Invariant: Paws starts, stops and deletes VMs with the key under this name, also while the provider's plugin is off or gone.
  const secretName = (id: string, { id: slot, credentialKind }: PluginSecretSlot) => {
    const provider = vmKeyOwner(id, slot);
    const workspace = settingsOf(id)?.scope === "installation" ? null : workspaceId;
    return provider === null
      ? bindingName(workspace, id, slot, credentialKind)
      : basename(vmProviderTokenPath(home, provider));
  };
  async function vmKeyChanged(provider: string) {
    await refreshStoredSecrets();
    try {
      await plugins!.vmKeyChanged?.(provider);
    } catch (error) {
      journalCaught(error, "plugin-administration.vmKeyChanged", null);
    }
  }
  const audit = (subject: string) =>
    auditWorkspaceAccess(store, {
      workspaceId,
      userId,
      action: "settings.plugins",
      subject,
      now: Date.now(),
    });
  const dir = pawsPaths(home).secretsDir;
  async function savedSecrets(id: string) {
    const found = new Map<string, string>();
    for (const slot of usedSlots(id)) {
      const name = secretName(id, slot);
      const row = await store.run((q) => readSecretSteps(q, name));
      if (row?.value) found.set(slot.id, openSecret(dir, name, row.value));
    }
    return found;
  }
  function checkValues(id: string, values: Values) {
    const form = forms.get(id);
    if (form) return vmSettingValues(form.definition, form.check(values)).values;
    const registry = createPluginRegistry([{ definition: definitions.get(id)! }]);
    return resolvePluginInputs(registry, { [id]: values }, undefined, "settings")[0]!.values;
  }
  const invalid = () => failure(400, "Check the plugin settings and try again.");
  const stale = () => failure(409, "Settings changed. Reload before saving again.");
  try {
    const switches = await store.run(function* (q) {
      const state = yield* workspacePluginSwitchesSteps(q, workspaceId);
      const choices = [
        ...plugins.installations.flatMap(({ definition: d }) =>
          ["language", "model-catalog", "agent-tool", "secrets-provider"].includes(d.kind)
            ? [{ id: pluginIdOf(d), label: d.name }]
            : [],
        ),
        ...(plugins.inferenceProviders ?? []).map(({ definition, label }) => ({
          id: pluginIdOf(definition),
          label,
        })),
        ...packages.plugins.filter(({ definition }) => definition.kind === "extension"),
        ...(plugins.availableSources?.() ?? []),
        ...(q.workspaceAgents?.(workspaceId) ?? []).map((agent) => ({
          id: "agent-provider:" + agent.id,
          label: agent.label,
        })),
      ].filter(({ id }) => !list.gone(id));
      return {
        revision: state.revision,
        entries: choices.map(({ id, label }) => ({
          id,
          label: list.labelOf(id) ?? label,
          enabled: !state.off.includes(id),
          ...(list.changingTools(id).length
            ? { changes: { allowed: state.changes.includes(id), tools: list.changingTools(id) } }
            : {}),
        })),
      };
    });
    const parts: PluginParts = {
      store,
      plugins,
      workspaceId,
      userId,
      admin,
      origin: options.trustedOrigin ?? new URL(request.url).origin,
      accountLinks: plugins.accountLinks?.(request) ?? new Map(),
      off: switches.entries.flatMap(({ id, enabled }) => (enabled ? [] : [id])),
      definition: (id) => definitions.get(id),
      slots: usedSlots,
      savedSecrets,
      async savedValues(id) {
        const saved = (await forms.get(id)?.read(workspaceId)) ?? (await settings.current())[id];
        return vmSettingValues(definitions.get(id)!, (saved?.values ?? {}) as PluginValues).values;
      },
      checkValues,
      audit,
    };
    if (forMembers) {
      const values = pathname === PLUGIN_VALUES_PATH;
      if (request.method !== (values ? "PUT" : "POST")) return failure(405, "Method not allowed");
      return await (values ? savePluginValues(parts, request) : pressPluginButton(parts, request));
    }
    if (request.method === "GET") {
      const query = new URL(request.url).searchParams;
      if (!admin) {
        if (["health", "log", "repository"].some((name) => query.has(name))) return denied();
        // Security: A member sets only their own part of a plugin, so nothing of the workspace's settings leaves here.
        const own = await Promise.all(
          [...definitions]
            .filter(([id]) => !list.gone(id))
            .map(async ([id, d]) => ({
              id,
              label: list.labelOf(id) ?? d.vm?.label ?? d.name,
              member: (await readPluginParts(parts, id)).member,
            })),
        );
        return send(routes.list, 200, { entries: own.filter((entry) => entry.member) });
      }
      if (query.has("health")) {
        const checks = await options.doctor?.({ workspaceId, fresh: false });
        return send(routes.list, 200, { health: pluginHealth(checks ?? []) });
      }
      const logOf = query.get("log");
      if (logOf) {
        const plugin = { id: logOf, package: list.packageOf(logOf) };
        return send(routes.list, 200, {
          log: await store.run((q) => listPluginAuditSteps(q, workspaceId, plugin)),
        });
      }
      const repository = query.get("repository");
      if (repository && plugins.inspectRepository) {
        if (
          !(await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId))).includes(
            repository,
          )
        )
          return denied();
        return send(routes.list, 200, {
          access: await plugins.inspectRepository(workspaceId, repository),
        });
      }
      const saved = await settings.current();
      // Why: One plugin whose saved settings no longer fit must not take the other plugins' pages down, nor its own, where an admin repairs it.
      const problems = new Map<string, string>();
      for (const installation of installations) {
        if (!runSettingsOf(installation.definition)) continue;
        const id = pluginIdOf(installation.definition);
        const values = saved[id]?.values ?? {};
        const workspace = Object.keys(values).length ? { [id]: values } : {};
        try {
          resolvePluginInputs(
            createPluginRegistry([installation]),
            workspace,
            undefined,
            "settings",
          );
        } catch (error) {
          if (!(error instanceof PluginConfigError)) throw error;
          problems.set(id, SETTINGS_PROBLEM);
        }
      }
      const readForm = async (id: string) => {
        try {
          const read = await forms.get(id)?.read(workspaceId);
          if (read && !read.fits) problems.set(id, SETTINGS_PROBLEM);
          return read;
        } catch (error) {
          journalCaught(error, "plugin-administration.read", null);
          problems.set(id, UNREADABLE);
          return { revision: 0, values: {} };
        }
      };
      const lastFailure = async (id: string) => {
        const name = list.packageOf(id);
        if (!name) return;
        const owner = { workspaceId, package: name };
        return (await store.run((q) => extensionFailureSteps(q, owner))) ?? undefined;
      };
      const skips = await readSkips(store, workspaceId);
      const checklist = (id: string, running: PluginDefinition) => {
        const lines = list.worksWith(id, running);
        if (!lines) return;
        return workLines(lines, skips[id] ?? [], {
          helpersReady: async () => (await plugins.helpersReady?.(workspaceId)) === true,
          entryTools: async (other, entry) =>
            (await plugins.entryTools?.(workspaceId, other, entry)) ?? "untested",
          plugin(other) {
            const definition = definitions.get(other);
            if (!definition || list.gone(other)) return;
            return {
              definition,
              label: list.labelOf(other) ?? definition.vm?.label ?? definition.name,
              state: list.stateOf(other),
              enabled: !parts.off.includes(other),
              values: saved[other]?.values ?? {},
              problem: problems.get(other),
              async keySaved(entry) {
                for (const slot of slotsOf(other).filter((one) => one.entry === entry)) {
                  const name = secretName(other, slot);
                  if (!(await store.run((q) => readSecretSteps(q, name)))?.value) return false;
                }
                return true;
              },
            };
          },
        });
      };
      const shown = await Promise.all(
        [...definitions]
          .filter(([id]) => !list.gone(id))
          .map(async ([id, d]) => {
            const spec = settingsOf(id);
            const form = forms.get(id);
            const { revision, values: stored } = (await readForm(id)) ??
              saved[id] ?? { revision: 0, values: {} };
            const names = settingNames(spec);
            const values = Object.fromEntries(
              Object.entries(stored).filter(([key]) => names.includes(key)),
            );
            const bindings = await Promise.all(
              slotsOf(id).map(async (slot) => {
                const name = secretName(id, slot);
                const row = await store.run((q) => readSecretSteps(q, name));
                const { label, help, input } = slot;
                return { id: slot.id, label, help, input, version: row?.value ? row.version : 0 };
              }),
            );
            return {
              id,
              version: d.implementationVersion,
              label: list.labelOf(id) ?? d.vm?.label ?? d.name,
              ...list.about(id),
              schemaVersion: spec?.schemaVersion,
              schema: spec?.schema ?? false,
              scope: spec?.scope,
              fields: spec?.fields,
              restartRequired: spec?.restartRequired === true,
              repositoryKeys: spec?.repoOverrideKeys ?? [],
              ownSettings: list.ownSettings(id),
              canEdit: problems.get(id) !== UNREADABLE,
              problem: problems.get(id),
              secrets: form?.secrets.map(({ id: slot, label, help }) => ({
                id: slot,
                label,
                help,
              })),
              revision,
              workspace: values,
              defaults: spec?.defaults ?? {},
              bindings,
              canCheck: plugins.checks?.has(id) === true && id !== plugins.probeProvider,
              ...(d.kind === "extension" && d.configSchema !== undefined ? { check: true } : {}),
              ...(plugins.servers?.has(id) ? { servers: true } : {}),
              ...(id === plugins.probeProvider && values.enabled === true && !problems.has(id)
                ? {
                    probeFolders: (
                      await store.run((q) => listLocalRepositoriesSteps(q, workspaceId))
                    ).map(({ id: folder, name }) => ({ id: folder, label: name })),
                  }
                : {}),
              ...(d.kind === "agent-provider"
                ? {
                    defaultProvider: await store.run((q) => agentProviderChoicesSteps(q, d.name)),
                  }
                : {}),
              ...(d.kind === "extension" ? { lastFailure: await lastFailure(id) } : {}),
              ...(await readPluginParts(parts, id)),
            };
          }),
      );
      // Why: Reading a VM provider's form can find a problem, and another plugin's checklist names it.
      const entries = await Promise.all(
        shown.map(async (entry) => ({
          ...entry,
          worksWith: await checklist(entry.id, definitions.get(entry.id)!),
        })),
      );
      const repositories = plugins.inspectRepository
        ? await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId))
        : undefined;
      return send(routes.list, 200, { entries, repositories, switches });
    }
    const body = await readBody(mutation, request, 128 * 1024).catch(() => null);
    if (request.method === "PUT") {
      const toggle = PluginSwitch.safeParse(body);
      if (toggle.success) {
        if (!switches.entries.some((entry) => entry.id === toggle.data.id)) return invalid();
        const result = await store.transaction((q) =>
          setWorkspacePluginSwitchSteps(q, principal, toggle.data, Date.now()),
        );
        return send(op, result.status, result);
      }
      const chosen = skip.safeParse(body);
      if (chosen.success) {
        const { id, line } = chosen.data;
        const running = definitions.get(id);
        const lines = running && !list.gone(id) ? list.worksWith(id, running) : undefined;
        if (!lines?.some((one) => workLineKey(one) === line)) return invalid();
        await saveSkip(store, workspaceId, chosen.data);
        return send(op, 200, { saved: true });
      }
      const allow = PluginChanges.safeParse(body);
      if (allow.success) {
        // Security: The package has to declare such a tool first, so nobody allows what no admin saw at the install.
        if (!list.changingTools(allow.data.id).length) return invalid();
        const result = await store.transaction((q) =>
          setPluginChangesSteps(q, principal, allow.data, Date.now()),
        );
        return send(op, result.status, result);
      }
    }
    if (request.method === "PUT") {
      const parsed = save.safeParse(body);
      if (!parsed.success) return invalid();
      const { id, expectedRevision, values, secrets = {} } = parsed.data;
      const next = settingEntries(settingsOf(id), values) ?? [];
      if (new Set(next.map((entry) => entry.id)).size !== next.length) return invalid();
      // Security: A saved secret never goes to another address, nor stays behind for a later entry of the same name.
      const kept = (saved: SettingsEntry) =>
        next.some((entry) => entry.id === saved.id && entry.url === saved.url);
      const moved = settingEntries(settingsOf(id), entriesIn?.[id]?.values)?.filter(
        (saved) => !kept(saved),
      );
      for (const slot of moved?.length ? slotsOf(id) : []) {
        if (!moved?.some((entry) => entry.id === slot.entry)) continue;
        const name = secretName(id, slot);
        if ((await store.run((q) => readSecretSteps(q, name)))?.value)
          return send(op, 409, {
            error: `Remove the saved “${slot.label}” before you remove ${slot.entry} or change its address.`,
          });
      }
      if (definitions.has(id)) {
        const saved = await savedSecrets(id);
        const refused = secretStays(op, usedSlots(id), saved, await parts.savedValues(id), values);
        if (refused) return refused;
      }
      const form = forms.get(id);
      const slots = form?.secrets.map((slot) => slot.id) ?? [];
      if (!Object.keys(secrets).every((slot) => slots.includes(slot))) return invalid();
      const { revision } = form
        ? await form.save({ workspaceId, expectedRevision, values, secrets })
        : await settings.update(member.role, id, expectedRevision, values);
      if (perEntry(id))
        await plugins.checks?.get(id)?.(workspaceId, AbortSignal.timeout(20000), new Map());
      if (id.startsWith("network:")) await store.run((q) => deleteVmProviderCheckSteps(q, id));
      if (form && secrets[VM_KEY_SLOT] !== undefined) await vmKeyChanged(form.definition.name);
      await plugins.saved?.(id);
      await plugins.changed?.(workspaceId, id);
      await audit("Updated settings of " + id);
      return send(op, 200, { saved: true, revision });
    }
    if (request.method !== "POST" && request.method !== "DELETE")
      return failure(405, "Method not allowed");
    const health = check.safeParse(body);
    if (request.method === "POST" && health.success) {
      const id = health.data.id;
      const run = plugins.checks?.get(id);
      if (!run || !definitions.has(id)) return invalid();
      const bindings = await savedSecrets(id);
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
      return send(op, 200, { state, facts });
    }
    const parsed = bind.safeParse(body);
    if (!parsed.success) return invalid();
    const { id, slot, version, secret: given } = parsed.data;
    const binding = slotsOf(id).find((s) => s.id === slot);
    if (!binding || (request.method === "DELETE") !== (given === undefined)) return invalid();
    const secret = given === undefined ? undefined : secretText(binding, given);
    if (secret === null) return invalid();
    const provider = vmKeyOwner(id, slot);
    if (provider !== null && secret && /\s/.test(secret))
      return failure(400, "Enter a key without spaces.");
    const network = plugins.networks?.find((p) => pluginIdOf(p.definition) === id);
    if (secret && network?.acceptsSecret?.(slot, secret) === false)
      return send(op, 400, { error: "Enter a valid " + binding.label + "." });
    const name = secretName(id, binding);
    const value = secret ? sealSecret(dir, name, secret) : null;
    if ((await store.run((q) => replaceSecretSteps(q, name, value, version))) === null)
      return stale();
    if (perEntry(id))
      await plugins.checks?.get(id)?.(workspaceId, AbortSignal.timeout(20000), new Map());
    if (provider !== null) await vmKeyChanged(provider);
    if (id.startsWith("network:"))
      await store.run(function* (q) {
        yield* deleteVmProviderCheckSteps(q, id);
        if (secret) yield* releaseNetworkIssueVmHoldsSteps(q);
      });
    await plugins.saved?.(id);
    await plugins.changed?.(workspaceId, id);
    await audit((secret ? "Saved" : "Removed") + " credential for " + id + " " + slot);
    return send(op, 200, { saved: true });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    if (error instanceof PluginConfigError)
      return error.message.includes("revision conflict") ? stale() : failure(400, error.message);
    return failure(503, "Plugin settings unavailable. Reload and try again.");
  }
}

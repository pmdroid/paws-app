import { z } from "zod";
import {
  deleteSettingSteps,
  memberRepositoriesSteps,
  readSetting,
  readSettingForUpdateSteps,
  replaceSetting,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { ulid } from "../core";
import { journal } from "../journal";
import {
  checkScopedPluginSettingsSteps,
  pluginIdOf,
  readScopedPluginSettingsSteps,
  saveScopedPluginSettingsSteps,
  type PluginValues,
} from "../plugin-settings";
import {
  movedSecret,
  pluginAddress,
  settingNames,
  settingsPart,
  type PluginAction,
  type PluginActionContext,
  type PluginActionResult,
  type PluginActions,
  type PluginDefinition,
  type PluginSecretSlot,
} from "../plugins";
import { readBody, send, type RouteContract } from "../http-contract";
import { pluginContracts as routes, facts, Result } from "./http-contracts";

export const PLUGIN_ACTIONS_PATH = "/api/settings/plugins/actions";
export const PLUGIN_VALUES_PATH = "/api/settings/plugins/values";

const ACTION_TIMEOUT_MS = 20_000;
const STATUS_TIMEOUT_MS = 5_000;

/* Security: Who pressed a button and on which Paws. Only core's own functions get it, never a plugin. */
export type PluginCaller = Readonly<{ userId: string; admin: boolean; origin: string }>;
type Answers = Partial<PluginActions> & {
  /* Why: Core does the work of some buttons, such as a tracker's sign-in. Used in place of `runAction`. */
  press?(
    id: string,
    context: PluginActionContext,
    caller: PluginCaller,
  ): Promise<PluginActionResult>;
};

/* Security: A person links their own account at another site. Core does it, because it keeps their authorization and has to find the same browser again. So the plugin gets neither the request nor the cookie. */
export type AccountLink = {
  settingsStatus: NonNullable<PluginActions["settingsStatus"]>;
  runAction(
    id: string,
    context: PluginActionContext,
    setCookie: (cookie: string) => void,
  ): Promise<PluginActionResult>;
  /* Invariant: Runs after the member's own values are saved. */
  saved(member: { workspaceId: string; memberId: string; values: PluginValues }): Promise<void>;
};

type RepositoryRow = {
  repository: string;
  // Why: What is wrong with the row, or still to do.
  note?: string;
  // Invariant: Saving the same values again checks the repository again.
  checkAgain?: boolean;
};

/* Security: For a plugin whose repositories core checks before they count. Core keeps what it checked beside the plugin's values. */
export type RepositoryRows = {
  /* Invariant: Only the repositories that get a row, in the order given. */
  list(workspaceId: string, repositories: readonly string[]): Promise<readonly RepositoryRow[]>;
  /* Invariant: `values` is what the plugin would get. Throws a PluginConfigError to refuse them, or answers what to save in the same transaction. */
  saving(change: {
    workspaceId: string;
    repository: string;
    values: PluginValues;
  }): Promise<(q: Q) => Steps<void>>;
};

export type PluginButtons = {
  repositoryRows?: ReadonlyMap<string, RepositoryRows>;
  actions?: ReadonlyMap<string, Answers>;
  /* Why: These answer the buttons with the scope "member" in place of the plugin. */
  accountLinks?: (request: Request) => ReadonlyMap<string, AccountLink>;
  addresses?: (
    workspaceId: string,
    pluginId: string,
    origin: string,
  ) => Promise<Readonly<Partial<Record<"webhook-url" | "callback-url", string | null>>>>;
  actionTimeoutMs?: number;
};

/* Why: Only a plugin that Paws started has functions to call. */
export function pluginButtonsOf(
  plugins: readonly ((Answers & { definition: PluginDefinition }) | undefined)[],
): ReadonlyMap<string, Answers> {
  return new Map(
    plugins.flatMap((plugin) =>
      plugin && (plugin.press || plugin.runAction || plugin.settingsStatus)
        ? [[pluginIdOf(plugin.definition), plugin] as const]
        : [],
    ),
  );
}

type Values = Record<string, unknown>;
export type PluginParts = {
  store: Db;
  plugins: PluginButtons & { saved?: (pluginId: string) => void | Promise<void> };
  workspaceId: string;
  // Security: From the session, never from a request's body.
  userId: string;
  admin: boolean;
  // Why: Where the browser reaches this Paws, for the address a sign-in returns to.
  origin: string;
  off: readonly string[];
  accountLinks: ReadonlyMap<string, AccountLink>;
  definition(id: string): PluginDefinition | undefined;
  slots(id: string): readonly PluginSecretSlot[];
  savedSecrets(id: string): Promise<Map<string, string>>;
  savedValues(id: string): Promise<PluginValues>;
  // Invariant: Checks an unsaved form of the workspace like a save and adds the defaults.
  checkValues(id: string, values: Values): PluginValues;
  audit(subject: string): Promise<void>;
};

/* Security: Null for a secret that can't be saved. A key of several lines stays as it was pasted or uploaded. */
export function secretText({ input = "line" }: PluginSecretSlot, value: string): string | null {
  const text = input === "line" ? value.trim() : value;
  return text.trim() === "" || text.length > (input === "line" ? 8192 : 65_536) ? null : text;
}

/* Security: Removes each secret, also trimmed, written for an address, or line by line, from what a plugin says. */
function cleaner(secrets: ReadonlyMap<string, string>) {
  const exact = [...secrets.values()]
    .flatMap((secret) => [
      secret,
      secret.trim(),
      encodeURIComponent(secret.trim()),
      ...secret.split(/\s+/).filter((part) => part.length >= 16),
    ])
    .filter((part) => part !== "")
    .sort((a, b) => b.length - a.length);
  return (text: string) => exact.reduce((rest, part) => rest.replaceAll(part, "[redacted]"), text);
}
type Clean = ReturnType<typeof cleaner>;

const Status = z.object({ connected: z.boolean().optional(), facts: facts.optional() });
const cleanFacts = (clean: Clean, list: z.infer<typeof facts>) =>
  list.slice(0, 32).map(({ name, text }) => ({
    name: clean(name).slice(0, 200),
    text: clean(text).slice(0, 2000),
  }));

/* Security: Null for a page that the plugin may not open, or an address that holds a secret. */
function openable(url: string, definition: PluginDefinition, clean: Clean) {
  const address = pluginAddress(url, definition.hosts);
  if (address === null) return null;
  const { searchParams, hash } = new URL(address);
  const parts = [address, hash, ...[...searchParams].flat()];
  return parts.every((part) => clean(part) === part) ? address : null;
}

/* Security: Only the names and the outcome go to the log. A plugin's error can hold a secret. */
async function ask<T>(
  what: string,
  timeoutMs: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<{ answer: T } | { answer?: undefined; failed: "late" | "failed" }> {
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  const late = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("late")), { once: true });
  });
  try {
    return { answer: await Promise.race([call(signal), late]) };
  } catch {
    const failed = signal.aborted ? "late" : "failed";
    journal(`${what} ${failed} ms=${Date.now() - started}`);
    return { failed };
  }
}

const scopeOf = ({ scope = "workspace" }: PluginAction) => scope;

async function contextOf(parts: PluginParts, id: string, scope: "workspace" | "member") {
  const { store, workspaceId, userId } = parts;
  const definition = parts.definition(id)!;
  const saved = await parts.savedValues(id);
  if (scope === "workspace") return { workspaceId, values: saved };
  const own = await store.run((q) =>
    readScopedPluginSettingsSteps(q, { definition, workspaceId, scope }, [userId]),
  );
  return { workspaceId, memberId: userId, values: { ...saved, ...own?.rows[0]!.effective } };
}

/* Invariant: What the pages draw for one plugin beside the workspace's form. A member gets only their own part. */
export async function readPluginParts(parts: PluginParts, id: string) {
  const { store, plugins, workspaceId, userId, admin } = parts;
  const definition = parts.definition(id)!;
  const { settings } = definition;
  if (!settings) return {};
  const off = parts.off.includes(id);
  type Functions = Pick<PluginActions, "settingsStatus"> & { press?: unknown; runAction?: unknown };
  const functions: Record<"workspace" | "member", Functions | undefined> = {
    workspace: plugins.actions?.get(id),
    member: parts.accountLinks.get(id) ?? plugins.actions?.get(id),
  };

  async function status(scope: "workspace" | "member") {
    const plugin = functions[scope];
    if (off || !plugin?.settingsStatus) return;
    const asked = await ask(`plugin_status plugin=${id}`, STATUS_TIMEOUT_MS, async (signal) => {
      const secrets = await parts.savedSecrets(id);
      const context = { ...(await contextOf(parts, id, scope)), secrets, signal };
      const { connected, facts: list } = Status.parse(await plugin.settingsStatus!(context));
      return {
        ...(connected === undefined ? {} : { connected }),
        facts: cleanFacts(cleaner(secrets), list ?? []),
      };
    });
    return asked.answer ?? null;
  }
  const buttons = (scope: "workspace" | "member", connected?: boolean) =>
    off || !(functions[scope]?.press ?? functions[scope]?.runAction)
      ? []
      : (settings.actions ?? [])
          .filter(
            (action) =>
              scopeOf(action) === scope &&
              (connected === undefined ||
                action.when === undefined ||
                (action.when === "connected") === connected),
          )
          .map(({ id: action, label, kind, confirm }) => ({ id: action, label, kind, confirm }));

  const own = async () => {
    const part = settingsPart(settings, "member");
    const declared = (settings.actions ?? []).some((action) => scopeOf(action) === "member");
    if (off || !(settingNames(part).length || declared)) return;
    const target = { definition, workspaceId, scope: "member" } as const;
    const read = await store.run((q) => readScopedPluginSettingsSteps(q, target, [userId]));
    const row = read?.rows[0];
    const shown = await status("member");
    return {
      schema: part.schema,
      fields: part.fields ?? [],
      defaults: read?.defaults ?? {},
      revision: row?.revision ?? 0,
      values: row?.values ?? {},
      status: shown,
      actions: buttons("member", shown?.connected),
    };
  };
  if (!admin) return { member: await own() };
  const repositories = async () => {
    const part = settingsPart(settings, "repository");
    if (!settingNames(part).length) return;
    const target = { definition, workspaceId, scope: "repository" } as const;
    const visible = await store.run((q) => memberRepositoriesSteps(q, workspaceId, userId));
    const listed: readonly RepositoryRow[] =
      (await plugins.repositoryRows?.get(id)?.list(workspaceId, visible)) ??
      visible.map((repository) => ({ repository }));
    const read = await store.run((q) =>
      readScopedPluginSettingsSteps(
        q,
        target,
        listed.map(({ repository }) => repository),
      ),
    );
    return {
      schema: part.schema,
      fields: part.fields ?? [],
      defaults: read!.defaults,
      rows: read!.rows.map(({ revision, values }, index) => ({
        ...listed[index]!,
        revision,
        values,
      })),
    };
  };
  const copied = async () => {
    if (!settings.copy?.length) return [];
    const known = await plugins.addresses?.(workspaceId, id, parts.origin);
    return settings.copy.map((entry) => ({ ...entry, value: known?.[entry.id] ?? null }));
  };
  const [shown, member, repository, copy] = await Promise.all([
    status("workspace"),
    own(),
    repositories(),
    copied(),
  ]);
  return {
    status: shown,
    actions: buttons("workspace", shown?.connected),
    presets: settings.presets ?? [],
    links: settings.links ?? [],
    copy,
    member,
    repository,
  };
}

const invalid = (op: RouteContract) =>
  send(op, 400, { error: "Check the plugin settings and try again." });
const denied = (op: RouteContract) => send(op, 403, { error: "Workspace access denied." });
const turnedOff = (op: RouteContract) => send(op, 409, { error: "This plugin is turned off." });
export async function savePluginValues(parts: PluginParts, request: Request): Promise<Response> {
  const op = routes.values;
  const input = await readBody(op, request, 128 * 1024).catch(() => null);
  if (!input) return invalid(op);
  const { pluginId, repository, expectedRevision, values } = input;
  const { store, workspaceId, userId } = parts;
  if (repository !== undefined) {
    const known = () => store.run((q) => memberRepositoriesSteps(q, workspaceId, userId));
    if (!parts.admin || !(await known()).includes(repository)) return denied(op);
  }
  const definition = parts.definition(pluginId);
  if (!definition) return invalid(op);
  if (parts.off.includes(pluginId)) return turnedOff(op);
  const scope = repository === undefined ? "member" : "repository";
  const id = repository ?? userId;
  const rows = repository === undefined ? undefined : parts.plugins.repositoryRows?.get(pluginId);
  let alsoSave: Awaited<ReturnType<RepositoryRows["saving"]>> | undefined;
  if (rows) {
    const target = { definition, workspaceId, scope } as const;
    const { effective } = await store.run((q) => checkScopedPluginSettingsSteps(q, target, values));
    alsoSave = await rows.saving({ workspaceId, repository: id, values: effective });
  }
  const saved = await store.transaction(function* (q) {
    const target = { definition, workspaceId, scope, id, expectedRevision } as const;
    const next = yield* saveScopedPluginSettingsSteps(q, target, values);
    if (alsoSave) yield* alsoSave(q);
    return next;
  });
  if (repository !== undefined) await parts.plugins.saved?.(pluginId);
  else
    await parts.accountLinks
      .get(pluginId)
      ?.saved({ workspaceId, memberId: userId, values: saved.values });
  await parts.audit(
    repository === undefined
      ? `Updated own settings of ${pluginId}`
      : `Updated settings of ${pluginId} for ${repository}`,
  );
  const row = (await rows?.list(workspaceId, [id]))?.[0];
  return send(op, 200, { saved: true, note: row?.note, checkAgain: row?.checkAgain, ...saved });
}

/* Invariant: One press at a time, also with several Paws processes. A press that Paws never ended, as after a crash, stops counting on its own. */
async function hold(store: Db, key: string, forMs: number) {
  const before = await readSetting(store, key);
  if (before !== null && Number(before.split(" ")[0]) > Date.now()) return null;
  const mine = `${Date.now() + forMs} ${ulid()}`;
  if (!(await replaceSetting(store, key, before, mine))) return null;
  return () =>
    store.transaction(function* (q) {
      if ((yield* readSettingForUpdateSteps(q, key)) === mine) yield* deleteSettingSteps(q, key);
    });
}

/* Security: A saved secret never goes to a server that the form names after it was saved. */
export function secretStays(
  op: RouteContract,
  slots: readonly PluginSecretSlot[],
  saved: ReadonlyMap<string, string>,
  before: Values,
  next: Values,
): Response | null {
  const slot = movedSecret(slots, (id) => saved.has(id), before, next);
  const error = `Remove the saved “${slot?.label}” before you change to another server.`;
  return slot ? send(op, 409, { error }) : null;
}

export async function pressPluginButton(parts: PluginParts, request: Request): Promise<Response> {
  const op = routes.actions;
  const input = await readBody(op, request, 128 * 1024).catch(() => null);
  if (!input) return invalid(op);
  const { pluginId: id, action: wanted, values, secrets = {} } = input;
  const { store, plugins, workspaceId, userId } = parts;
  const definition = parts.definition(id);
  const action = definition?.settings?.actions?.find((entry) => entry.id === wanted);
  const link = action && scopeOf(action) === "member" ? parts.accountLinks.get(id) : undefined;
  const plugin = plugins.actions?.get(id);
  if (!definition || !action || !(link ?? plugin?.press ?? plugin?.runAction))
    return send(op, 404, { error: "This plugin has no such button. Reload and try again." });
  const scope = scopeOf(action);
  if (scope === "workspace" && !parts.admin) return denied(op);
  if (parts.off.includes(id)) return turnedOff(op);
  if (scope === "member" && Object.keys(secrets).length) return invalid(op);

  const used = await parts.savedSecrets(id);
  const slots = parts.slots(id);
  const kept = new Map(used);
  for (const slot of Object.keys(secrets)) kept.delete(slot);
  for (const [slot, value] of Object.entries(secrets)) {
    const declared = slots.find((entry) => entry.id === slot);
    const text = declared && secretText(declared, value);
    if (!text) return invalid(op);
    used.set(slot, text);
  }
  const context = await contextOf(parts, id, scope);
  if (values && scope === "workspace") {
    const refused = secretStays(op, slots, kept, context.values, values);
    if (refused) return refused;
    context.values = parts.checkValues(id, values);
  }
  if (values && scope === "member") {
    const target = { definition, workspaceId, scope } as const;
    const own = await store.run((q) => checkScopedPluginSettingsSteps(q, target, values));
    context.values = { ...context.values, ...own.effective };
  }

  const timeoutMs = plugins.actionTimeoutMs ?? ACTION_TIMEOUT_MS;
  const who = scope === "member" ? userId : "";
  const key = `plugin-action:${workspaceId}:${id}:${wanted}:${who}`;
  const release = await hold(store, key, timeoutMs + 10_000);
  if (!release)
    return send(op, 409, { error: `"${action.label}" is still running. Wait until it is done.` });
  try {
    await parts.audit(`Used "${action.label}" of ${id}`);
    const cookies: string[] = [];
    const asked = await ask(`plugin_action plugin=${id} action=${wanted}`, timeoutMs, (signal) => {
      const given: PluginActionContext = { ...context, secrets: new Map(used), signal };
      const { admin, origin } = parts;
      if (link) return link.runAction(wanted, given, (cookie) => cookies.push(cookie));
      return plugin!.press
        ? plugin!.press(wanted, given, { userId, admin, origin })
        : plugin!.runAction!(wanted, given);
    });
    if ("failed" in asked)
      return asked.failed === "late"
        ? send(op, 504, {
            error: `The plugin didn't answer in ${timeoutMs / 1000} seconds, so Paws stopped it.`,
          })
        : send(op, 502, { error: "The plugin couldn't do this. Try again." });
    const result = shownResult(asked.answer, action, definition, cleaner(used));
    if ("error" in result) return send(op, 502, result);
    if (scope === "workspace" && action.kind !== "check") await plugins.saved?.(id);
    const response = send(op, 200, { result });
    for (const cookie of cookies) response.headers.append("set-cookie", cookie);
    return response;
  } finally {
    await release();
  }
}

function shownResult(
  answer: unknown,
  action: PluginAction,
  definition: PluginDefinition,
  clean: Clean,
): PluginActionResult | { error: string } {
  const parsed = Result.safeParse(answer);
  if (!parsed.success || (parsed.data.kind === "open" && action.kind !== "connect"))
    return { error: "The plugin gave an answer that Paws can't show." };
  const result = parsed.data;
  if (result.kind === "message") return { ...result, text: clean(result.text).slice(0, 2000) };
  if (result.kind === "status") return { ...result, facts: cleanFacts(clean, result.facts) };
  const url = openable(result.url, definition, clean);
  return url === null
    ? { error: "Paws didn't open the page, because it isn't on one of the plugin's own sites." }
    : { kind: "open", url };
}

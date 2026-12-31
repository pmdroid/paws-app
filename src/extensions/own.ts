import { openSecret } from "../credentials";
import {
  expireHelperRunsSteps,
  expirePluginPressesSteps,
  expirePluginRowsSteps,
  readSecretSteps,
  workspacePluginSwitchesSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { InstalledExtension } from "../plugin-packages";
import { pluginIdOf, readPluginSettingsSteps } from "../plugin-settings";
import {
  createPluginRegistry,
  entrySlot,
  type IssueAnswer,
  type DataPart,
  type JsonValue,
  type NewIssue,
  type Paws,
  type PluginDefinition,
  type ToolServer,
  type WorkParts,
} from "../plugins";
import { redactAgentText } from "../runner-protocol";
import { bindingName } from "../settings";
import { pluginRows } from "./data";
import { startHelperRun } from "./helper-start";
import { signalsPart } from "./signals";
import { startPart, type TakePress } from "./start";

/* Security: Whose rows and issues these are. Paws fills it in, and a plugin never does. */
export type Owner = Readonly<{ workspaceId: string; package: string; plugin: string }>;
/* Security: What one call is about. A plugin reaches only data of this repository. */
export type Place = Readonly<{ repository: string | null; itemId?: string }>;
export type CreateIssue = (
  owner: Owner,
  place: Place,
  issue: NewIssue,
  signal: AbortSignal,
) => Promise<IssueAnswer>;
type Values = Readonly<Record<string, JsonValue>>;
/* Invariant: What an extension runs with now. A saved change of its settings raises the revision. */
export type Ready = Readonly<{ values: Values; revision: number }>;
export type NotReady = "off" | "settings_missing";

const onlyReads = () => Promise.reject(new Error("Without `changes: true` a tool can only read."));
const readsOnly = (part: DataPart): DataPart => ({
  ...part,
  ...{ add: onlyReads, change: onlyReads, remove: onlyReads },
});

const DAY = 86_400_000;
const PRESS_DAYS = 180;
const HELPER_RUN_DAYS = 30;
const PRUNE_AT_ONCE = 1_000;

export const ownerOf = (
  workspaceId: string,
  { package: name, extension }: InstalledExtension,
): Owner => ({ workspaceId, package: name, plugin: extension.definition.name });

/* Invariant: Null when an admin turned the plugin off in this workspace. */
export function* extensionSettingsSteps(q: Q, workspaceId: string, definition: PluginDefinition) {
  const { off } = yield* workspacePluginSwitchesSteps(q, workspaceId);
  if (off.includes(pluginIdOf(definition))) return null;
  const { values, revision } = yield* readPluginSettingsSteps(q, { workspaceId, definition });
  return { values: { ...definition.settings?.defaults, ...values }, revision };
}

/* Invariant: The one place that gives an extension its parts, so each part has the same limits for events, tools and pages. */
export function createOwnExtensions(
  store: Db,
  dir: string,
  running: () => readonly InstalledExtension[],
  createIssue?: CreateIssue,
) {
  async function ready(
    workspaceId: string,
    { extension: { definition } }: InstalledExtension,
  ): Promise<Ready | NotReady> {
    const state = await store.run((q) => extensionSettingsSteps(q, workspaceId, definition));
    if (!state) return "off";
    const registry = createPluginRegistry([{ definition }]);
    const fits = registry.validateConfig(pluginIdOf(definition), state.values);
    // Why: An extension without required settings runs right after the install.
    return !definition.settings || fits ? state : "settings_missing";
  }

  /* Security: `secrets` collects each secret that the plugin read, so its answer can be cleaned of them. */
  function pawsOf(
    installed: InstalledExtension,
    call: {
      workspaceId: string;
      place: Place;
      values: Values;
      signal: AbortSignal;
      /* Security: For a tool that nobody allowed to change something. */
      readOnly?: boolean;
      /* Security: Only a press of a button brings it, so nothing else can start work. */
      take?: TakePress;
      /* Security: The call sees the settings and the secret of this one server alone. */
      server?: ToolServer;
      /* Why: A saved secret can be an address in a vault. Without this, the plugin gets the address. */
      open?: (value: string) => Promise<string>;
    },
    secrets: string[],
  ): Paws {
    const { definition, data = [], helper } = installed.extension;
    const { workspaceId, place, values, signal, readOnly = false, take, server, open } = call;
    const owner = ownerOf(workspaceId, installed);
    const rows = pluginRows(store, owner, place, data);
    const parts: { [K in keyof WorkParts]: () => WorkParts[K] } = {
      data: () => (readOnly ? readsOnly(rows.part) : rows.part),
      start: () => startPart(owner, rows, signal, take),
      issues: () => ({
        create: async (issue) =>
          readOnly
            ? onlyReads()
            : ((await createIssue?.(
                owner,
                place,
                {
                  ...issue,
                  title: redactAgentText(issue.title, secrets),
                  body: redactAgentText(issue.body, secrets),
                },
                signal,
              )) ?? {
                kind: "refused",
                why: "no_tracker",
                reason: "No issue tracker is connected.",
              }),
      }),
      helper: () => ({
        start: async ({ key }) => {
          if (readOnly) return onlyReads();
          if (!helper) throw new Error("The extension has no helper.");
          signal.throwIfAborted();
          const scope = place.repository ?? "";
          return startHelperRun(store, owner, { collection: helper.reads, scope, key });
        },
      }),
      signals: () =>
        readOnly
          ? { report: onlyReads }
          : signalsPart(store, {
              ...{ workspaceId, signal, repository: place.repository },
              source: pluginIdOf(definition),
              clean: (text) => redactAgentText(text, secrets),
              async values() {
                const now = await ready(workspaceId, installed);
                if (typeof now === "string") return null;
                // Security: What the call began with can only be stricter than what is saved now.
                return values.start === "start" ? now.values : { ...now.values, start: "propose" };
              },
            }),
    };
    const needs = definition.needs.filter((need): need is keyof WorkParts =>
      Object.hasOwn(parts, need),
    );
    return Object.freeze({
      settings: async () => server ?? values,
      now: Date.now,
      signal,
      async secret(slot: string) {
        const claim = definition.settings?.secrets?.find(({ id }) => id === slot);
        if (!claim || !!claim.per !== !!server) return null;
        const name = bindingName(
          workspaceId,
          pluginIdOf(definition),
          server ? entrySlot(slot, server.id) : slot,
          claim.credentialKind,
        );
        const row = await store.run((q) => readSecretSteps(q, name));
        if (!row?.value) return null;
        const saved = openSecret(dir, name, row.value);
        const value = open ? await open(saved) : saved;
        secrets.push(value);
        return value;
      },
      ...Object.fromEntries(needs.map((need) => [need, Object.freeze(parts[need]())])),
    }) as Paws;
  }

  /* Why: Only a running plugin says how long its rows stay, so nothing expires after an update that couldn't start. */
  async function prune(signal: AbortSignal, now = Date.now()): Promise<number> {
    let gone = 0;
    const every = async (step: (q: Q) => Steps<number>) => {
      for (let count = PRUNE_AT_ONCE; count === PRUNE_AT_ONCE; gone += count) {
        signal.throwIfAborted();
        count = await store.run(step);
      }
    };
    await every((q) => expirePluginPressesSteps(q, now - PRESS_DAYS * DAY, PRUNE_AT_ONCE));
    await every((q) => expireHelperRunsSteps(q, now - HELPER_RUN_DAYS * DAY, PRUNE_AT_ONCE));
    for (const { package: name, extension } of running())
      for (const { name: collection, keepDays } of extension.data ?? []) {
        if (keepDays === undefined) continue;
        const of = { package: name, plugin: extension.definition.name, collection };
        await every((q) => expirePluginRowsSteps(q, of, now - keepDays * DAY, PRUNE_AT_ONCE));
      }
    return gone;
  }
  return { list: running, ready, pawsOf, prune };
}
export type OwnExtensions = ReturnType<typeof createOwnExtensions>;

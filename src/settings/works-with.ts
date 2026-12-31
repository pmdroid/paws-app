import { z } from "zod";
import { readSetting, updateSetting, type Db } from "../db";
import {
  BACKGROUND_HELPERS,
  createPluginRegistry,
  PluginConfigError,
  resolvePluginInputs,
  settingEntries,
  settingsPart,
  workLineKey,
  type PluginDefinition,
  type SettingsEntry,
  type WorksWith,
} from "../plugins";
import { pluginIdOf } from "../plugin-settings";
import type { WorkLine } from "./http-contracts";

type Values = Readonly<Record<string, unknown>>;
type Json = z.infer<ReturnType<typeof z.json>>;
export type EntryTools = "untested" | "unavailable" | "none" | "ready";
type Found = Pick<WorkLine, "state" | "text" | "add">;

/* Why: What the page of a plugin already knows about another plugin. */
export type OtherPlugin = Readonly<{
  label: string;
  state: "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";
  enabled: boolean;
  definition: PluginDefinition;
  values: Values;
  problem: string | undefined;
  /* Why: Whether every key of this entry is saved. */
  keySaved: (entry: string) => Promise<boolean>;
}>;
export type WorkSources = Readonly<{
  plugin: (id: string) => OtherPlugin | undefined;
  helpersReady: () => Promise<boolean>;
  entryTools: (id: string, entry: string) => Promise<EntryTools>;
}>;

const isRecord = (value: unknown): value is Values =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/* Why: A list has to hold what is asked for and may hold more. */
function holds(value: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted))
    return Array.isArray(value) && wanted.every((one) => value.some((has) => holds(has, one)));
  if (isRecord(wanted))
    return (
      isRecord(value) &&
      Object.entries(wanted).every(
        ([key, inner]) => Object.hasOwn(value, key) && holds(value[key], inner),
      )
    );
  return value === wanted;
}

const shown = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(shown).join(", ")
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

type FieldNames = Record<string, { title?: string; items?: { properties?: FieldNames } }>;
const listOf = ({ settings }: PluginDefinition) => settings?.secrets?.find(({ per }) => per)?.per;

function missing(definition: PluginDefinition, entry: SettingsEntry, must: Values): string[] {
  const fields = (definition.settings?.schema as { properties?: FieldNames } | undefined)
    ?.properties?.[listOf(definition) ?? ""]?.items?.properties;
  return Object.entries(must)
    .filter(([key, wanted]) => !holds(entry[key], wanted))
    .map(([key, wanted]) => `${fields?.[key]?.title ?? key}: ${shown(wanted)}`);
}

/* Why: Only the list counts here. What else the other plugin still needs must not stop the entry. */
function takes(definition: PluginDefinition, list: string, entries: readonly unknown[]): boolean {
  const settings = settingsPart(definition.settings!, "workspace");
  const { required: _, ...schema } = settings.schema;
  const registry = createPluginRegistry([
    { definition: { ...definition, settings: { ...settings, schema } } },
  ]);
  try {
    resolvePluginInputs(
      registry,
      { [pluginIdOf(definition)]: { [list]: entries } },
      undefined,
      "settings",
    );
    return true;
  } catch (error) {
    if (error instanceof PluginConfigError) return false;
    throw error;
  }
}

async function entryState(
  id: string,
  { definition, label, values, keySaved }: OtherPlugin,
  { value, must = {} }: NonNullable<WorksWith["entry"]>,
  sources: WorkSources,
): Promise<Found> {
  const list = listOf(definition);
  const entries = settingEntries(definition.settings, values);
  if (!list || !entries)
    return { state: "unfit", text: `This version of ${label} has no list for this entry.` };
  const entry = entries.find((one) => one.id === value.id);
  if (!entry) {
    if (!takes(definition, list, [value]))
      return { state: "unfit", text: `This version of ${label} doesn’t take this entry.` };
    if (!takes(definition, list, [...entries, value]))
      return { state: "unfit", text: `The list in ${label} is full. Remove an entry first.` };
    return { state: "add", add: { list, value: value as Record<string, Json> } };
  }
  if (entry.enabled === false)
    return { state: "change", text: `“${value.id}” is turned off in ${label}.` };
  const lacks = missing(definition, entry, must);
  if (lacks.length)
    return { state: "change", text: `“${value.id}” in ${label} still needs ${lacks.join("; ")}.` };
  const tools = await sources.entryTools(id, value.id);
  if (tools === "ready") return { state: "ready" };
  // Why: Some servers need no key. One whose tools work is ready without it.
  if (!(await keySaved(value.id)))
    return { state: "key", text: `Save the key of “${value.id}” in ${label}.` };
  if (tools === "none")
    return { state: "change", text: `Choose at least one tool for “${value.id}” in ${label}.` };
  if (tools === "unavailable")
    return { state: "test", text: "The last test failed. Check the address, key and tools." };
  return { state: "test" };
}

async function stateOf(line: WorksWith, sources: WorkSources): Promise<Found> {
  if (line.with === BACKGROUND_HELPERS)
    return { state: (await sources.helpersReady()) ? "ready" : "helpers" };
  const other = sources.plugin(line.with);
  if (!other) return { state: "install" };
  if (other.state === "waiting_for_restart") return { state: "restart" };
  if (other.state === "failed") return { state: "open", text: `${other.label} can’t start.` };
  if (other.state === "turned_off")
    return { state: "open", text: `Paws turned ${other.label} off, because it got stuck.` };
  if (other.state === "off")
    return { state: "open", text: "Plugins are off for the whole installation." };
  if (!other.enabled) return { state: "turn_on" };
  if (other.problem) return { state: "open", text: other.problem };
  return line.entry ? await entryState(line.with, other, line.entry, sources) : { state: "ready" };
}

/* Invariant: Each state comes from what is saved and running when the page is read. Nothing changes here. */
export function workLines(
  lines: readonly WorksWith[],
  skipped: readonly string[],
  sources: WorkSources,
): Promise<WorkLine[]> {
  return Promise.all(
    lines.map(async (line) => ({
      ...{ key: workLineKey(line), with: line.with, label: line.label, for: line.for },
      optional: line.optional === true,
      skipped: skipped.includes(workLineKey(line)),
      ...(await stateOf(line, sources)),
    })),
  );
}

const Skips = z.record(z.string(), z.array(z.string()));
export type WorkSkips = z.infer<typeof Skips>;
const skipsKey = (workspaceId: string) => "works-with-skips:" + workspaceId;
const parsed = (stored: string | null): WorkSkips => Skips.parse(JSON.parse(stored ?? "{}"));

export const readSkips = async (store: Db, workspaceId: string) =>
  parsed(await readSetting(store, skipsKey(workspaceId)));

export const saveSkip = (
  store: Db,
  workspaceId: string,
  { id, line, skipped }: { id: string; line: string; skipped: boolean },
) =>
  updateSetting(store, skipsKey(workspaceId), (stored) => {
    const skips = parsed(stored);
    const others = (skips[id] ?? []).filter((key) => key !== line);
    return JSON.stringify({ ...skips, [id]: skipped ? [...others, line] : others });
  });

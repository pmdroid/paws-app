import { z } from "zod";
import {
  auditWorkspaceAccessSteps,
  deleteSettingSteps,
  lockPluginPackagesSteps,
  pluginPackagesSteps,
  readSettingsByPrefixSteps,
  readSettingSteps,
  updateSettingSteps,
  type Db,
  type Q,
} from "../db";
import { journal, journalCaught } from "../journal";
import type { PluginGuard } from "./guard";
import type { StuckReport } from "./thread";

const DAY_MS = 24 * 60 * 60_000;
const STOPS_KEY = "plugin-guard:stops";
const OFF_PREFIX = "plugin-guard:off:";
const MAX_STOPS = 20;
const REPEATED = 3;

const plugin = z.object({ package: z.string(), sha256: z.string() });
const report = z.object({
  at: z.number(),
  seconds: z.number(),
  plugin: plugin.nullable(),
  call: z.string().nullable(),
  working: plugin.array(),
});
const stops = report.array();
const stuck = z.object({
  sha256: z.string(),
  at: z.number(),
  seconds: z.number(),
  call: z.string().nullable(),
  /* Why: No single stop showed the cause, but this plugin was the only one at work in each of them. */
  repeated: z.boolean(),
});
/* Why: A plugin with its own process never blocks Paws, but its process can end again and again. */
const ended = z.object({
  sha256: z.string(),
  at: z.number(),
  ended: z.object({ times: z.number(), minutes: z.number(), reason: z.string() }),
});
const turnedOff = z.union([ended, stuck]);
export type TurnedOff = z.infer<typeof turnedOff>;

function parsed<T>(schema: z.ZodType<T>, text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    journalCaught(error, "pluginGuard.read", null);
    return null;
  }
}

/* Why: The stops of the last day after which no plugin was turned off, so they can come again. */
export function* stuckStopsSteps(q: Q, now: number) {
  const list = parsed(stops, yield* readSettingSteps(q, STOPS_KEY)) ?? [];
  return list.filter(({ at }) => at > now - DAY_MS);
}

/* Invariant: Only the plugin whose code Paws stood still in is turned off. When nobody can tell, that takes several stops in a day in which it was the only plugin at work each time. */
function causeOf(found: StuckReport, before: readonly StuckReport[]) {
  if (found.plugin) return { ...found.plugin, repeated: false };
  const last = [...before.filter((stop) => stop.plugin === null), found].slice(-REPEATED);
  if (last.length < REPEATED) return null;
  const common = found.working.filter((own) =>
    last.every(({ working }) =>
      working.some((other) => other.package === own.package && other.sha256 === own.sha256),
    ),
  );
  return common.length === 1 ? { ...common[0]!, repeated: true } : null;
}

async function record(store: Db, found: StuckReport, now: number) {
  const off = await store.transaction(function* (q) {
    yield* lockPluginPackagesSteps(q);
    const known = yield* stuckStopsSteps(q, now);
    const cause = causeOf(found, known);
    const row = cause
      ? (yield* pluginPackagesSteps(q)).findLast(
          (stored) => stored.package === cause.package && stored.sha256 === cause.sha256,
        )
      : undefined;
    // Why: Without the code host nobody could sign in with it to turn it on again, and all work would wait.
    const turnsOff = cause && row && row.kind !== "code-host";
    if (turnsOff) {
      const entry: TurnedOff = {
        sha256: cause.sha256,
        at: found.at,
        seconds: found.seconds,
        call: found.call,
        repeated: cause.repeated,
      };
      yield* updateSettingSteps(q, OFF_PREFIX + cause.package, () => JSON.stringify(entry), now);
    }
    const next = turnsOff ? (cause.repeated ? [] : known) : [...known, found];
    yield* updateSettingSteps(q, STOPS_KEY, () => JSON.stringify(next.slice(-MAX_STOPS)), now);
    return turnsOff ? cause.package : null;
  });
  journal(
    off
      ? `plugin guard: turned off ${off}, because it kept Paws from working`
      : "plugin guard: Paws started again after it stood still. No plugin was turned off",
  );
}

/* Invariant: Only the stored build that ended is turned off, never a newer one. */
export function* turnOffEndedPluginSteps(
  q: Q,
  build: z.infer<typeof plugin>,
  why: Omit<z.infer<typeof ended>, "sha256">,
) {
  yield* lockPluginPackagesSteps(q);
  const row = (yield* pluginPackagesSteps(q)).findLast(
    (stored) => stored.package === build.package && stored.sha256 === build.sha256,
  );
  if (!row) return;
  const entry: TurnedOff = { sha256: build.sha256, ...why };
  yield* updateSettingSteps(q, OFF_PREFIX + build.package, () => JSON.stringify(entry), why.at);
  journal(`plugin turned off: ${build.package}, because its process kept ending`);
}

/* Invariant: Runs before the plugins load, so one that has to stay off never starts. */
export async function beginPluginGuard(store: Db, guard: PluginGuard, now = Date.now()) {
  try {
    const found = parsed(report, guard.report);
    if (found) await record(store, found, now);
    guard.start((await store.run((q) => stuckStopsSteps(q, now))).length);
  } catch (error) {
    // Invariant: Paws runs without its guard rather than not at all.
    journalCaught(error, "pluginGuard.begin", null);
  }
}

export function* turnedOffPluginsSteps(q: Q) {
  const stored = yield* readSettingsByPrefixSteps(q, OFF_PREFIX);
  return new Map(
    [...stored].flatMap(([key, text]) => {
      const entry = parsed(turnedOff, text);
      return entry ? [[key.slice(OFF_PREFIX.length), entry] as const] : [];
    }),
  );
}

export function* forgetTurnedOffSteps(q: Q, name: string) {
  yield* deleteSettingSteps(q, OFF_PREFIX + name);
}

export function* turnOnAgainSteps(
  q: Q,
  actor: { workspaceId: string; userId: string },
  name: string,
  now: number,
) {
  if ((yield* readSettingSteps(q, OFF_PREFIX + name)) === null) return false;
  yield* forgetTurnedOffSteps(q, name);
  yield* auditWorkspaceAccessSteps(q, {
    ...actor,
    action: "plugin.turned_on",
    subject: name,
    now,
  });
  return true;
}

export function whyTurnedOff(entry: TurnedOff): string {
  const when = new Date(entry.at).toISOString().slice(0, 16).replace("T", " at ");
  return `Paws turned this version off on ${when} UTC, because ${causeText(entry)}. Install a fixed version, or turn this one on again.`;
}

function causeText(entry: TurnedOff) {
  if ("ended" in entry) {
    const { times, minutes, reason } = entry.ended;
    return `its process ended ${times} times within ${minutes} minutes, the last time with: "${reason}"`;
  }
  const { seconds, call, repeated } = entry;
  return repeated
    ? `Paws got stuck ${REPEATED} times within a day, and this was the only plugin at work each time`
    : `it kept Paws from working for ${seconds} seconds ${call ? `in "${call}"` : "while it started"}`;
}

/* Why: When no plugin was turned off, a person has to find the cause. */
export function stuckStopChecks(list: readonly StuckReport[], labelOf: (name: string) => string) {
  const last = list.at(-1);
  if (!last) return [];
  const names = [...new Set(last.working.map((entry) => labelOf(entry.package)))].sort();
  const where = last.plugin
    ? `The last time it was in the plugin ${labelOf(last.plugin.package)}${last.call ? ` ("${last.call}")` : ""}, which Paws never turns off by itself.`
    : names.length
      ? `Paws can't tell why. Plugins with unfinished work the last time: ${names.join(", ")}.`
      : "Paws can't tell why. No plugin had unfinished work.";
  const times = list.length === 1 ? "once" : `${list.length} times`;
  return [
    {
      name: "Paws got stuck",
      ok: false,
      detail: `Paws stood still and started itself again ${times} in the last day. ${where} Paws' log has a line for each time. If it goes on, install a fixed version of the plugin or remove it.`,
    },
  ];
}

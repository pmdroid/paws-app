import { z } from "zod";
import {
  approved,
  Evidence,
  one,
  pluginSettings,
  Proposal,
  Report,
  step,
  type LookAgain,
  type Says,
} from "../src/plugins/api";
import { savePluginValues } from "./plugin-values";
import { waitFor } from "./wait-for";
import {
  plan,
  ticket,
  workflowWorld,
  type WorkflowWorld,
  type WorldOptions,
} from "./workflow-files-world";
import { examplePlugin, WATCH } from "./workflow-plugins";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const text = { text: "All good", things: [] };
export const live = { gives: text };
export const look = (lookAgainAfterMs: number): LookAgain => ({ lookAgainAfterMs });

export type Say = Says<typeof WATCH>;
type Came = { gives: typeof text } | LookAgain;
/* Invariant: What each step does in its first call, its second one and so on. The last one counts for all later calls. */
export type Calls = Readonly<Record<string, readonly ((paws: Say) => Came | Promise<Came>)[]>>;

/* Why: Every call of a pretend step comes here, so a test sees how often each one ran and how many at once. */
export function callsOf(calls: Calls) {
  const keys: string[] = [];
  const working = new Set<string>();
  let most = 0;
  const idOf = (key: string) => key.split(":").at(-1)!;
  const count = (id: string) => keys.filter((key) => idOf(key) === id).length;
  return {
    ...{ keys, count, most: () => most, working: () => working.size },
    async call(paws: Say, key: string): Promise<Came> {
      const turn = count(idOf(key));
      keys.push(key);
      working.add(key);
      most = Math.max(most, working.size);
      try {
        const does = calls[idOf(key)] ?? [() => live];
        return await does[Math.min(turn, does.length - 1)]!(paws);
      } finally {
        working.delete(key);
      }
    },
  };
}
type Called = ReturnType<typeof callsOf>["call"];

const page = z.strictObject({ page: z.string().meta({ title: "Page" }) });
/* Why: `watch` reads and may look again. `ship` changes something outside, after a person said yes. */
export function installedDeploys(
  call: Called,
  { name = "deploys", minutes, unset }: { name?: string; minutes?: number; unset?: boolean } = {},
) {
  const about = { title: "Watch", states: WATCH, ...(minutes ? { minutes } : {}) };
  const settings = pluginSettings({ schemaVersion: 1, scope: "workspace", values: page });
  const steps = {
    watch: step([], {
      ...{ ...about, takes: { report: one(Report) }, gives: Evidence },
      run: (paws, { key }) => call(paws, key),
    }),
    plan: step([], {
      ...{ title: "Plan", takes: { report: one(Report) }, gives: Proposal },
      run: async () => ({ gives: plan }),
    }),
    ship: step([], {
      ...{ ...about, title: "Ship", outside: true },
      ...{ takes: { plan: one(approved(Proposal)) }, gives: Evidence },
      /* Why: A plugin that isn't type checked can give back what it may not. */
      run: (paws, { key }) => call(paws, key) as Promise<typeof live>,
    }),
  };
  const extension = examplePlugin(name, { steps }, unset ? settings : undefined);
  const { definition } = extension;
  return {
    installed: {
      package: `@acme/${name}`,
      label: name,
      build: "one",
      extension: extension as never,
    },
    configure: (w: WorkflowWorld) =>
      savePluginValues(w.db, definition, "w", { page: "https://example.com" }),
  };
}

export const fileOf = (...lines: string[]) =>
  [
    "title: Watch",
    "trigger: [{ use: pylon/ticket, with: { route: storefront } }]",
    "repositories: [acme/commerce]",
    "steps:",
    ...lines.map((line) => `  ${line}`),
  ].join("\n");
export const watches = (id: string, plugin = "deploys") =>
  `${id}: { use: ${plugin}/watch, takes: { report: trigger } }`;
export const shipsAs = (id: string) => [
  "plan: { use: deploys/plan, takes: { report: trigger } }",
  "ok: { use: paws/decision, takes: { show: plan }, with: { choices: { go: Ship it } } }",
  `${id}: { use: deploys/ship, when: ok.go, takes: { plan: ok } }`,
];

export async function lookWorld({
  calls = {},
  minutes,
  unset,
  steps = ["watch"],
  lines = [],
  starts = true,
  ...options
}: WorldOptions & {
  calls?: Calls;
  minutes?: number;
  /* Invariant: The plugin is installed and still misses a setting, until `configure`. */
  unset?: boolean;
  steps?: readonly string[];
  lines?: readonly string[];
  starts?: boolean;
} = {}) {
  const w = await workflowWorld({}, options);
  const { call, ...seen } = callsOf(calls);
  const { installed, configure } = installedDeploys(call, {
    ...(minutes ? { minutes } : {}),
    ...(unset ? { unset } : {}),
  });
  w.repository.files = {
    "support/watch": fileOf(...steps.map((id) => watches(id)), ...lines),
  };
  w.repository.commit = "c2";
  const install = () => void w.plugins.push(installed);
  install();
  await w.first.service.read();
  if (starts) await w.start("pylon", "ticket", ticket());
  return {
    ...{ ...seen, w, install, configure: () => configure(w) },
    remove: () => void w.plugins.splice(w.plugins.indexOf(installed), 1),
    setUp: () => w.first.service.setupChanged("w"),
    async execution(id: string) {
      const { execution } = (await w.run()).steps[id]!;
      return (await w.executions()).find((row) => row.id === execution) ?? null;
    },
    /* Why: The jobs run while nothing else does, and then the clock goes on. */
    async pass(ms: number) {
      w.clock.advance(ms);
      return w.drain();
    },
    called: (id: string, times: number) => waitFor(() => seen.count(id) >= times),
    /* Invariant: Several control planes that take their jobs at the same time. */
    async planes(names: readonly string[]) {
      const all = await Promise.all(names.map((name) => w.plane(name)));
      return Promise.all(all.map((plane) => plane.drain()));
    },
    /* Why: The approval before a step that changes something outside. */
    async approve(id?: string) {
      await w.drainTries(async () => (await w.look(id)).steps.ok === "asking");
      return w.decide("ok", "go", plan, id ? { id } : {});
    },
  };
}

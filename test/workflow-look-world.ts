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
import { plan, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";
import { examplePlugin, WATCH } from "./workflow-plugins";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const text = { text: "All good", things: [] };
export const live = { gives: text };
export const look = (lookAgainAfterMs: number): LookAgain => ({ lookAgainAfterMs });

export type Say = Says<typeof WATCH>;
type Came = { gives: typeof text } | LookAgain;
/* Invariant: What a step does in its first call, its second one and so on. The last one counts for all later calls. */
type Calls = readonly ((paws: Say) => Came | Promise<Came>)[];

/* Why: `watch` reads and may look again. `ship` changes something outside, after a person said yes. */
export async function lookWorld({
  calls = {},
  minutes,
  steps = ["watch"],
  beside = false,
  after = false,
  ships = false,
  starts = true,
  unset = false,
  ...options
}: WorldOptions & {
  calls?: Readonly<Record<string, Calls>>;
  minutes?: number;
  steps?: readonly string[];
  /* Invariant: A step that takes what the first one gives. */
  after?: boolean;
  /* Invariant: A step of another plugin, which waits for nothing. */
  beside?: boolean;
  ships?: boolean;
  starts?: boolean;
  /* Invariant: The plugin is installed and still misses a setting, until `configure`. */
  unset?: boolean;
} = {}) {
  const w = await workflowWorld({}, options);
  const made: string[] = [];
  const keys: string[] = [];
  const working = new Set<string>();
  let most = 0;
  const about = { title: "Watch", states: WATCH, ...(minutes ? { minutes } : {}) };
  async function called(paws: Say, key: string): Promise<Came> {
    const id = key.split(":").at(-1)!;
    const turn = made.filter((name) => name === id).length;
    made.push(id);
    keys.push(key);
    working.add(id);
    most = Math.max(most, working.size);
    try {
      const does = calls[id] ?? [() => live];
      return await does[Math.min(turn, does.length - 1)]!(paws);
    } finally {
      working.delete(id);
    }
  }
  const extension = examplePlugin(
    "deploys",
    {
      steps: {
        watch: step([], {
          ...{ ...about, takes: { report: one(Report) }, gives: Evidence },
          run: (paws, { key }) => called(paws, key),
        }),
        plan: step([], {
          ...{ title: "Plan", takes: { report: one(Report) }, gives: Proposal },
          run: async () => ({ gives: plan }),
        }),
        then: step([], {
          ...{ title: "Then", takes: { from: one(Evidence) }, gives: Evidence },
          run: (paws, { key }) => called(paws as never, key) as Promise<typeof live>,
        }),
        ship: step([], {
          ...{ ...about, title: "Ship", outside: true },
          ...{ takes: { plan: one(approved(Proposal)) }, gives: Evidence },
          /* Why: A plugin that isn't type checked can give back what it may not. */
          run: (paws, { key }) => called(paws, key) as Promise<typeof live>,
        }),
      },
    },
    unset
      ? pluginSettings({
          schemaVersion: 1,
          scope: "workspace",
          values: z.strictObject({ page: z.string().meta({ title: "Page" }) }),
        })
      : undefined,
  );
  const installed = {
    ...{ package: "@acme/deploys", label: "deploys", build: "one" },
    extension: extension as never,
  };
  const lines = [
    ...steps.map((id) => `  ${id}: { use: deploys/watch, takes: { report: trigger } }`),
    ...(after ? [`  then: { use: deploys/then, takes: { from: ${steps[0]} } }`] : []),
    ...(beside ? ["  known: { use: workflows/find-work, takes: { report: trigger } }"] : []),
    ...(ships
      ? [
          "  plan: { use: deploys/plan, takes: { report: trigger } }",
          "  ok: { use: paws/decision, takes: { show: plan }, with: { choices: { go: Ship it } } }",
          "  ship: { use: deploys/ship, when: ok.go, takes: { plan: ok } }",
        ]
      : []),
  ];
  w.repository.files = {
    "support/watch": [
      "title: Watch",
      "trigger: [{ use: pylon/ticket, with: { route: storefront } }]",
      "repositories: [acme/commerce]",
      "steps:",
      ...lines,
    ].join("\n"),
  };
  w.repository.commit = "c2";

  const install = () => void w.plugins.push(installed);
  install();
  await w.first.service.read();
  if (starts) await w.start("pylon", "ticket", ticket());
  const execution = async (id: string) => {
    const { execution: of } = (await w.run()).steps[id]!;
    return (await w.executions()).find((one) => one.id === of) ?? null;
  };
  return {
    ...{ w, made, keys, execution, install },
    most: () => most,
    working: () => working.size,
    count: (id: string) => made.filter((name) => name === id).length,
    remove: () => void w.plugins.splice(w.plugins.indexOf(installed), 1),
    configure: () =>
      savePluginValues(w.db, extension.definition, "w", { page: "https://example.com" }),
    setUp: () => w.first.service.setupChanged("w"),
    /* Why: The jobs run while nothing else does, and then the clock goes on. */
    async pass(ms: number) {
      w.clock.advance(ms);
      return w.drain();
    },
    called: (id: string, times = 1) =>
      waitFor(() => made.filter((name) => name === id).length >= times),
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
export type LookWorld = Awaited<ReturnType<typeof lookWorld>>;

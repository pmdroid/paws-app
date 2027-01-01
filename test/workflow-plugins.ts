import { z } from "zod";
import {
  approved,
  Evidence,
  extension,
  Message,
  one,
  PLUGIN_API_VERSION,
  pluginSettings,
  Proposal,
  Report,
  step,
  trigger,
  type Says,
  type StepHost,
  type StepStates,
  type WorkflowKit,
} from "../src/plugins/api";

const Incidents = z.object({
  incidents: z.array(z.object({ id: z.string(), name: z.string(), shortlink: z.string() })),
});
const values = z.strictObject({
  page: z.string().max(300).default("https://status.example.com").meta({ title: "Status page" }),
});
const secrets = z.strictObject({
  key: z.string().meta({ title: "Key", credentialKind: "incidents-key" }),
});

/* Why: Plugins from outside: one step that reads, one that posts, and two more sources of reports. */
const incidents = {
  steps: {
    open: step([], {
      title: "Look for an open incident",
      takes: { report: one(Report) },
      gives: Evidence,
      settings: z.strictObject({ about: z.string().max(100).default("") }),
      run: async (paws, { settings: { about } }) => {
        const { page } = await paws.settings();
        const answer = await fetch(`${String(page)}/api/v2/incidents/unresolved.json`, {
          signal: paws.signal,
        });
        const found = Incidents.parse(await answer.json()).incidents.filter(({ name }) =>
          name.toLowerCase().includes(about.toLowerCase()),
        );
        return {
          gives: {
            text: found.length ? "These incidents are open now." : "",
            things: found.map(({ name, shortlink }) => ({ title: name, link: shortlink })),
          },
        };
      },
    }),
    post: step([], {
      title: "Post an update",
      takes: { message: one(approved(Message), { full: ["text"] }) },
      gives: Message,
      outside: true,
      run: async (paws, { key, takes: { message } }) => {
        const { page } = await paws.settings();
        const answer = await fetch(`${String(page)}/updates`, {
          method: "POST",
          headers: { "Idempotency-Key": key, Authorization: `Bearer ${await paws.secret("key")}` },
          body: JSON.stringify(message.value),
          signal: paws.signal,
        });
        if (!answer.ok) throw new Error(`The status page answered ${answer.status}.`);
        return { gives: message.value };
      },
    }),
  },
} satisfies WorkflowKit;

const checker = {
  steps: {
    plan: step([], {
      title: "Check the plan",
      takes: { proposal: one(Proposal) },
      gives: Evidence,
      run: async (_, { takes: { proposal } }) => ({
        gives: { text: `Checked: ${proposal.title}`, things: [] },
      }),
    }),
  },
} satisfies WorkflowKit;

const intercom = {
  triggers: {
    assigned: trigger({
      title: "A chat assigned in Intercom",
      gives: Report,
      settings: z.strictObject({ inbox: z.string().min(1).max(100) }),
    }),
  },
} satisfies WorkflowKit;
const sentry = {
  triggers: {
    issue: trigger({
      title: "An issue from Sentry",
      gives: Report,
      settings: z.strictObject({ project: z.string() }),
    }),
  },
} satisfies WorkflowKit;

const plugin = (name: string, workflows: WorkflowKit, settings?: ReturnType<typeof declared>) =>
  extension({
    definition: {
      ...{ kind: "extension", name, apiVersion: PLUGIN_API_VERSION },
      implementationVersion: "0.1.0",
      needs: [],
      ...(settings ? { settings } : {}),
    },
    workflows,
  });
const declared = () => pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets });

/* Why: A step that watches something for a while, so it has all kinds of words to say. */
export const WATCH = {
  queued: { means: "waiting", line: "The deploy has not started yet" },
  rolling: {
    ...({ means: "working", line: "{ready} of {all} servers are updated on {host}" } as const),
    outside: "{ready} of {all} servers are updated",
    facts: { ready: "count", all: "count", host: "name" },
  },
  live: { means: "result", line: "All {all} servers are updated", facts: { all: "count" } },
  refused: {
    ...({ means: "problem", line: "The deploy server refused the key" } as const),
    ...({ who: "admin", act: "plugin-settings" } as const),
  },
} as const satisfies StepStates;
export type Watching = StepHost<[]> & Says<typeof WATCH>;
export const deploysPlugin = (run: (paws: Watching) => Promise<z.output<typeof Evidence.schema>>) =>
  plugin("deploys", {
    steps: {
      watch: step([], {
        ...{ title: "Watch the deploy", takes: { report: one(Report) }, gives: Evidence },
        states: WATCH,
        run: async (paws) => ({ gives: await run(paws) }),
      }),
    },
  });

export const examplePlugin = (name: string, workflows: WorkflowKit) => plugin(name, workflows);
export const examplePlugins = () => [
  plugin("incidents", incidents, declared()),
  plugin("checker", checker),
  plugin("intercom", intercom),
  plugin("sentry", sentry),
];

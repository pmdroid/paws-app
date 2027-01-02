import { z } from "zod";
import {
  asks,
  Evidence,
  extension,
  many,
  Message,
  one,
  Period,
  PLUGIN_API_VERSION,
  Proposal,
  Report,
  step,
  type Thing,
  type WorkflowKit,
  works,
} from "../../../src/plugins/api";

const quote = (parts: readonly string[]) => parts.filter(Boolean).join("\n\n");
const asked = (report: z.output<typeof Report.schema>) => quote([report.title, report.text]);
const seen = (notes: readonly z.output<typeof Evidence.schema>[]) =>
  quote(notes.map(({ text, things }) => quote([text, ...things.map(({ title }) => `- ${title}`)])));

const findWork = step(["work"], {
  title: "Find work that already exists",
  takes: { report: one(Report) },
  gives: Evidence,
  states: {
    running: { means: "working", line: "Looking for work that already exists" },
    found: {
      ...{ means: "result", line: "Work that may already cover it: {found}" },
      facts: { found: "count" },
    },
    none: { means: "result", line: "No work covers it yet" },
  },
  run: async (paws, { takes: { report } }) => {
    const things = await paws.work.find(asked(report));
    if (things.length) await paws.say("found", { found: things.length });
    else await paws.say("none", {});
    return { gives: { text: things.length ? "This work may already cover it." : "", things } };
  },
});

/* Invariant: The cause is clear, a try in the repository could show it, or the ticket says too little. */
const ENDS = ["sure", "unsure", "missing"] as const;
const investigate = asks({
  title: "Look for the cause",
  takes: { report: one(Report) },
  gives: Evidence,
  settings: z.strictObject({
    question: z.string().max(2000).default("").meta({ title: "What to look at" }),
  }),
  choices: () => [...ENDS],
  states: { running: { means: "working", line: "Looking for the cause in the code" } },
  ask: {
    tools: true,
    code: true,
    answer: z.strictObject({ found: z.string().max(8000), end: z.enum(ENDS) }),
    question: ({ takes, settings }) => ({
      task: `Find what causes this report. Use the tools you have and read the code. Name files and lines. Mark each guess as a guess. End with "unsure" if running the code could settle it, and with "missing" if the report leaves out what you need. ${settings.question}`,
      data: asked(takes.report),
    }),
    settle: ({ found, end }) => ({ gives: { text: found, things: [] }, choice: end }),
  },
});

/* Invariant: Release 2. */
const tryIt = works({
  title: "Try it in the repository",
  takes: { report: one(Report), notes: many(Evidence) },
  gives: Evidence,
  settings: z.strictObject({
    question: z.string().max(2000).default("").meta({ title: "What to try" }),
    repository: z.string().max(300).default("").meta({ title: "Repository" }),
    minutes: z.number().int().min(5).max(60).default(20).meta({ title: "Minutes at most" }),
  }),
  states: {
    running: { means: "working", line: "An agent tries it in the repository" },
    asking: {
      ...{ means: "person", line: "Somebody has to allow a virtual machine for this" },
      ...{ who: "team", act: "open-run" },
    },
  },
  agent: {
    where: ({ repository, minutes }, all) => ({
      repository:
        all.find((name) => name === repository || (!repository && all.length === 1)) ?? null,
      minutes,
    }),
    answer: z.strictObject({
      found: z.string().max(8000),
      ran: z.array(z.string().max(300)).max(50),
    }),
    question: ({ takes: { report, notes }, settings }) => ({
      task: `Make this problem happen in the checkout and find its cause. Run the tests and checks you need. Don't fix it. ${settings.question}`,
      data: quote([asked(report), seen(notes)]),
    }),
    settle: ({ found, ran }) => ({
      gives: { text: found, things: ran.map((title) => ({ title })) },
    }),
  },
});

const plan = asks({
  title: "Write a plan",
  takes: { report: one(Report), notes: many(Evidence) },
  gives: Proposal,
  settings: z.strictObject({
    instructions: z.string().max(4000).default("").meta({ title: "Instructions" }),
  }),
  states: { running: { means: "working", line: "Writing the plan" } },
  ask: {
    answer: Proposal.schema as unknown as z.ZodObject & typeof Proposal.schema,
    question: ({ takes: { report, notes }, missing, settings }, repositories) => ({
      task: `Write a plan that a coding agent can work from. Choose one of these repositories, or none: ${repositories.join(", ")}. Customer details go only into notes. Say under "missing" what a person still has to find out. ${settings.instructions}`,
      data: quote([asked(report), seen(notes), ...missing.map((text) => `No result: ${text}`)]),
    }),
    settle: (answer, _, repositories) => ({
      gives: {
        ...answer,
        /* Invariant: The helper can only choose from the file's list. */
        repository: repositories.includes(answer.repository) ? answer.repository : "",
      },
    }),
  },
});

const answer = asks({
  title: "Write an answer",
  takes: { report: one(Report), notes: many(Evidence) },
  gives: Message,
  settings: z.strictObject({
    instructions: z.string().max(4000).default("").meta({ title: "Instructions" }),
  }),
  states: { running: { means: "working", line: "Writing the answer" } },
  ask: {
    tools: true,
    answer: Message.schema as unknown as z.ZodObject & typeof Message.schema,
    question: ({ takes: { report, notes }, settings }) => ({
      task: `Write an answer that a person can send. ${settings.instructions}`,
      data: quote([asked(report), seen(notes)]),
    }),
    settle: (gives) => ({ gives }),
  },
});

const sumOf = (things: readonly Thing[]) => things.reduce((sum, { count = 1 }) => sum + count, 0);
const failedChecks = step(["quality"], {
  title: "Count failed checks",
  takes: { period: one(Period) },
  gives: Evidence,
  states: {
    running: { means: "working", line: "Counting the failed checks" },
    counted: {
      ...{ means: "result", line: "Failed checks: {failed}" },
      facts: { failed: "count" },
    },
  },
  run: async (paws, { takes: { period } }) => {
    const things = await paws.quality.failedChecks(period.from, period.to);
    await paws.say("counted", { failed: sumOf(things) });
    return { gives: { text: "Failed checks", things } };
  },
});
const findings = step(["quality"], {
  title: "Count review findings",
  takes: { period: one(Period) },
  gives: Evidence,
  states: {
    running: { means: "working", line: "Counting the review findings" },
    counted: {
      ...{ means: "result", line: "Review findings: {found}" },
      facts: { found: "count" },
    },
  },
  run: async (paws, { takes: { period } }) => {
    const things = await paws.quality.findings(period.from, period.to);
    await paws.say("counted", { found: sumOf(things) });
    return { gives: { text: "Review findings", things } };
  },
});

const lines = (things: readonly Thing[]) =>
  things
    .map(({ title, count }) => `- ${title}${count === undefined ? "" : `: ${count}`}`)
    .join("\n");
const summary = step([], {
  title: "Put it into one text, by team",
  takes: { notes: many(Evidence) },
  gives: Message,
  settings: z.strictObject({
    title: z.string().max(200).default("Summary").meta({ title: "Title" }),
  }),
  states: {
    running: { means: "working", line: "Putting it into one text" },
    written: {
      ...{ means: "result", line: "Lines in the text: {lines}" },
      facts: { lines: "count" },
    },
    nothing: { means: "result", line: "There is nothing to report" },
  },
  run: async (paws, { takes: { notes }, settings }) => {
    const all = notes.flatMap(({ text, things }) =>
      things.map((thing) => ({ ...thing, title: `${text}, ${thing.title}` })),
    );
    if (all.length) await paws.say("written", { lines: all.length });
    else await paws.say("nothing", {});
    const groups = Object.groupBy(all, ({ group = "Without a team" }) => group);
    const text = Object.entries(groups)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([group, things = []]) => `${group}\n${lines(things)}`)
      .join("\n\n");
    return { gives: { title: settings.title, text: text.slice(0, 8000) || "Nothing to report." } };
  },
});

/* Invariant: Later: a way for each kind of report, such as "urgent". */
const route = step([], {
  title: "Go different ways by severity",
  takes: { report: one(Report) },
  gives: Report,
  settings: z.strictObject({
    ways: z.record(z.string(), z.array(z.enum(["low", "medium", "high"]))).meta({ title: "Ways" }),
  }),
  choices: ({ ways }) => [...Object.keys(ways), "other"],
  states: {
    running: { means: "working", line: "Choosing the way" },
    chosen: {
      ...{ means: "result", line: "It goes the way {way}", outside: "Its way is chosen" },
      facts: { way: "name" },
    },
  },
  run: async (paws, { takes: { report }, settings: { ways } }) => {
    const [choice = "other"] =
      Object.entries(ways).find(([, all]) => report.severity && all.includes(report.severity)) ??
      [];
    await paws.say("chosen", { way: choice });
    return { gives: report, choice };
  },
});

export const workflows = {
  steps: {
    ...{ "find-work": findWork, investigate, try: tryIt, plan, answer },
    ...{ "failed-checks": failedChecks, "review-findings": findings, summary, route },
  },
} satisfies WorkflowKit;

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "workflows",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: ["work", "quality"],
      worksWith: [
        {
          with: "background-helpers",
          label: "Background helpers",
          for: "They investigate and write the plans. The text of each ticket goes to the provider that you choose there.",
        },
        {
          with: "extension:mcp",
          label: "Datadog",
          for: "Lets a step look at logs and traces. Use a service access token that may only read (mcp_read). Change the address if your Datadog isn't on datadoghq.com.",
          optional: true,
          entry: {
            value: {
              ...{ id: "datadog", url: "https://mcp.datadoghq.com/v1/mcp", format: "bearer" },
              tools: [
                ...["search_datadog_logs", "search_datadog_spans"],
                ...["get_datadog_trace", "search_datadog_incidents"],
              ],
              ...{ roles: ["helper"], enabled: true },
            },
            must: { roles: ["helper"] },
          },
        },
        {
          with: "extension:mcp",
          label: "Sentry",
          for: "Lets a step look at errors. As the key, save the word Sentry-Bearer, a space and a Sentry token that may only read. The Sentry plugin itself only turns alerts into proposals.",
          optional: true,
          entry: {
            value: {
              ...{ id: "sentry", url: "https://mcp.sentry.dev/mcp", format: "plain" },
              ...{ tools: ["search_issues"], roles: ["helper"], enabled: true },
            },
            must: { roles: ["helper"] },
          },
        },
      ],
    },
    workflows,
  });

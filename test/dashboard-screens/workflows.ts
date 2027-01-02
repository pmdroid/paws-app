import {
  WORKFLOWS_API_PATH,
  type WorkflowRunLine,
  type WorkflowRunPage,
  type WorkflowRunsResponse,
  type WorkflowRunStep,
  type WorkflowSettingsResponse,
  type WorkflowShown,
  type WorkflowsResponse,
  type WorkflowsWaitingResponse,
} from "../../src/dashboard/src/workflows";
import { workStatus, workStep } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const MINUTE = 60_000;
const COMMIT = "4f1c9d2ab03e5d6f7a8b9c0d1e2f3a4b5c6d7e8f";
const [SHOP, WEB, CONFIG] = ["acme/shop", "acme/web", "acme/config"];

const overview: WorkflowsResponse = {
  source: {
    ...{ repository: CONFIG, commit: COMMIT, readAt: now - 3 * MINUTE, problem: null },
    link: `https://github.com/${CONFIG}/commit/${COMMIT}`,
  },
  files: [
    {
      ...{ id: "default", team: null, path: ".paws/workflows/default.yaml", link: null },
      ...{ title: "Issues", problem: null, runs: true },
      triggers: [{ title: "An issue", settings: [] }],
    },
    {
      ...{ id: "support/tickets", team: "support", link: null, problem: null, runs: true },
      ...{ path: ".paws/workflows/support/tickets.yaml", title: "Support tickets" },
      triggers: [
        { title: "A ticket from Pylon", settings: [{ name: "route", value: "checkout" }] },
      ],
    },
    {
      ...{ id: "web/weekly", team: "web", link: null, title: "Weekly report", runs: true },
      ...{ path: ".paws/workflows/web/weekly.yaml" },
      problem: "report: there is no step sumary.",
      triggers: [{ title: "On a schedule", settings: [{ name: "every", value: "week" }] }],
    },
  ],
  teams: ["support", "web"],
};

const line = (id: string, more: Partial<WorkflowRunLine>): WorkflowRunLine => ({
  ...{ id, team: "support", workflow: "support/tickets", workflowTitle: "Support tickets" },
  ...{ title: "", state: "running", since: now - 12 * MINUTE, waitsForMe: false },
  ...more,
});
const first = line("R1", {
  ...{ title: "Checkout fails with a discount code", state: "waiting", waitsForMe: true },
});
const runs = [
  first,
  line("R2", { title: "The invoice shows the wrong address", since: now - 4 * MINUTE }),
  line("R3", { title: "Search finds no archived orders", state: "done", since: now - 1e7 }),
  line("R4", {
    ...{ team: "web", workflow: "web/weekly", workflowTitle: "Weekly report" },
    ...{ title: "Weekly report", state: "stopped", since: now - 1e8 },
  }),
];

const shown = (more: Partial<WorkflowShown>): WorkflowShown => ({
  ...{ title: null, link: null, parts: [], things: [], hidden: 0 },
  ...more,
});
const part = (label: string, text: string) => ({ label, text, at: null });
const step = (name: string, title: string, more: Partial<WorkflowRunStep>): WorkflowRunStep => ({
  ...{ name, title, after: [], state: "open", optional: false, tries: 1, result: null },
  ...{ says: null, looked: null, choice: null, reason: null, hint: null, by: null },
  ...{ mayRetry: false, write: null, worked: null },
  ...more,
});
const plan = {
  title: "Apply a discount code before the tax",
  problem: "The checkout answers with an error when an order has a discount code and a tax.",
  evidence: "src/checkout/total.ts subtracts the discount after it rounded the tax.",
  scope: "Only the total of the checkout.",
  accept: "An order with a discount code and a tax can be paid.",
  repository: SHOP,
};
const text = (name: string, title: string, maxLength: number) => ({
  ...{ name, kind: "text" as const, required: true },
  schema: { type: "string", title, maxLength },
});
const steps = [
  step("same", "Find work that already exists", { state: "done", optional: true }),
  step("look", "Look for the cause", {
    ...{ state: "done", choice: "unsure", optional: true },
    result: shown({ parts: [part("Text", plan.evidence)] }),
  }),
  step("try", "Try it in the repository", {
    ...{ state: "done", optional: true, by: "Jamie Chen" },
    looked: { commands: ["bun test test/checkout.test.ts"], commit: COMMIT },
  }),
  step("plan", "Write a plan", { state: "done", after: ["same", "look", "try"] }),
  step("decide", "Ask a person", { state: "asking", after: ["plan"] }),
  step("start", "Start the coding agent", { after: ["decide"] }),
  step("save", "Save the work for later", { after: ["decide"] }),
];
const MEANS = {
  done: { means: "done", code: "done", line: "Done" },
  asking: { means: "person", code: "decision", line: "Waiting for a decision", asks: true },
} as const;
const page: WorkflowRunPage = {
  ...first,
  generatedAt: new Date(now).toISOString(),
  status: {
    ...workStatus({ means: "person", code: "decision", line: "Waiting for a decision" }),
    ...{ who: { kind: "you", name: null }, since: new Date(first.since).toISOString() },
    step: { run: first.id, id: "decide", title: "Ask a person", plugin: null },
    ...{ detail: null, rounds: [] },
    steps: steps.map(({ name, title, state, optional }) =>
      workStep({ id: name, title, optional, ...(state in MEANS ? MEANS[state as "done"] : {}) }),
    ),
  },
  ...{ revision: 4, open: true, replacedBy: null, why: null, machines: [], work: null },
  file: { path: ".paws/workflows/support/tickets.yaml", commit: COMMIT, link: null },
  blocked: null,
  trigger: {
    title: "A ticket from Pylon",
    shown: shown({
      title: "Checkout fails with a discount code",
      parts: [part("Text", "Customers can't pay when they enter a code."), part("Number", "418")],
    }),
  },
  asks: [
    {
      ...{ step: "decide", title: "Ask a person", missing: [], mayAskAgain: true },
      show: shown({ parts: [part("Notes for you", "Two customers wrote about this today.")] }),
      form: {
        fields: [
          text("title", "Title", 200),
          text("problem", "Problem", 4000),
          text("evidence", "Evidence", 4000),
          text("scope", "Scope", 4000),
          text("accept", "Done when", 2000),
          {
            ...{ name: "repository", kind: "repository", required: true },
            schema: {
              ...{ type: "string", title: "Repository", shows: "repository" },
              oneOf: [SHOP, WEB].map((one) => ({ const: one, title: one })),
            },
          },
        ],
        value: plan,
      },
      notes: [
        shown({
          parts: [part("Text", "This work may already cover it.")],
          things: [
            {
              ...{ id: "0.0", title: "Round the tax once for each order", link: null },
              ...{ work: null, group: SHOP, count: null },
            },
          ],
        }),
      ],
      buttons: [
        { choice: "start", label: "Start work" },
        { choice: "later", label: "Save for later" },
        { choice: "dismiss", label: "Dismiss" },
      ],
    },
  ],
  steps,
};
const settings: WorkflowSettingsResponse = {
  ...{ repository: CONFIG, repositories: [CONFIG, SHOP, WEB] },
  people: [
    { id: "admin", name: "Jamie Chen" },
    { id: "aisha", name: "Aisha Khan" },
  ],
  teams: [
    {
      ...{ name: "support", people: ["admin", "aisha"], repositories: [SHOP, WEB] },
      ...{ machines: "ask", machinesBy: "Jamie Chen" },
    },
    { name: "web", people: ["aisha"], repositories: [WEB], machines: "off", machinesBy: null },
  ],
};

const api = {
  ...statusApi(),
  [WORKFLOWS_API_PATH]: overview,
  [`${WORKFLOWS_API_PATH}/waiting`]: { count: 1 } satisfies WorkflowsWaitingResponse,
  [`${WORKFLOWS_API_PATH}/runs`]: { runs, next: null } satisfies WorkflowRunsResponse,
  [`${WORKFLOWS_API_PATH}/runs/R1`]: page,
  [`${WORKFLOWS_API_PATH}/settings`]: settings,
};
const widths = [1440, 1024, 390];
export default [
  { name: "workflows", path: "/workflows", ready: ".wf-row", widths, api },
  { name: "workflow-files", path: "/workflows/files", ready: ".wf-file", widths, api },
  { name: "workflow-settings", path: "/workflows/settings", ready: ".wf-settings", widths, api },
  { name: "workflow-run", path: "/workflows/runs/R1", ready: ".wf-ask", widths, api },
] satisfies Screen[];

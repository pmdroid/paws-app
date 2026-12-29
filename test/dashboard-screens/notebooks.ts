import { SCREEN_NOW, statusApi, type Screen } from "./screen";

type Kind = "user" | "project" | "repository";
type Change = { action: "add" | "patch" | "remove"; before?: string; after?: string } & {
  actor?: string;
  item?: string;
  hoursAgo: number;
  undoable?: boolean;
};

const LIMITS = { user: 4_000, project: 12_000, repository: 48_000 };
const NOW = Date.parse(SCREEN_NOW);

function notebook(kind: Kind, id: string, name: string, notes: string[], changes: Change[] = []) {
  const size = notes.reduce((total, note) => total + note.length, 0);
  const limit = LIMITS[kind];
  return {
    summary: { kind, id, name, size, limit },
    detail: {
      kind,
      id,
      revision: changes.length,
      size,
      limit,
      episodicSize: id === "billing" ? notes[2]!.length : 0,
      episodicLimit: limit * 10,
      entries: notes.map((body, index) => ({
        ...{ id: `${id}-note-${index}`, body, updatedAt: NOW, triggers: [], scopeGlobs: [] },
        ...(id === "billing" && index === 0
          ? { triggers: ["export", "column order"], scopeGlobs: ["src/billing/**"] }
          : {}),
        ...(id === "billing" && index === 2 ? { tier: "episodic" } : { tier: "core" }),
        ...(id === "billing" && index === 1
          ? {
              expiresAt: NOW - 86_400_000,
              expiresNote: "the exporter rewrite ships",
              expired: true,
            }
          : {}),
      })),
      origins: [
        { by: { itemId: "item-142" }, label: "ENG-142" },
        { by: { actorId: "mara" }, label: "Mara Lind" },
      ],
      changes: changes.map(({ hoursAgo, ...change }, index) => ({
        ...{ id: `${id}-change-${index}`, entryId: `${id}-note-${index}` },
        ...{ before: null, after: null, item: null, actor: null, undoable: true },
        ...change,
        at: NOW - hoursAgo * 3_600_000,
      })),
    },
  };
}

const own = notebook(
  "user",
  "aisha",
  "Your notebook",
  [
    "Ask Jonas Berg before changing the billing export. His team reads the CSV column order.",
    "Review the retry plan on Thursdays, before the weekly release is cut.",
    "Prefer small pull requests: one migration, one behaviour change.",
  ],
  [
    {
      action: "patch",
      before: "Review the retry plan on Fridays.",
      after: "Review the retry plan on Thursdays, before the weekly release is cut.",
      actor: "Aisha Khan",
      hoursAgo: 3,
    },
    {
      action: "add",
      after: "Prefer small pull requests: one migration, one behaviour change.",
      actor: "Aisha Khan",
      hoursAgo: 27,
    },
    {
      action: "remove",
      before: "Staging is read-only until the database move is finished.",
      actor: "Aisha Khan",
      hoursAgo: 75,
    },
  ],
);

const projects = [
  notebook(
    "project",
    "billing",
    "Billing exports",
    [
      "Exports keep the column order from version 2. Two customers import the file by position.",
      "Amounts are stored in minor units; format them only in the exporter.",
      "A failed export is retried three times, then a person decides.",
    ],
    [
      {
        action: "patch",
        before: "A failed export is retried twice.",
        after: "A failed export is retried three times, then a person decides.",
        actor: "Mara Lind",
        hoursAgo: 5,
      },
      {
        action: "add",
        after: "Amounts are stored in minor units; format them only in the exporter.",
        item: "ENG-142",
        hoursAgo: 30,
      },
    ],
  ),
  notebook("project", "onboarding", "Onboarding checklist", [
    "The checklist hides a step once it is done; never reorder the remaining steps.",
    "Copy for each step lives beside the step, not in the translations file.",
  ]),
  notebook("project", "search", "Search quality", [
    "Ranking changes need the offline set in fixtures/search before review.",
  ]),
];

const repositories = [
  notebook("repository", "acme/platform", "acme/platform", [
    "Run the migrations test alone first: it owns the shared database.",
  ]),
];

function api(yours: ReturnType<typeof notebook>, others: ReturnType<typeof notebook>[]) {
  const all = [yours, ...others];
  return {
    ...statusApi(),
    "/api/notebooks": { notebooks: all.map(({ summary }) => summary) },
    ...Object.fromEntries(
      all.map(({ summary, detail }) => [
        `/api/notebooks/${summary.kind}/${encodeURIComponent(summary.id)}`,
        detail,
      ]),
    ),
    "/api/notebooks/project/billing/forget": {
      by: { itemId: "item-142" },
      revision: 2,
      entries: [
        {
          ...{ id: "billing-note-1", lineage: "single", others: [], earlier: null },
          body: "Amounts are stored in minor units; format them only in the exporter.",
        },
        {
          ...{ id: "billing-note-2", lineage: "mixed" },
          body: "A failed export is retried three times, then a person decides.",
          others: [{ item: null, actor: "Mara Lind" }],
          earlier: "A failed export is retried twice.",
        },
      ],
    },
  };
}

const shared = [...projects, ...repositories];
const page = { path: "/notebooks", ready: "#content h1" };
const filled = api(own, shared);

export default [
  {
    ...page,
    name: "notebooks",
    api: api(notebook("user", "aisha", "Your notebook", []), shared),
  },
  { ...page, name: "notebooks-written", api: filled },
  {
    ...page,
    name: "notebooks-unsaved",
    api: filled,
    async act(at) {
      const notes = at.getByLabel("Notes", { exact: true });
      await notes.press("Control+End");
      await notes.pressSequentially("\n\nMara Lind owns search quality until March.");
    },
  },
  {
    ...page,
    name: "notebooks-projects",
    api: filled,
    async act(at) {
      await at.getByRole("button", { name: "Projects 3" }).click();
      if (await at.locator("[data-notebook-select]").count())
        await at.getByLabel("Notes", { exact: true }).waitFor();
      else await at.getByText("Billing exports").click();
    },
  },
  {
    ...page,
    name: "notebooks-audience",
    api: filled,
    async act(at) {
      await at.getByRole("button", { name: "Projects 3" }).click();
      await at.getByText("Where each note goes").click();
      await at.getByRole("button", { name: /^Change settings of: Exports/ }).click();
    },
  },
  {
    ...page,
    name: "notebooks-forget",
    api: filled,
    async act(at) {
      await at.getByRole("button", { name: "Projects 3" }).click();
      await at.getByText("Forget notes from an issue or person").click();
      await at.getByRole("button", { name: "Show notes" }).click();
      await at.getByLabel("Notes to forget").waitFor();
    },
  },
] satisfies Screen[];

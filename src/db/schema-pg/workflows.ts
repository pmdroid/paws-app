import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { execution } from "./executions";
import { workItem } from "./items";
import { jsonb } from "./types";
import { workspace, workspaceUser } from "./workspace";

/* Security: Only an admin picks the repository that holds the workflow files. */
export const workflowSource = pgTable("workflow_source", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id),
  repository: text().notNull(),
  commit: text(),
  readAt: bigint("read_at", { mode: "number" }),
  problem: text(),
});

/* Security: Only an admin saves these. A file can use what its team has, and can't change it. */
export const workflowTeam = pgTable(
  "workflow_team",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text().notNull(),
    people: jsonb().$type<string[]>().notNull(),
    repositories: jsonb().$type<string[]>().notNull(),
    /* Security: A machine costs money and runs commands, so it is off until an admin allows it. */
    machines: text().$type<"off" | "ask" | "automatic">().notNull().default("off"),
    /* Invariant: The admin who set `machines`. A machine that starts by itself is theirs. */
    machinesBy: text("machines_by").references(() => workspaceUser.id),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.name] }),
    check("workflow_team_machines", sql`machines IN ('off','ask','automatic')`),
    check("workflow_team_machines_by", sql`machines = 'off' OR machines_by IS NOT NULL`),
  ],
);

export const workflowFile = pgTable(
  "workflow_file",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    /* Invariant: `team/name`, or only the name for a file that counts for every team. */
    workflow: text().notNull(),
    team: text(),
    path: text().notNull(),
    object: text().notNull(),
    text: text().notNull(),
    /* Invariant: The newest version that was right, or null if there never was one. */
    definition: jsonb(),
    goodObject: text("good_object"),
    commit: text(),
    problem: text(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.workflow] })],
);

export const workflowRun = pgTable(
  "workflow_run",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    workflow: text().notNull(),
    team: text(),
    /* Invariant: What the run is about, the same in every workflow that it started. */
    subject: text().notNull(),
    /* Invariant: Counts the runs of one workflow for one subject. Only the newest can go on. */
    version: integer().notNull(),
    trigger: text().notNull(),
    /* Invariant: The file as it was at the start. A later change doesn't touch this run. */
    definition: jsonb().notNull(),
    commit: text(),
    input: jsonb().notNull(),
    content: text().notNull(),
    itemId: text("item_id").references(() => workItem.id),
    why: text(),
    closed: text().$type<"stopped" | "replaced">(),
    state: text().$type<"running" | "waiting" | "stopped" | "done" | "replaced">().notNull(),
    revision: integer().notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("workflow_run_version").on(
      table.workspaceId,
      table.workflow,
      table.subject,
      table.version,
    ),
    uniqueIndex("workflow_run_open_item")
      .on(table.itemId)
      .where(sql`ended_at IS NULL`),
    index("workflow_run_item").on(table.itemId),
    index("workflow_run_newest").on(table.workspaceId, table.createdAt),
  ],
);

/* Invariant: Finished words of a step. Whoever reads them needs no plugin. */
export type StepWords = {
  state: string;
  means: "working" | "waiting" | "result" | "person" | "problem";
  line: string;
  detail: string | null;
  /* Security: Only these two may leave Paws. `outsideFile` are the words of the workflow file, which an admin allows apart. */
  outside: string | null;
  outsideFile: string | null;
  who: "starter" | "team" | "admin" | "outside" | null;
  act: "plugin-settings" | "connections" | "open-run" | null;
};
/* Invariant: `running` counts until the step says something, and `asking` while a person decides. */
export type FixedWords = { running: StepWords | null; asking: StepWords | null };

export const workflowStep = pgTable(
  "workflow_step",
  {
    runId: text("run_id").notNull(),
    name: text().notNull(),
    state: text()
      .$type<"open" | "ready" | "running" | "asking" | "done" | "skipped" | "failed" | "unclear">()
      .notNull(),
    executionId: text("execution_id").references(() => execution.id),
    /* Invariant: The last result. It stays readable while the step runs again. */
    gives: jsonb(),
    choice: text(),
    reason: text(),
    hint: text(),
    by: text(),
    /* Invariant: Since when a ready step waits for an admin to set up its plugin. It has no execution then. */
    setupSince: bigint("setup_since", { mode: "number" }),
    /* Invariant: The plugin's title and its fixed words when the run began. They outlive the plugin. */
    title: text(),
    words: jsonb().$type<FixedWords>(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.name] }),
    foreignKey({ columns: [table.runId], foreignColumns: [workflowRun.id] }).onDelete("cascade"),
    index("workflow_step_execution").on(table.executionId),
    index("workflow_step_ready")
      .on(table.runId)
      .where(sql`state = 'ready'`),
  ],
);

/* Why: Apart from `workflow_step`, since saving a step moves the run's revision and then a person's press is refused. */
export const workflowStepSaid = pgTable(
  "workflow_step_said",
  {
    runId: text("run_id").notNull(),
    step: text().notNull(),
    /* Invariant: The words count only while this is the step's current execution. */
    executionId: text("execution_id")
      .notNull()
      .references(() => execution.id),
    state: text().notNull(),
    means: text().$type<StepWords["means"]>().notNull(),
    facts: jsonb().$type<Record<string, string | number>>().notNull(),
    line: text().notNull(),
    detail: text(),
    outside: text(),
    outsideFile: text("outside_file"),
    who: text().$type<StepWords["who"]>(),
    act: text().$type<StepWords["act"]>(),
    until: bigint({ mode: "number" }),
    /* Invariant: When this state began, and when the step last said something. */
    since: bigint({ mode: "number" }).notNull(),
    saidAt: bigint("said_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.step] }),
    /* Why: The step and not the run. Saving words would otherwise wait for the lock of the run while it holds the execution,
     * and whoever has the run waits for the execution. */
    foreignKey({
      columns: [table.runId, table.step],
      foreignColumns: [workflowStep.runId, workflowStep.name],
    }).onDelete("cascade"),
    index("workflow_step_said_execution").on(table.executionId),
  ],
);

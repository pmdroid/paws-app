import { WORKFLOW_MACHINES, WORKFLOW_RUN_STATES, WORKFLOW_STEP_STATES } from "../../core";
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
    machines: text({ enum: WORKFLOW_MACHINES }).notNull().default("off"),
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

export const WORKFLOW_RUN_CLOSED = ["stopped", "replaced"] as const;
export type WorkflowRunClosed = (typeof WORKFLOW_RUN_CLOSED)[number];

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
    closed: text({ enum: WORKFLOW_RUN_CLOSED }),
    state: text({ enum: WORKFLOW_RUN_STATES }).notNull(),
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
    check("workflow_run_closed", sql`${table.closed} IN ('stopped', 'replaced')`),
    check(
      "workflow_run_state",
      sql`${table.state} IN ('running', 'waiting', 'stopped', 'done', 'replaced')`,
    ),
  ],
);

export const workflowStep = pgTable(
  "workflow_step",
  {
    runId: text("run_id").notNull(),
    name: text().notNull(),
    state: text({ enum: WORKFLOW_STEP_STATES }).notNull(),
    executionId: text("execution_id").references(() => execution.id),
    /* Invariant: The last result. It stays readable while the step runs again. */
    gives: jsonb(),
    choice: text(),
    reason: text(),
    hint: text(),
    by: text(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.name] }),
    foreignKey({ columns: [table.runId], foreignColumns: [workflowRun.id] }).onDelete("cascade"),
    index("workflow_step_execution").on(table.executionId),
    check(
      "workflow_step_state",
      sql`${table.state} IN ('open', 'ready', 'running', 'asking', 'done', 'skipped', 'failed', 'unclear')`,
    ),
  ],
);

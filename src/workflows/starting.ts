import { findFile } from "../configuration";
import {
  emitJobReady,
  lockNewestWorkflowRunSteps,
  workflowFilesSteps,
  workflowTeamsSteps,
  type Db,
  type WorkflowFileRow,
} from "../db";
import { journalCaught } from "../journal";
import type { Event } from "../plugins";
import { problems, type Definition, type Kit } from "./definition";
import { FOLDER } from "./files";
import { takenOf } from "./reading";
import { checkedGives } from "./results";
import { beginSteps, fits, type With } from "./runner";
import { due, type Schedule } from "./schedule";

export const SCHEDULE = "paws/schedule";

type Ready = Readonly<{
  id: string;
  team: string | null;
  definition: Definition;
  commit: string | null;
  createdAt: number;
}>;

/* Invariant: The files that may start a run now: right once, allowed for their team, and with every part installed. */
async function readyFiles(store: Db, workspaceId: string, kit: Kit): Promise<Ready[]> {
  const { rows, teams } = await store.run(function* (q) {
    const held: WorkflowFileRow[] = yield* workflowFilesSteps(q, workspaceId);
    return { rows: held, teams: yield* workflowTeamsSteps(q, workspaceId) };
  });
  const taken = takenOf(rows);
  const byName = Object.fromEntries(teams.map(({ name, ...team }) => [name, team]));
  return rows.flatMap(({ workflow, commit, createdAt }) => {
    const found = findFile(FOLDER, taken, byName, workflow);
    if (found.kind === "none") return [];
    const { id, team, value } = found.file;
    const definition = value as Definition;
    return problems(kit, definition).length ? [] : [{ id, team, definition, commit, createdAt }];
  });
}

/* Invariant: The same event again gives the same runs. */
export async function startFromPlugin(
  store: Db,
  context: With,
  workspaceId: string,
  use: string,
  event: Event,
): Promise<string[]> {
  const trigger = context.kit.triggers.get(use);
  if (!trigger) throw new Error(`No installed plugin has the trigger ${use}.`);
  const gives = checkedGives(trigger.gives, event.gives);
  const started: string[] = [];
  for (const { id, team, definition, commit } of await readyFiles(
    store,
    workspaceId,
    context.kit,
  )) {
    if (!definition.trigger.some((one) => one.use === use && fits(one.with, event))) continue;
    const at = { workspaceId, workflow: id, team, definition, commit };
    started.push(
      await store.transaction((q) => beginSteps(q, context, at, use, { key: event.key, gives })),
    );
  }
  if (started.length) emitJobReady(store);
  return started;
}

/* Invariant: One run for each day that a schedule names, also with several control planes and after a changed time. */
export async function startScheduled(
  store: Db,
  context: With,
  workspaceId: string,
): Promise<string[]> {
  const started: string[] = [];
  for (const file of await readyFiles(store, workspaceId, context.kit)) {
    const { id, team, definition, commit, createdAt } = file;
    for (const { use, with: settings } of definition.trigger) {
      if (use !== SCHEDULE) continue;
      try {
        const schedule = context.kit.triggers.get(use)!.settings!.parse(settings) as Schedule;
        const time = due(schedule, createdAt, context.now);
        if (!time) continue;
        const { from, to } = time;
        /* Why: Two workflows of one day are about two things, so what they start is two pieces of work. */
        const key = `${id}:${time.key}`;
        const subject = `paws:${key}`;
        const run = await store.transaction(function* (q) {
          if (yield* lockNewestWorkflowRunSteps(q, { workspaceId, workflow: id, subject }))
            return null;
          const at = { workspaceId, workflow: id, team, definition, commit };
          return yield* beginSteps(q, context, at, use, { key, gives: { from, to } });
        });
        if (run) started.push(run);
      } catch (error) {
        // Why: One schedule that breaks must not keep the others from starting.
        journalCaught(error, `workflows.schedule ${id}`, null);
      }
    }
  }
  if (started.length) emitJobReady(store);
  return started;
}

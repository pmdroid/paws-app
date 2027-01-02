import {
  emitJobReady,
  lockNewestWorkflowRunSteps,
  workflowFilesSteps,
  workflowTeamsSteps,
  type Db,
} from "../db";
import { pickProblemsSteps } from "../helper-models";
import { journalCaught } from "../journal";
import type { Event } from "../plugins";
import { problems, type Definition, type Kit } from "./definition";
import { foundFiles } from "./reading";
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
  return store.run(function* (q) {
    const rows = yield* workflowFilesSteps(q, workspaceId);
    const ready: Ready[] = [];
    for (const file of foundFiles(rows, yield* workflowTeamsSteps(q, workspaceId))) {
      const { row, found } = file;
      if (found.kind === "none") continue;
      const { id, team, value } = found.file;
      const definition = value as Definition;
      if (problems(kit, definition).length) continue;
      /* Invariant: An optional step with a model that is gone fails alone, and the run goes on without it. */
      const picks = yield* pickProblemsSteps(q, workspaceId, definition.steps);
      if (picks.some(({ optional }) => !optional)) continue;
      ready.push({ id, team, definition, commit: row.commit, createdAt: row.createdAt });
    }
    return ready;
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
    const schedules = definition.trigger.filter(({ use }) => use === SCHEDULE);
    for (const [place, { use, with: settings }] of schedules.entries()) {
      try {
        const schedule = context.kit.triggers.get(use)!.settings!.parse(settings) as Schedule;
        const time = due(schedule, createdAt, context.now);
        if (!time) continue;
        const { from, to } = time;
        /* Why: Two workflows of one day are about two things, so what they start is two pieces of work. */
        const key = [id, time.key, ...(place ? [place + 1] : [])].join(":");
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

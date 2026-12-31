import type { MainFolder } from "../closeout-spec";
import { findFile, takeFiles, type Read, type Taken } from "../configuration";
import { storable, storableJson } from "../core";
import {
  lockWorkflowSourceSteps,
  saveWorkflowFilesSteps,
  saveWorkflowReadSteps,
  workflowFilesSteps,
  workflowSourceSteps,
  type Db,
  type WorkflowFileRow,
  type WorkflowTeam,
} from "../db";
import type { Definition, Kit } from "./definition";
import { FOLDER, readDefinition } from "./files";

export const PLACE = `.paws/${FOLDER}`;

const takenOf = (rows: readonly WorkflowFileRow[]): Taken[] =>
  rows.map(({ workflow, team, definition, goodObject, problem }) => ({
    ...{ id: workflow, team, problem },
    good:
      goodObject === null || definition === null
        ? null
        : { value: definition as Definition, version: goodObject },
  }));

/* Invariant: What each file is worth now, together with the teams of the workspace. */
export function foundFiles(rows: readonly WorkflowFileRow[], teams: readonly WorkflowTeam[]) {
  const taken = takenOf(rows);
  const byName = Object.fromEntries(teams.map((team) => [team.name, team]));
  return rows.map((row) => ({ row, found: findFile(FOLDER, taken, byName, row.workflow) }));
}

export type FoundFile = ReturnType<typeof foundFiles>[number];

const rowsOf = (
  kit: Kit,
  before: readonly WorkflowFileRow[],
  files: readonly (Read & { commit: string })[],
) =>
  files.flatMap(({ commit, ...read }) => {
    /* Why: One text that the database can't keep would hold up every file of the workspace. */
    const file = storableJson(read);
    const [taken] = takeFiles(FOLDER, takenOf(before), [file], (text, id) =>
      readDefinition(kit, text, id),
    );
    if (!taken) return [];
    const { id, team, good, problem } = taken;
    const held = before.find((one) => one.workflow === id);
    return [
      {
        ...{ workflow: id, team, ...file, problem: problem && storable(problem) },
        definition: storableJson(good?.value ?? null),
        goodObject: good?.version ?? null,
        /* Why: A run names the commit of the version that it follows, which can be older than the newest one. */
        commit: good && good.version !== file.object ? (held?.commit ?? commit) : commit,
      },
    ];
  });

/* Invariant: Reads the default branch of the configuration repository. A wrong file keeps its last right version. */
export async function readWorkflowFiles(
  store: Db,
  workspaceId: string,
  kit: Kit,
  read: (repository: string) => Promise<MainFolder>,
  now: number,
): Promise<void> {
  const source = await store.run((q) => workflowSourceSteps(q, workspaceId));
  if (!source) return;
  const { repository } = source;
  const came = await read(repository);
  await store.transaction(function* (q) {
    const held = yield* lockWorkflowSourceSteps(q, workspaceId);
    /* Why: An admin may have picked another repository since. And a read that began later has the newer files. */
    if (held?.repository !== repository || (held.readAt ?? 0) > now) return;
    if (!came.ok) {
      const { commit } = held;
      return yield* saveWorkflowReadSteps(q, workspaceId, {
        ...{ commit, readAt: now, problem: came.message },
      });
    }
    const { commit } = came;
    const before = yield* workflowFilesSteps(q, workspaceId);
    const files = rowsOf(
      kit,
      before,
      came.files.map((file) => ({ ...file, commit })),
    );
    yield* saveWorkflowReadSteps(q, workspaceId, { commit, readAt: now, problem: null });
    yield* saveWorkflowFilesSteps(q, workspaceId, files, now);
  });
}

/* Why: A plugin that came, went or changed can make a file right or wrong without a new commit. */
export async function checkFilesAgain(
  store: Db,
  workspaceId: string,
  kit: Kit,
  now: number,
): Promise<void> {
  await store.transaction(function* (q) {
    const source = yield* lockWorkflowSourceSteps(q, workspaceId);
    if (!source?.commit) return;
    const { commit } = source;
    const before = yield* workflowFilesSteps(q, workspaceId);
    const files = rowsOf(
      kit,
      before,
      before.map(({ path, object, text }) => ({ path, object, text, commit })),
    );
    yield* saveWorkflowFilesSteps(q, workspaceId, files, now);
  });
}

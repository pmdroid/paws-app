import type { MainFolder } from "../closeout-spec";
import { takeFiles, type Read, type Taken } from "../configuration";
import {
  saveWorkflowReadSteps,
  workflowFilesSteps,
  workflowSourceSteps,
  type Db,
  type WorkflowFileRow,
} from "../db";
import type { Definition, Kit } from "./definition";
import { FOLDER, readDefinition } from "./files";

export const PLACE = `.paws/${FOLDER}`;

export const takenOf = (rows: readonly WorkflowFileRow[]): Taken[] =>
  rows.map(({ workflow, team, definition, goodObject, problem }) => ({
    ...{ id: workflow, team, problem },
    good:
      goodObject === null || definition === null
        ? null
        : { value: definition as Definition, version: goodObject },
  }));

const rowsOf = (
  kit: Kit,
  before: readonly WorkflowFileRow[],
  files: readonly (Read & { commit: string })[],
) =>
  files.flatMap(({ commit, ...file }) => {
    const [taken] = takeFiles(FOLDER, takenOf(before), [file], (text, id) =>
      readDefinition(kit, text, id),
    );
    if (!taken) return [];
    const { id, team, good, problem } = taken;
    const held = before.find((one) => one.workflow === id);
    return [
      {
        ...{ workflow: id, team, ...file, problem },
        definition: good?.value ?? null,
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
  const { source, before } = await store.run(function* (q) {
    const held = yield* workflowSourceSteps(q, workspaceId);
    return { source: held, before: yield* workflowFilesSteps(q, workspaceId) };
  });
  if (!source) return;
  const { repository } = source;
  const came = await read(repository);
  const files = came.ok
    ? rowsOf(
        kit,
        before,
        came.files.map((file) => ({ ...file, commit: came.commit })),
      )
    : null;
  await store.transaction((q) =>
    saveWorkflowReadSteps(
      q,
      {
        ...{ workspaceId, repository, files },
        commit: came.ok ? came.commit : null,
        problem: came.ok ? null : came.message,
      },
      now,
    ),
  );
}

/* Why: A plugin that came, went or changed can make a file right or wrong without a new commit. */
export async function checkFilesAgain(
  store: Db,
  workspaceId: string,
  kit: Kit,
  now: number,
): Promise<void> {
  await store.transaction(function* (q) {
    const source = yield* workflowSourceSteps(q, workspaceId);
    if (!source?.commit) return;
    const before = yield* workflowFilesSteps(q, workspaceId);
    const { repository, commit, problem } = source;
    const files = rowsOf(
      kit,
      before,
      before.map(({ path, object, text }) => ({ path, object, text, commit })),
    );
    yield* saveWorkflowReadSteps(q, { workspaceId, repository, commit, problem, files }, now);
  });
}

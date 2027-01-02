import type { GitReader, MainFolder } from "../closeout-spec";
import type { Clock } from "../core";
import {
  emitJobReady,
  readyWorkflowStepsSteps,
  wakeForSetupSteps,
  overlookedFlowsSteps,
  workflowRunSteps,
  workflowSourcesSteps,
  workspacesWithWorkflowsSteps,
  type Db,
  type Execution,
} from "../db";
import type { ExecutionKinds } from "../executions";
import type { OwnExtensions, StartWorkflows } from "../extensions";
import type { RepositorySource } from "../git";
import type { HelperHost } from "../helper-models";
import { journalCaught } from "../journal";
import { askKind, type HELPER_LIMITS, type HelperTools } from "./helper-step";
import { MERGED } from "./block";
import { missesPlugin } from "./definition";
import { offeredKit } from "./kit";
import { lookStepKind, type LookMachines } from "./look-step";
import { mergedKind, type ReadMerge } from "./merged-step";
import { checkFilesAgain, readWorkflowFiles } from "./reading";
import { stepKind } from "./run-step";
import { advanceSteps, ASK, LOOK, STEP, type StepInput, type With } from "./runner";
import { startFromPlugin, startScheduled } from "./starting";
import { workFor } from "./work";

const OVERLOOKED_MS = 60_000;

export type WorkflowOptions = Readonly<{
  store: Db;
  clock: Clock;
  own: Pick<OwnExtensions, "list" | "ready" | "stepHostOf">;
  /* Invariant: The folder with the workflows on the default branch of a repository. */
  readFolder(repository: string): Promise<MainFolder>;
  helper: Readonly<{
    host: HelperHost;
    tools: HelperTools;
    openReader(signal: AbortSignal): { reader: GitReader; pathOf(repository: string): string };
    limits?: Partial<typeof HELPER_LIMITS>;
  }>;
  /* Invariant: Null for a repository that this Paws doesn't know. */
  sourceOf(repository: string): RepositorySource | null;
  machines: LookMachines;
  readMerge: ReadMerge;
}>;

export function createWorkflows(options: WorkflowOptions) {
  const { store, clock, own, readFolder, helper, sourceOf, machines, readMerge } = options;
  const now = () => clock.now();
  const kitOf = (workspaceId: string) =>
    offeredKit(own, workspaceId, workFor(store, workspaceId, now));
  const contextOf = async (workspaceId: string): Promise<With> => ({
    kit: await kitOf(workspaceId),
    now: now(),
  });

  async function advance(workspaceId: string, run: string): Promise<void> {
    const context = await contextOf(workspaceId);
    await store.transaction((q) => advanceSteps(q, context, run));
    emitJobReady(store);
  }
  const ended = ({ workspaceId, input }: Execution) =>
    advance(workspaceId, (input as StepInput).run);

  /* Why: One workspace or repository that breaks must not hold up the others. */
  async function each(
    name: string,
    ids: readonly string[],
    work: (id: string) => Promise<unknown>,
  ) {
    for (const id of ids) {
      try {
        await work(id);
      } catch (error) {
        journalCaught(error, `workflows.${name} ${id}`, null);
      }
    }
  }
  /* Invariant: Every run with a step that can start now. Those that still miss their plugin stay as they are. */
  async function takeUp(name: string, workspaceId?: string): Promise<void> {
    const steps = await store.run((q) => readyWorkflowStepsSteps(q, workspaceId));
    await each(name, [...new Set(steps.map((one) => one.workspaceId))], async (id) => {
      const kit = await kitOf(id);
      const free = steps.filter(
        ({ workspaceId: of, held, use }) => of === id && !(held && missesPlugin(kit, use)),
      );
      await each(name, [...new Set(free.map(({ run }) => run))], (run) => advance(id, run));
    });
  }
  async function setupChanged(workspaceId?: string): Promise<void> {
    await each("setup", ["held"], () => store.run((q) => wakeForSetupSteps(q, workspaceId, now())));
    await each("setup", ["ready"], () => takeUp("setup", workspaceId));
    emitJobReady(store);
  }
  const sources = () => store.run(workflowSourcesSteps);

  const kinds: ExecutionKinds = {
    [STEP]: stepKind({
      ...{ store, own, kitOf, ended, host: helper.host, sourceOf, now },
      ...(helper.limits?.busyMs === undefined ? {} : { busyMs: helper.limits.busyMs }),
    }),
    [ASK]: askKind({ store, kitOf, ended, now, ...helper }),
    [LOOK]: lookStepKind({ store, kitOf, ended, machines, now }),
    [MERGED]: mergedKind({ store, readMerge, ended, now }),
  };
  const start: StartWorkflows = async ({ workspaceId, plugin }, trigger, event) =>
    startFromPlugin(
      store,
      await contextOf(workspaceId),
      workspaceId,
      `${plugin}/${trigger}`,
      event,
    );

  return {
    kinds,
    start,
    kitOf,
    contextOf,
    async read(): Promise<void> {
      const ids = (await sources()).map(({ workspaceId }) => workspaceId);
      await each("read", ids, async (id) =>
        readWorkflowFiles(store, id, await kitOf(id), readFolder, now()),
      );
    },
    async readsFrom(repository: string): Promise<boolean> {
      const wanted = repository.toLowerCase();
      return (await sources()).some((one) => one.repository.toLowerCase() === wanted);
    },
    async tick(): Promise<void> {
      const ids = await store.run(workspacesWithWorkflowsSteps);
      await each("schedule", ids, async (id) => startScheduled(store, await contextOf(id), id));
    },
    /* Invariant: Takes in what happened to the work of an issue. It can come twice. */
    async follow(runId: string): Promise<void> {
      const run = await store.run((q) => workflowRunSteps(q, runId));
      if (run && run.endedAt === null) await advance(run.workspaceId, run.id);
    },
    /* Invariant: An admin changed what the plugins of this workspace need, or the installed plugins. It never throws, and
     * a notice that got lost is made up for by `repair`. */
    setupChanged,
    async repair(): Promise<void> {
      const before = now() - OVERLOOKED_MS;
      const runs = await store.run((q) => overlookedFlowsSteps(q, before));
      const workspaces = new Map(runs.map(({ id, workspaceId }) => [id, workspaceId]));
      await each("repair", [...workspaces.keys()], (id) => advance(workspaces.get(id)!, id));
      await takeUp("repair");
    },
    /* Invariant: Runs stay as they are. A step of a plugin that is gone waits, and goes on once it is back. */
    async pluginsChanged(): Promise<void> {
      const ids = await store.run(workspacesWithWorkflowsSteps);
      await each("plugins", ids, async (id) => {
        const context = await contextOf(id);
        await checkFilesAgain(store, id, context.kit, context.now);
      });
      await setupChanged();
    },
  };
}

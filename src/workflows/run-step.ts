import {
  callExecutionSteps,
  executionsSteps,
  hasPlace,
  isOpenExecution,
  lockWorkflowRunSteps,
  sayWorkflowStepSteps,
  workflowRunSteps,
  whileJobSlotReleased,
  type Db,
  type Execution,
  type Q,
  type Steps,
  type WorkflowSaid,
} from "../db";
import { NoRoom, NotSetUp, Refused, type ExecutionKind, type HoldExecution } from "../executions";
import { bounded, type OwnExtensions } from "../extensions";
import type { RepositorySource } from "../git";
import type { HelperHost } from "../helper-models";
import { redactAgentText } from "../runner-protocol";
import { errorSummary } from "../core";
import type { LookAgain, Step } from "../plugins";
import { decidersOf, personRefusalSteps, repositoryRefusalSteps, runRefusalSteps } from "./access";
import { changePart, handedCommits } from "./change-part";
import { list, missesPlugin, type Definition } from "./definition";
import { helperPart } from "./helper-part";
import type { Offered } from "./kit";
import { settingsOf } from "./model-pick";
import { checkedResult, withoutSecrets } from "./results";
import { callOf, SIDE_BY_SIDE, type AnyCall, type Run, type StepInput } from "./runner";
import { createSpeaker } from "./step-says";

export type Doing = Readonly<{
  kit: Offered;
  run: Run;
  id: string;
  step: Step;
  call: AnyCall;
  hint?: string;
}>;

const NO_PLUGIN = "The plugin of this step isn't set up.";
const MINUTE = 60_000;
const MINUTES = 60;
const STOPPED_MS = 10_000;
const LOOK_MS = { least: 5_000, most: 60 * MINUTE };

type Came = Awaited<ReturnType<NonNullable<Step["run"]>>>;
type Gave = Exclude<Came, LookAgain>;
/* Security: A step that changes something outside never gets a second call, whatever its plugin gives back. */
function lookAfter({ outside }: Step, came: Came): number | null {
  if (typeof came !== "object" || came === null || !("lookAgainAfterMs" in came)) return null;
  if (outside) throw new Error("A step that changes something outside can't look again.");
  const { lookAgainAfterMs: ms } = came;
  if (!Number.isFinite(ms)) throw new Error("The step didn't say when to look again.");
  return Math.min(LOOK_MS.most, Math.max(LOOK_MS.least, Math.round(ms)));
}

/* Invariant: Right before a step's own work. One that gave its place back asks for a new one, under the lock of its run, so four
 * that wake together and one that starts count each other.
 */
export function* callStepSteps(
  q: Q,
  hold: HoldExecution,
  execution: Execution,
  lastsMs: number | null,
  now: number,
): Steps<number> {
  const again = !hasPlace(execution);
  const { run: id, step } = execution.input as StepInput;
  const run = again ? yield* lockWorkflowRunSteps<Definition>(q, id) : null;
  yield* hold(q);
  const others = Object.entries(run?.steps ?? {}).flatMap(([name, one]) =>
    name !== step && one.state === "running" && one.execution ? [one.execution] : [],
  );
  const working = (yield* executionsSteps(q, others)).filter(
    (one) => isOpenExecution(one.state) && hasPlace(one),
  );
  if (working.length >= SIDE_BY_SIDE) throw new NoRoom();
  return yield* callExecutionSteps(q, execution.id, lastsMs, now);
}

const approvedPorts = ({ definition }: Run, id: string, step: Step) =>
  Object.entries(step.takes)
    .filter(([, { contract }]) => contract.approves)
    .flatMap(([port]) => list(definition.steps[id]!.takes[port] ?? []));

/* Invariant: What this execution still has to do. A run that went on without it gives a refusal. */
export async function doingOf(
  store: Db,
  kitOf: (workspaceId: string) => Promise<Offered>,
  execution: Execution,
): Promise<Doing> {
  const { run: runId, step: id, hint } = execution.input as StepInput;
  const kit = await kitOf(execution.workspaceId);
  return store.run(function* (q) {
    const held = yield* workflowRunSteps<Definition>(q, runId);
    if (!held || held.endedAt !== null || held.steps[id]?.execution !== execution.id)
      throw new Refused("The run went on without this step.");
    const no = yield* runRefusalSteps(q, held);
    if (no) throw new Refused(no);
    const { use } = held.definition.steps[id]!;
    const step = kit.steps.get(use);
    if (missesPlugin(kit, use)) throw new NotSetUp(NO_PLUGIN);
    if (!step) throw new Refused(`No installed plugin has the step ${use}.`);
    /* Security: Whoever decided may have lost the access since. */
    const approvals = approvedPorts(held, id, step);
    if (step.outside && !approvals.length)
      throw new Refused("Nobody approved what this step takes.");
    for (const from of approvals) {
      const given = (held.steps[from]?.gives as { value?: unknown } | undefined)?.value;
      const elsewhere = yield* repositoryRefusalSteps(q, held, given);
      if (elsewhere) throw new Refused(elsewhere);
    }
    for (const by of decidersOf(held, approvals)) {
      const lost = by
        ? yield* personRefusalSteps(q, held, by)
        : "Nobody approved what this step takes.";
      if (lost) throw new Refused(lost);
    }
    return { kit, run: held, id, step, call: callOf(kit, held, id), ...(hint ? { hint } : {}) };
  });
}

export function stepKind(options: {
  store: Db;
  own: Pick<OwnExtensions, "ready" | "stepHostOf">;
  kitOf(workspaceId: string): Promise<Offered>;
  ended(execution: Execution): Promise<void>;
  host: HelperHost;
  sourceOf(repository: string): RepositorySource | null;
  busyMs?: number;
  now(): number;
}): ExecutionKind {
  const { store, own, kitOf, ended, host, sourceOf, busyMs, now } = options;
  return {
    ended,
    async run(execution, signal, _send, hold) {
      const { kit, run, id, step, call } = await doingOf(store, kitOf, execution);
      if (!step.run) throw new Refused("This step has nothing to run.");
      const { workspaceId } = run;
      const installed = kit.owners.get(run.definition.steps[id]!.use);
      const ready = installed && (await own.ready(workspaceId, installed));
      if (typeof ready === "string") throw new NotSetUp(NO_PLUGIN);
      /* Why: Nothing was called yet, so also a step that changes something outside can begin again after a restart. */
      if (signal.aborted)
        return { later: now() + STOPPED_MS, reason: "Paws was stopped meanwhile." };
      const lastsMs = (step.minutes ?? MINUTES) * MINUTE;
      const until = await store.transaction((q) =>
        callStepSteps(q, hold, execution, lastsMs, now()),
      );
      const end = AbortSignal.timeout(Math.max(0, until - now()));
      const limit = AbortSignal.any([signal, end]);
      const { repositories, steps } = run.definition;
      const file = steps[id]!;
      const secrets: string[] = [];
      const helper = helperPart(host, {
        ...{ workspaceId, pick: settingsOf(step, file.with).pick, signal: limit },
        ...(busyMs === undefined ? {} : { busyMs }),
      });
      const change = changePart(sourceOf, handedCommits(step, file, steps, call.takes), limit);
      const given = { change, helper: { ask: helper.ask } };
      const about = { workspaceId, signal: limit, repositories, needs: step.needs, given };
      const parts =
        installed && ready
          ? own.stepHostOf(installed, { ...about, values: ready.values }, secrets)
          : { signal: limit, now: Date.now, repositories };
      const at = { run: run.id, step: id, execution: execution.id };
      const speaker = createSpeaker({
        ...{ states: step.states, file, secrets, now },
        save: (said) =>
          store.transaction(function* (q) {
            yield* hold(q);
            yield* sayWorkflowStepSteps(q, at, said, now());
          }),
      });
      const words = (said: WorkflowSaid | null) => ({
        *also(q: Q, ending: number): Steps<void> {
          if (said) yield* sayWorkflowStepSteps(q, at, said, ending);
        },
      });
      const { say, problem } = speaker;
      const paws = Object.freeze({ ...parts, say, problem });
      let failure: string;
      try {
        const came = await whileJobSlotReleased(() =>
          bounded(limit, async () => step.run!(paws, call)),
        );
        const wait = lookAfter(step, came);
        if (wait === null) {
          const result = checkedResult(step, call.settings, withoutSecrets(came as Gave, secrets));
          return { result, ...words(await speaker.close()) };
        }
        if (helper.asked()) throw new Error("A step that asked the helper can't look again.");
        const said = await speaker.close();
        return { lookAt: now() + wait, ...words(said?.means === "result" ? null : said) };
      } catch (error) {
        if (error instanceof Refused) throw error;
        failure = end.aborted ? "It took too long." : redactAgentText(errorSummary(error), secrets);
        const thrown = speaker.thrown(error);
        if (thrown) return { problem: failure, ...words(thrown.said) };
      } finally {
        await speaker.close();
      }
      throw new Error(failure);
    },
  };
}

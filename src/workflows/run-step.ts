import { workflowRunSteps, whileJobSlotReleased, type Db, type Execution } from "../db";
import { Refused, type ExecutionKind } from "../executions";
import { bounded, type OwnExtensions } from "../extensions";
import { redactAgentText } from "../runner-protocol";
import { errorSummary } from "../core";
import type { Step } from "../plugins";
import { personRefusalSteps, runRefusalSteps } from "./access";
import { list, type Definition } from "./definition";
import type { Offered } from "./kit";
import { checkedResult, withoutSecrets } from "./results";
import { callOf, DECISION, type AnyCall, type Run, type StepInput } from "./runner";

export type Doing = Readonly<{
  kit: Offered;
  run: Run;
  id: string;
  step: Step;
  call: AnyCall;
  hint?: string;
}>;

/* Security: Only a decision that a person really made can approve something, whatever else gave a value in its form. */
function decidersOf({ definition, steps }: Run, id: string, step: Step): (string | null)[] {
  return Object.entries(step.takes)
    .filter(([, { contract }]) => contract.approves)
    .flatMap(([port]) => list(definition.steps[id]!.takes[port] ?? []))
    .map((from) => {
      const row = steps[from];
      const by = (row?.gives as { by?: unknown } | undefined)?.by;
      const real = definition.steps[from]?.use === DECISION && row?.state === "done";
      return real && row.by && row.by === by ? row.by : null;
    });
}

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
    if (!step) throw new Refused(`No installed plugin has the step ${use}.`);
    /* Security: Whoever decided may have lost the access since. */
    for (const by of decidersOf(held, id, step)) {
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
}): ExecutionKind {
  const { store, own, kitOf, ended } = options;
  return {
    ended,
    async run(execution, signal) {
      const { kit, run, id, step, call } = await doingOf(store, kitOf, execution);
      if (!step.run) throw new Refused("This step has nothing to run.");
      const { repositories } = run.definition;
      const secrets: string[] = [];
      const host = async () => {
        const { use } = run.definition.steps[id]!;
        const installed = kit.owners.get(use);
        if (!installed) return { signal, now: Date.now, repositories };
        const ready = await own.ready(run.workspaceId, installed);
        if (typeof ready === "string")
          throw new Refused(`The plugin of ${use} is off or misses its settings.`);
        const { workspaceId } = run;
        const given = {
          workspaceId,
          values: ready.values,
          signal,
          repositories,
          needs: step.needs,
        };
        return own.stepHostOf(installed, given, secrets);
      };
      const paws = await host();
      let failure: string;
      try {
        const came = await whileJobSlotReleased(() =>
          bounded(signal, async () => step.run!(paws, call)),
        );
        return { result: withoutSecrets(checkedResult(step, call.settings, came), secrets) };
      } catch (error) {
        if (error instanceof Refused) throw error;
        failure = redactAgentText(errorSummary(error), secrets);
      }
      throw new Error(failure);
    },
  };
}

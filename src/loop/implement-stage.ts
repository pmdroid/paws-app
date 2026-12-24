import {
  createPluginRegistry,
  implementStage,
  type ImplementTask,
  type ImplementerTurn,
} from "../plugins";
import { withStageContext } from "./stage-context";

const definition = createPluginRegistry([
  { definition: implementStage.definition, config: {} },
]).resolveInstalled("stage", "implement")!;

/* Invariant: One implementer turn. The loop reads the turn itself afterwards, so restarts, faults, questions and Closeout don't depend on the verdict, and a verdict that calls an unfinished turn finished is refused. */
export async function runImplementStage<T>(
  task: ImplementTask,
  host: { run(prompt: string): Promise<T>; ended(result: T): Promise<ImplementerTurn> },
  stage: Pick<typeof implementStage, "run"> = implementStage,
): Promise<T> {
  let turn: { result: T; ended: ImplementerTurn["ended"] } | undefined;
  let started = false;
  const verdict = await withStageContext<"readTask" | "runImplementer">(
    definition,
    /* Why: The turn stops on the run's own signal and still returns a result that the loop has to record. A signal here would discard it. */
    { signal: new AbortController().signal },
    {
      readTask: async () => structuredClone(task),
      async runImplementer(prompt) {
        if (started) throw new Error("The implement stage already ran its turn");
        started = true;
        const result = await host.run(prompt);
        const ended = await host.ended(result);
        turn = { result, ended: ended.ended };
        return ended;
      },
    },
    (context) => stage.run({}, context),
  );
  if (!turn) throw new Error("The implement stage returned without a turn");
  if ((verdict.kind === "pass") !== (turn.ended === "finished"))
    throw new Error(`The implement stage returned ${verdict.kind} for a turn that ${turn.ended}`);
  return turn.result;
}

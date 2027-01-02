import {
  writeVerdictReport,
  type CloseoutRunInput,
  type CloseoutVerdict,
  type GateResult,
  type RulecheckEvaluation,
} from "../closeout";
import { rulecheckRunner } from "../closeout-spec";
import { checksStage, createPluginRegistry, type CheckResults } from "../plugins";
import { readRulecheckResult } from "./incomplete-report";
import { withStageContext } from "./stage-context";

type ChecksHost = {
  decide: boolean;
  remote: boolean;
  reportDir: string;
  rulecheckMode?: RulecheckEvaluation["mode"];
  /* Security: Says whether the saved report is from this work's own run on this base. Another run's findings must not decide it. */
  ownReport(report: string): boolean;
  savedReport(head: string): Promise<string | undefined>;
  runRulecheck(): Promise<string | undefined>;
  evaluate(input: CloseoutRunInput, recorded: boolean): Promise<CloseoutVerdict>;
};

const definition = createPluginRegistry([
  { definition: checksStage.definition, config: {} },
]).resolveInstalled("stage", "checks")!;

// Invariant: A failed review or missing preview must never turn into a command finding.
function observation(verdict: CloseoutVerdict, base: string, head: string): CheckResults {
  const result = verdict.result;
  const decision = result?.decision;
  const bypassed = new Set(result?.bypasses?.flatMap((entry) => entry.checkIds));
  return {
    base: decision?.base ?? base,
    head: decision?.head ?? head,
    ...(!decision && verdict.decision !== "accepted" ? { blocked: verdict.summary } : {}),
    items: (decision?.items ?? [])
      .filter(
        (entry) =>
          ["setup", "command", "rulecheck", "rule"].includes(entry.kind) && !bypassed.has(entry.id),
      )
      .map(({ id, kind, state, message }) => ({ id, kind, state, message })),
  };
}

export async function runChecksStage(
  request: CloseoutRunInput,
  host: ChecksHost,
): Promise<CloseoutVerdict> {
  const { baseSha: base, headSha: head } = request;
  let verdict: CloseoutVerdict | undefined;
  const evaluate = async (recorded: boolean, rulecheck?: RulecheckEvaluation) => {
    verdict = await host.evaluate(rulecheck ? { ...request, rulecheck } : request, recorded);
    return observation(verdict, base, head);
  };
  const mode = host.rulecheckMode;
  const read = (report: string) =>
    host.ownReport(report) ? readRulecheckResult(report) : undefined;
  const stage = await withStageContext<"readCheckResults" | "runChecks">(
    definition,
    /* Why: Closeout stops its own work when the operation is aborted and still returns a verdict to record. A signal here would discard that verdict. */
    { signal: new AbortController().signal },
    {
      async readCheckResults() {
        if (!host.decide) return;
        const report = host.remote ? await host.savedReport(head) : undefined;
        if (host.remote && !report) return;
        if (!mode) return evaluate(true);
        const recorded = report && read(report);
        if (recorded) return evaluate(true, { ...recorded, mode });
        return;
      },
      async runChecks() {
        if (!mode) return evaluate(false);
        const reason = await host.runRulecheck();
        if (reason) {
          const summary = `Rulecheck: Not evaluated (${reason}).`;
          const result: GateResult = {
            outcome: "blocked",
            taskId: request.taskId,
            base,
            head,
            summary,
            error: summary,
            fixAttempts: 0,
            evaluations: 0,
            exitCode: null,
            decision: null,
          };
          result.reportPath = await writeVerdictReport(host.reportDir, result);
          verdict = { decision: "blocked", exhausted: false, summary, result };
          return observation(verdict, base, head);
        }
        const latest = await host.savedReport(head);
        const check = latest ? read(latest) : undefined;
        return evaluate(false, {
          ...(check ??
            rulecheckRunner.unjudged(
              "The runner sent no Rulecheck result for this work. Update the runner to the Paws release and retry Closeout.",
              null,
              "",
            )),
          mode,
        });
      },
    },
    (context) => checksStage.run({ base, head }, context),
  );
  if (!verdict) throw new Error("Checks stage returned without a Closeout result");
  if (stage.kind !== "pass" && verdict.decision === "accepted")
    throw new Error("Checks stage disagreed with an accepted Closeout result");
  return verdict;
}

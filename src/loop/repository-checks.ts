import { createHash } from "node:crypto";
import { DEFAULT_RUN_TIMEOUT_MS } from "../acp";
import { writeSessionCloseout } from "../closeout";
import {
  pullRequestDraftKey,
  rulecheckPasses,
  type CloseoutRoute,
  type PullRequestDraft,
} from "../closeout-spec";
import { CloseoutWaiting, recoveryBudgetIn, RunnerCapacityWait } from "../core";
import { dropWorkResultsSteps, emitJobReady, type TestNeed } from "../db";
import type { RunnerAsk } from "../executions";
import { journalCaught } from "../journal";
import { incrementCounter } from "../metrics";
import type { RunnerCommand } from "../runner-protocol";
import { askRunner, commandCheckout, type AskOptions, type CheckedCommit } from "./check-commands";
import type { CiSince } from "./ci-checks";
import {
  incompleteReport,
  listsNoChecks,
  readRulecheckResult,
  withRulecheck,
} from "./incomplete-report";

type ChecksCommand = Extract<RunnerCommand, { type: "checks" }>;
type RulecheckResult = NonNullable<ReturnType<typeof readRulecheckResult>>;

const checkOf = (itemId: string) => `closeout:${itemId}`;

/* Invariant: The checks that the repository names run in one command on a machine with room for them. Returns why there
 * is no result, or nothing when the report is saved.
 */
export async function runRepositoryChecks(
  options: AskOptions & {
    signal?: AbortSignal;
    report(body: string): void;
    need(skipped: readonly string[]): Promise<TestNeed | null>;
    toolchain(): Promise<Pick<ChecksCommand, "runtimes" | "languages">>;
    sessionPath: string;
    journal?: (line: string) => void;
  },
  commit: CheckedCommit & { key: string },
  input: {
    /* Invariant: Which of the checks this command is for, when Closeout asks more than once at a commit. */
    part: string;
    probeJobId?: number;
    fromCi: readonly string[];
    carried: readonly string[];
    since?: CiSince;
    rulesFirst: boolean;
    rulecheckScheduled: boolean;
    rulecheckMode: "shadow" | "enforce";
    rulecheck?: RulecheckResult;
    testRetries?: ChecksCommand["testRetries"];
    route?: CloseoutRoute;
    draft?: PullRequestDraft;
    checkoutExclusions: readonly string[];
  },
): Promise<string | undefined> {
  const { itemId, base, head } = commit;
  const { since, route, draft } = input;
  const short = head.slice(0, 7);
  const digest = (...parts: unknown[]) =>
    createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
  const drawn = pullRequestDraftKey(draft);
  const binding = digest(base, head, route, drawn, input.rulecheckMode, input.probeJobId);
  const ask = () =>
    askRunner(options, commit, {
      check: checkOf(itemId),
      binding,
      position: digest(input.part, input.rulesFirst),
      limitMs: DEFAULT_RUN_TIMEOUT_MS,
      async input(before) {
        // Why: CI can finish while the command runs, so the first ask says what the runner leaves out.
        if (before) return before;
        options.report(`Running the Closeout checks for ${commit.key} on its runner at ${short}.`);
        return {
          room: { need: await options.need([...input.fromCi, ...input.carried]) },
          command: {
            type: "checks",
            ...(input.rulesFirst ? { closeoutRulesFirst: true as const } : {}),
            rulecheckMode: input.rulecheckMode,
            ...(await options.toolchain()),
            ...(input.testRetries?.length ? { testRetries: input.testRetries } : {}),
            ...(input.fromCi.length ? { fromCi: [...input.fromCi] } : {}),
            ...(input.carried.length ? { carried: [...input.carried] } : {}),
            ...(since
              ? {
                  closeoutFocus: {
                    ...{ scope: "failed", head: since.head, policyDigest: since.policyDigest },
                    ...{ passed: [], since: [...since.ids] },
                  },
                }
              : {}),
            ...(route ? { closeoutRoute: route } : {}),
            ...(draft ? { pullRequestDraft: { title: draft.title, body: draft.body } } : {}),
            repository: {
              baseSha: head,
              ...commandCheckout(input.checkoutExclusions),
              ...(base === head ? {} : { mainSha: base }),
            },
          },
        } satisfies RunnerAsk;
      },
    });
  let reason: string;
  try {
    let answer = await ask();
    const left = [...input.fromCi, ...input.carried];
    if ("ask" in answer && leftOut(answer.ask).some((id) => !left.includes(id))) {
      await dropRepositoryChecks(options, itemId, "A check has no result from CI any more.");
      answer = await ask();
    }
    if ("failed" in answer) reason = answer.failed.reason ?? "the runner gave no answer";
    else {
      const { result } = answer;
      const skipped = leftOut(answer.ask);
      const report =
        result.closeoutReport && input.rulecheck
          ? withRulecheck(result.closeoutReport, input.rulecheck)
          : result.closeoutReport;
      const rulecheck = report ? readRulecheckResult(report) : undefined;
      const stopped =
        (rulecheck !== undefined && !rulecheckPasses(rulecheck, input.rulecheckMode)) ||
        (input.rulesFirst && brokenRuleOf(report) !== undefined);
      if (result.candidateSha && result.candidateSha !== head)
        reason = "the checks run changed the commit";
      else if (result.cancelled) reason = "the run was cancelled";
      else if (result.stopReason !== "end_turn" || result.errorMessage)
        reason = result.errorMessage ?? `the run stopped (${result.stopReason})`;
      else if (!report) reason = "the runner returned no Closeout report";
      else if (input.rulecheckScheduled && !rulecheck)
        reason = "the runner returned no valid Rulecheck result";
      else {
        const incomplete = stopped ? undefined : incompleteReport(report, skipped);
        if (!incomplete)
          writeSessionCloseout(options.sessionPath, head, report, drawn, {
            ...{ itemId, attemptId: `${result.executionId}`, base },
          });
        else if (head === base && listsNoChecks(report))
          writeSessionCloseout(options.sessionPath, head, report);
        if (!incomplete || (head === base && listsNoChecks(report))) return;
        reason = incomplete;
      }
    }
  } catch (error) {
    if (error instanceof CloseoutWaiting) throw error;
    await options.assertCurrent();
    if (options.signal?.aborted || error instanceof RunnerCapacityWait || recoveryBudgetIn(error))
      throw error;
    journalCaught(error, "repository-checks.run", itemId, undefined, options.journal);
    reason = error instanceof Error ? error.message : String(error);
  }
  incrementCounter("closeout.checks_without_results", {});
  return reason;
}

function leftOut({ command }: RunnerAsk): string[] {
  const { fromCi = [], carried = [] } = command as ChecksCommand;
  return [...fromCi, ...carried];
}

/* Invariant: After a verdict nothing reads these answers again, so a person's retry runs the checks once more. */
export async function dropRepositoryChecks(
  { store, now }: Pick<AskOptions, "store" | "now">,
  itemId: string,
  reason: string,
): Promise<void> {
  await store.transaction((q) =>
    dropWorkResultsSteps(q, itemId, `${checkOf(itemId)}:`, reason, now()),
  );
  emitJobReady(store);
}

export function brokenRuleOf(report: string | undefined): string | undefined {
  try {
    const parsed = JSON.parse(report ?? "null") as {
      pending?: unknown;
      blocked?: unknown;
      rules?: { id?: unknown; result?: { exitCode?: unknown; timedOut?: unknown } }[];
    } | null;
    if (!Array.isArray(parsed?.pending) || parsed.pending.length > 0) return undefined;
    if (typeof parsed.blocked !== "string" || !Array.isArray(parsed.rules)) return undefined;
    const broken = parsed.rules.find(
      (rule) =>
        typeof rule.id === "string" &&
        typeof rule.result?.exitCode === "number" &&
        rule.result.exitCode !== 0 &&
        rule.result.timedOut !== true,
    );
    return typeof broken?.id === "string" ? broken.id : undefined;
  } catch (caughtError) {
    journalCaught(caughtError, "orchestrator.brokenRuleOf.parse", null);
    return undefined;
  }
}

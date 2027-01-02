import {
  emitJobReady,
  getWorkItemSteps,
  saveCheckpointSteps,
  saveCloseoutBypassChecksSteps,
  saveCloseoutRecoverySteps,
  savePolicyBlockSteps,
  type CloseoutRecovery,
  type Db,
  type PolicyBlock,
} from "../db";
import type { RuleApproval } from "../closeout";
import type { BypassRequest, CloseoutCheckCode, CloseoutItemState } from "../core";
import { shortCommit } from "../questions";
import { askSteps } from "./operations";
import {
  githubUnreachable,
  NO_SESSION_MODEL,
  PREPARATION_FAILED,
  RESTART_IMPLEMENTATION,
  RETRY_CLOSEOUT,
  RETRY_REVIEW,
  recoveryQuestion,
  rewrittenOptions,
} from "./closeout-recovery";
import { askWithLinkSteps, linkAskAvailable } from "./link-ask";
import type { MainPolicyError } from "./policy-outage";

const RETRIES_BY_ITSELF =
  "Paws retries by itself once main's policy loads. You don't need to reply.";

function retryCloseoutOffered(
  help: CloseoutHelp,
  input: { reason?: string; checks?: readonly CloseoutHelpCheck[] },
): boolean {
  if (input.reason === "budget_spent" || input.reason === "rule_approval") return false;
  if (help.head === "" || help.summary.startsWith(PREPARATION_FAILED)) return false;
  if (help.summary.startsWith(NO_SESSION_MODEL)) return false;
  return !(input.checks ?? []).some(
    (check) =>
      (check.kind === "evidence" && check.state !== "passed") ||
      ((check.state === "failed" || check.state === "exhausted") &&
        check.kind !== "setup" &&
        (check.kind === "review" || (check.code !== "timed_out" && check.code !== "not_started"))),
  );
}

export type CloseoutHelp = Omit<CloseoutRecovery, "questionId" | "answer" | "answeredBy">;

export type CloseoutHelpCheck = {
  id: string;
  kind: string;
  state: CloseoutItemState;
  attempt?: number;
  message: string;
  code?: CloseoutCheckCode;
};

export async function askCloseoutHelp(
  store: Db,
  sessionId: string,
  help: CloseoutHelp,
  input: {
    now: number;
    error?: string;
    reason?: string;
    version?: number;
    publicUrl?: string | null;
    unfinished?: string;
    checks?: readonly CloseoutHelpCheck[];
    requested?: BypassRequest;
    rules?: readonly RuleApproval[];
    policyBlock?: { repository: string; unreadable: MainPolicyError; cause?: PolicyBlock["cause"] };
  },
): Promise<void> {
  const rules = input.rules ?? [];
  const linked = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, help.itemId);
    if (!item || item.state === "cancelled") return false;
    const review = input.reason === "reviewer_fault";
    const retry = !review && !input.unfinished && retryCloseoutOffered(help, input);
    const block = retry ? input.policyBlock : undefined;
    const unjudged = input.checks?.some(
      (check) => check.kind === "rulecheck" && check.state === "missing",
    );
    const unfinished = input.unfinished
      ? `The required check ${help.failedChecks[0]} is still unfinished on ${shortCommit(help.head)} after two agent turns.\n\n${input.unfinished}`
      : undefined;
    const body = recoveryQuestion(help, unfinished ?? input.error);
    const retryNote = `Choose ${RETRY_CLOSEOUT}, or reply retry, to run Closeout again on this head without the agent.`;
    const fresh = help.summary.startsWith(NO_SESSION_MODEL);
    const rewritten = rewrittenOptions(help.summary);
    const freshNote = `Choose ${RESTART_IMPLEMENTATION}, or reply with guidance, to start a fresh implementation turn.`;
    const link =
      linkAskAvailable(input.publicUrl) &&
      help.failedChecks.length > 0 &&
      help.head !== "" &&
      !help.summary.startsWith(PREPARATION_FAILED);
    const question = link
      ? (yield* askWithLinkSteps(q, {
          item,
          runId: item.currentRunId,
          kind: rules.length > 0 ? "rule" : "bypass",
          head: help.head,
          failedChecks: help.failedChecks,
          detail: unfinished
            ? `${unfinished}\n\nApprove a bypass for this commit with a reason, send the agent guidance, or stop.`
            : rules.length > 0
              ? ruleDetail(rules)
              : bypassDetail(help, input.error, input.requested),
          publicUrl: input.publicUrl ?? null,
          now: input.now,
          ...(input.version !== undefined ? { version: input.version } : {}),
        })).question
      : (yield* askSteps(
          q,
          {
            itemId: item.id,
            runId: item.currentRunId,
            sessionId,
            ...(input.version !== undefined ? { version: input.version } : {}),
          },
          "closeout-help",
          review
            ? help.summary
            : retry
              ? [body, retryNote, ...(block ? [RETRIES_BY_ITSELF] : [])].join("\n\n")
              : fresh
                ? [body, freshNote].join("\n\n")
                : body,
          {
            now: input.now,
            reason: unfinished ? "blocked_check" : (input.reason ?? "closeout_help"),
            ...(review
              ? { options: [RETRY_REVIEW, "Stop"] }
              : rewritten
                ? { options: rewritten }
                : retry
                  ? {
                      options:
                        unjudged || githubUnreachable(help, input.error)
                          ? [RETRY_CLOSEOUT, "Stop"]
                          : [RETRY_CLOSEOUT],
                    }
                  : fresh
                    ? { options: [RESTART_IMPLEMENTATION] }
                    : unfinished
                      ? { options: ["Stop"] }
                      : {}),
          },
        )).question;
    yield* saveCloseoutRecoverySteps(q, { ...help, questionId: question.id });
    if (block && question.kind === "closeout-help")
      yield* savePolicyBlockSteps(q, {
        questionId: question.id,
        itemId: item.id,
        repository: block.repository,
        cause: block.cause ?? "policy_unreadable",
        error: block.unreadable.message,
        policyPath: block.unreadable.path,
        main: block.unreadable.main,
        changedBy: block.unreadable.commit,
        createdAt: input.now,
      });
    if (question.kind === "link")
      yield* saveCloseoutBypassChecksSteps(
        q,
        question.id,
        help.failedChecks.map(
          (id) =>
            ruleCheck(rules.find((rule) => rule.id === id)) ??
            input.checks?.find((check) => check.id === id) ?? {
              id,
              kind: "",
              state: "failed",
              message: "",
            },
        ),
      );
    yield* saveCheckpointSteps(q, item.id, {
      phase: "awaiting_input",
      baseSha: help.base,
      wipCommit: help.head,
    });
    return link;
  });
  if (linked) emitJobReady(store);
}

function bypassDetail(
  help: CloseoutHelp,
  error: string | undefined,
  requested: BypassRequest | undefined,
): string {
  const count = help.failedChecks.length;
  if (requested)
    return [
      `The agent asks to bypass ${help.failedChecks.join(", ")} on ${shortCommit(help.head)}: ${requested.reason}`,
      "Bypass a failed check for this commit with a reason, send the agent guidance, or stop.",
    ].join("\n\n");
  return [
    ...(error ? [error] : []),
    `Closeout stopped on ${shortCommit(help.head)}: ${count === 1 ? "1 check" : `${count} checks`} failed (${help.failedChecks.join(", ")}).`,
    "Bypass a failed check for this commit with a reason, send the agent guidance, or stop.",
  ].join(" ");
}

function ruleCheck(rule: RuleApproval | undefined): CloseoutHelpCheck | undefined {
  return rule === undefined
    ? undefined
    : {
        id: rule.id,
        kind: "rule",
        state: "failed",
        ...(rule.attempt === undefined ? {} : { attempt: rule.attempt }),
        message: rule.feedback,
      };
}

function ruleDetail(rules: readonly RuleApproval[]): string {
  return [
    ...rules.map((rule) => `Rule ${rule.id} broke: ${rule.summary} Finding: ${rule.message}.`),
    "Approve the break for this commit with a reason, or send the finding back to the agent.",
  ].join("\n");
}

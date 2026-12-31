import { createHash } from "node:crypto";
import { DEFAULT_RUN_TIMEOUT_MS } from "../acp";
import type { ReviewRequest } from "../closeout";
import type { AgentProfile } from "../config";
import {
  agentFacts,
  commandAccountSteps,
  dropWorkResultsSteps,
  emitJobReady,
  executionRunnerWorkSteps,
  failWorkResultsSteps,
  isWorkspaceKeySteps,
  runnerExecutionReceiptSteps,
  type Execution,
} from "../db";
import type { RunnerAsk } from "../executions";
import {
  REVIEW_BRIEF_LIMIT,
  REVIEW_EXPLANATION_LIMIT,
  REVIEW_LOCATION_LIMIT,
  type RunnerCommand,
} from "../runner-protocol";
import { refusedToolError, type ReviewQuestion, type ReviewTurn, type ReviewTurns } from "./agents";
import { askRunner, commandCheckout, type AskOptions, type CheckedCommit } from "./check-commands";

type ReviewCommand = Extract<RunnerCommand, { type: "review" }>;

const NOT_FINISHED = "The review did not finish.";
const TRIES = 3;
const RETRY_MS = [10_000, 40_000];
/* Why: A limit is no error of the review, but an account that always says so would never end it. */
const MOST_NUMBERS = 10;

/* Invariant: Each turn of a reviewer is an execution of its own, named by the commit and the policy, the review and its
 * round. Closeout can stop and start over between any two of them.
 */
export function reviewTurns(
  options: AskOptions & {
    /* Why: What the repository and its plugins give a reviewer. */
    equipment(): Promise<Pick<ReviewCommand, "runtimes" | "languages" | "tools">>;
    refusedTool?(execution: Execution): Promise<{ tool: string; reason: string } | null>;
    limitMs?: number;
  },
  commit: Omit<CheckedCommit, "policyDigest"> & { checkoutExclusions: readonly string[] },
): ReviewTurns & {
  /* Invariant: Called when Closeout has said that a review failed. Its next look asks for a new one then. */
  dropFailed(reason: string): Promise<void>;
} {
  const { store, now } = options;
  const { itemId, base, head, checkoutExclusions } = commit;
  const check = `review:${itemId}`;
  const failed = new Set<string>();
  const place = (request: ReviewRequest) => {
    const { policyDigest } = request;
    const parts = JSON.stringify([base, head, policyDigest]);
    const binding = createHash("sha256").update(parts).digest("hex").slice(0, 24);
    return { policyDigest, binding, position: `${request.itemId}:${request.round}:` };
  };

  async function unusable(request: ReviewRequest, reason: string) {
    const { binding, position } = place(request);
    const prefix = `${check}:${binding}:${position}`;
    failed.add(prefix);
    await store.transaction((q) => failWorkResultsSteps(q, itemId, prefix, reason));
  }

  async function again(last: Execution, ask: RunnerAsk): Promise<RunnerAsk | null> {
    // Why: The errors before a runner had the command are counted by the execution itself.
    // Why: An answer that nobody could read is the last one, so that a person hears of it.
    if (last.state === "done") return null;
    if (last.dispatchId === null || last.number >= MOST_NUMBERS) return null;
    const receipt = await store.run(function* (q) {
      const at = yield* executionRunnerWorkSteps(q, last.id);
      if (!at) return null;
      const account = yield* commandAccountSteps(q, at.commandId);
      return {
        outcome: (yield* runnerExecutionReceiptSteps(q, at.commandId, at.runnerId))?.outcome,
        place: account?.named ? account.bindingId : at.runnerId,
        workspacePays: yield* isWorkspaceKeySteps(q, account?.accountId),
      };
    });
    const signedOut = receipt?.outcome === "auth_required";
    // Why: The next number waits for an account's limit, or for an admin to renew the workspace's key.
    const waits = receipt?.outcome === "quota_exhausted" || (signedOut && receipt.workspacePays);
    const { exclude = [], after, ...turn } = ask.turn ?? {};
    const tries = (after?.tries ?? 0) + (waits ? 0 : 1);
    if (tries >= TRIES) return null;
    return {
      ...ask,
      turn: {
        ...turn,
        exclude: [...exclude, ...(signedOut && !waits ? [receipt.place] : [])],
        after: {
          execution: last.id,
          reason: last.reason ?? NOT_FINISHED,
          tries,
          startAt: last.endedAt! + (waits ? 0 : RETRY_MS[tries - 1]!),
        },
      },
    };
  }

  return {
    async take(request, turn, question, named): Promise<ReviewTurn> {
      const { policyDigest, binding, position } = place(request);
      const answer = await askRunner(
        options,
        { ...commit, policyDigest },
        {
          ...{ purpose: "review", check, binding, position: `${position}${turn}` },
          limitMs: options.limitMs ?? DEFAULT_RUN_TIMEOUT_MS,
          input: async (before) => before ?? askOf(await question(), await options.equipment()),
          ...(named ? { outdated: async (before) => !asksOf(before, await named()) } : {}),
          again,
        },
      );
      if ("failed" in answer) {
        failed.add(`${check}:${binding}:${position}`);
        const refused = await options.refusedTool?.(answer.failed);
        throw refused
          ? refusedToolError(refused.tool, refused.reason)
          : new Error(answer.failed.reason ?? NOT_FINISHED);
      }
      const { result, execution } = answer;
      const { identity, reviewText = "", tokens } = result;
      if (!identity) {
        const reason = "Reviewer did not report a concrete session model";
        await unusable(request, reason);
        throw new Error(reason);
      }
      return {
        ...{ identity, text: reviewText, question: questionOf(answer.ask) },
        sessionId: result.sessionId ?? identity.session,
        durationMs: execution.endedAt! - execution.createdAt,
        ...(tokens === undefined ? {} : { tokens }),
      };
    },
    unusable,
    async dropFailed(reason) {
      if (failed.size === 0) return;
      await store.transaction(function* (q) {
        for (const prefix of failed) yield* dropWorkResultsSteps(q, itemId, prefix, reason, now());
      });
      failed.clear();
      emitJobReady(store);
    },
  };

  function askOf(
    { prompt, resume, profile, reviewCommand, kept }: ReviewQuestion,
    equipment: Awaited<ReturnType<typeof options.equipment>>,
  ): RunnerAsk {
    if (!profile) throw new Error("Remote agent profile is required");
    if (reviewCommand && (!profile.model || agentFacts(store, profile.agent)?.review !== "command"))
      throw new Error(
        "A review command needs a reviewer with a model and a review command of its own",
      );
    const { provider } = profile;
    const command: RunnerAsk["command"] = {
      type: "review",
      profile: sentProfile(profile),
      prompt: resume?.replayPrompt ?? prompt,
      ...equipment,
      ...(reviewCommand ? { reviewCommand: contextOf(reviewCommand) } : {}),
      repository: {
        baseSha: head,
        ...commandCheckout(checkoutExclusions),
        ...(base === head ? {} : { mainSha: base }),
      },
    };
    return { command, ...(provider ? { turn: { provider } } : {}), kept };
  }
}

const sentProfile = ({ agent, model, effort }: AgentProfile): ReviewCommand["profile"] => ({
  ...{ agent, model: model ?? null },
  ...(effort ? { effort } : {}),
});

const asksOf = ({ command, turn }: RunnerAsk, named: AgentProfile | undefined) =>
  named === undefined ||
  (turn?.provider === named.provider &&
    Bun.deepEquals((command as ReviewCommand).profile, sentProfile(named)));

function contextOf(
  review: NonNullable<ReviewQuestion["reviewCommand"]>,
): NonNullable<ReviewCommand["reviewCommand"]> {
  const { base, acceptance } = review;
  const brief = review.brief?.trim().slice(0, REVIEW_BRIEF_LIMIT);
  const earlier = (review.earlier ?? [])
    .filter((entry) => /^[a-f0-9]{7,64}$/.test(entry.head) && entry.location.trim())
    .slice(0, 50)
    .map((entry) => ({
      ...entry,
      location: entry.location.slice(0, REVIEW_LOCATION_LIMIT),
      explanation: entry.explanation.slice(0, REVIEW_EXPLANATION_LIMIT),
    }));
  return {
    base,
    ...(acceptance
      ? { acceptance: { hash: acceptance.hash, scenarios: [...acceptance.scenarios] } }
      : {}),
    ...(brief ? { brief } : {}),
    ...(earlier.length ? { earlier } : {}),
  };
}

function questionOf({ command, turn, kept }: RunnerAsk): ReviewQuestion {
  const provider = turn?.provider;
  const { prompt, profile, reviewCommand } = command as ReviewCommand;
  return {
    prompt,
    profile: { ...profile, ...(provider ? { provider } : {}) },
    ...(reviewCommand ? { reviewCommand } : {}),
    kept: kept as ReviewQuestion["kept"],
  };
}

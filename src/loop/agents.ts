import { journalCaught } from "../journal";
import type {
  AcpEvent,
  AgentRole,
  AgentIdentity,
  PublishArtifactHook,
  RunAgentOptions,
  RunAgentResult,
  PostUpdateHook,
  PullRequestHook,
  UpdatePlanHook,
} from "../acp";
import type { AcceptanceSnapshot } from "../core";
import type { AgentProfile, AgentProfiles } from "../config";
import { runAgent } from "../acp";
import type { Reviewer, ReviewRequest, ReviewResult } from "../closeout";
import {
  FINDING_FORMAT,
  parseFindings as parseReviewFindings,
  reviewAcceptance,
  reaskPrompt,
  uncheckedMatch,
  reviewBriefWithDecisions,
  reviewInstructions,
  type Finding,
} from "../closeout-spec";

export type AgentPurpose =
  | "implement"
  | "fix"
  | "review"
  | "prepare"
  | "classify"
  | "select_repository";

export type AgentLaunch = (input: {
  role: AgentRole;
  profile?: AgentProfile;
  purpose: AgentPurpose;
  itemId: string;
  worktree: string;
  prompt: string;
}) => {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cancelGraceMs?: number;
};

export type AcpAgentDeps = {
  repository?: string;
  pawsRoot: string;
  publishArtifact?: PublishArtifactHook;
  prepareInputFiles?: RunAgentOptions["prepareInputFiles"];
  onEvent?: RunAgentOptions["onEvent"];
  updatePlan?: UpdatePlanHook;
  pullRequest?: PullRequestHook;
  postUpdate?: PostUpdateHook;
  profiles?: () => Promise<AgentProfiles>;
  checkReviewer?: () => Promise<void>;
  requestedThrough?: (profile: AgentProfile | undefined) => string | undefined;
  onCandidate?: (identity: AgentIdentity) => void | Promise<void>;
  home?: string;
  launch: AgentLaunch;
  reviewCommand?: string;
  brief?: string;
  decisions?: readonly string[];
  acceptance?: AcceptanceSnapshot;
  signal?: AbortSignal;
  onCleanupFailure?: () => void | Promise<void>;
  agentRunner?: (options: RunAgentOptions) => Promise<RunAgentResult>;
  /* Why: Runners work through executions. Without this the reviewer's turns run in this process. */
  reviewTurns?: ReviewTurns;
  timeoutMs?: number;
};

export { GITHUB_READ_PROMPT } from "../acp";
export { closeoutFocusPrompt, closeoutPrompt, implementPrompt } from "../plugins";

export type ReviewQuestion = {
  prompt: string;
  profile?: AgentProfile;
  resume?: RunAgentOptions["resume"];
  reviewCommand?: RunAgentOptions["reviewCommand"];
  /* Invariant: The answer is read with what the question was built from, also when the issue changed meanwhile. */
  kept: {
    acceptance?: AcceptanceSnapshot;
    decisions?: readonly string[];
    requestedThrough?: string;
  };
};

export type ReviewTurn = {
  identity: AgentIdentity;
  sessionId: string;
  text: string;
  tokens?: number;
  durationMs?: number;
  /* Invariant: What was really asked. Only the first look at a turn builds the question. */
  question: ReviewQuestion;
};

export type ReviewTurns = {
  take(
    request: ReviewRequest,
    turn: "first" | "again",
    question: () => Promise<ReviewQuestion>,
    /* Why: While the question waits for a runner, the workspace can name another reviewer for it. */
    named?: () => Promise<AgentProfile | undefined>,
  ): Promise<ReviewTurn>;
  /* Why: The turns ended well, but nobody can read what the reviewer said. */
  unusable(request: ReviewRequest, reason: string): Promise<void>;
};

export const createAcpReviewer = (deps: AcpAgentDeps): Reviewer =>
  createReviewer(deps, async (request, profile, acceptance) => ({
    prompt: [
      ...(deps.reviewCommand
        ? [
            deps.reviewCommand,
            `Review the changes from base ${request.base} to head ${request.head}: run \`git diff ${request.base}...${request.head}\`.`,
          ]
        : []),
      instructionsFor(deps, request, acceptance),
      request.prompt ?? "Review the change.",
      `Task ${request.taskId}, item ${request.itemId}.`,
      `Base ${request.base}, head ${request.head}.`,
      FINDING_FORMAT,
    ].join("\n"),
    profile,
  }));

export const createReviewCommandReviewer = (deps: AcpAgentDeps): Reviewer =>
  createReviewer(deps, async (request, profile, acceptance) => {
    const brief = reviewBriefWithDecisions(deps.brief, deps.decisions);
    return {
      prompt: [
        `Review ${request.base}..${request.head} with the agent's review command.`,
        "",
        instructionsFor(deps, request, acceptance),
      ].join("\n"),
      profile,
      reviewCommand: {
        base: request.base,
        ...(acceptance ? { acceptance: reviewAcceptance(acceptance) } : {}),
        ...(brief ? { brief } : {}),
        ...(request.earlier?.length ? { earlier: request.earlier } : {}),
      },
    };
  });

const instructionsFor = (
  deps: AcpAgentDeps,
  request: ReviewRequest,
  acceptance: AcceptanceSnapshot | undefined,
) =>
  reviewInstructions({
    brief: deps.brief,
    decisions: deps.decisions,
    acceptance,
    earlier: request.earlier,
  });

function createReviewer(
  deps: AcpAgentDeps,
  build: (
    request: ReviewRequest,
    profile: AgentProfile | undefined,
    acceptance: AcceptanceSnapshot | undefined,
  ) => Promise<Omit<ReviewQuestion, "kept">>,
): Reviewer {
  const turns = deps.reviewTurns ?? localTurns(deps);
  const named = async () => (await deps.profiles?.())?.reviewer;
  return {
    async review(request): Promise<ReviewResult> {
      const question = async () => {
        await deps.checkReviewer?.();
        const acceptance = request.issueMatch === "off" ? undefined : deps.acceptance;
        const profile = await named();
        const requestedThrough = deps.requestedThrough?.(profile);
        return {
          ...(await build(request, profile, acceptance)),
          kept: {
            ...(acceptance ? { acceptance } : {}),
            ...(deps.decisions?.length ? { decisions: deps.decisions } : {}),
            ...(requestedThrough ? { requestedThrough } : {}),
          },
        };
      };
      const first = await turns.take(request, "first", question, named);
      const { prompt, profile, reviewCommand, kept } = first.question;
      const { acceptance, decisions } = kept;
      const read = async ({ text, question: { kept: from } }: ReviewTurn, before?: Finding[]) => {
        try {
          if (reviewCommand && !text.trimStart().startsWith("{"))
            throw new Error("Invalid review findings: expected a review object");
          const { requestedThrough } = from;
          return {
            ...(requestedThrough ? { requestedThrough } : {}),
            ...reviewAnswer(text, from.acceptance, from.decisions, before),
          };
        } catch (error) {
          await turns.unusable(request, (error as Error).message);
          throw error;
        }
      };
      const parsed = parseReviewFindings(first.text, acceptance, decisions ?? []);
      if (reviewCommand || (parsed.ok && (!acceptance || parsed.issueMatch)))
        return { ...first.identity, ...(await read(first)), ...measured(first) };
      const reason = parsed.ok ? "The issue match was incomplete." : parsed.reason;
      const followUp = reaskPrompt(reason, !!acceptance);
      const resume = {
        sessionId: first.sessionId,
        replayPrompt: [prompt, "Your earlier reply:", first.text, followUp].join("\n\n"),
      };
      /* Why: Another reviewer can't complete the first one's answer, so it gets the whole question. */
      const second = await turns.take(
        request,
        "again",
        async () =>
          sameReviewer(profile, await named())
            ? { prompt: followUp, profile, kept, resume }
            : question(),
        named,
      );
      const same = sameReviewer(profile, second.question.profile);
      return {
        ...second.identity,
        ...(await read(second, same && parsed.ok ? parsed.findings : undefined)),
        ...measured(first, second),
      };
    },
  };
}

const sameReviewer = (asked: AgentProfile | undefined, named: AgentProfile | undefined) =>
  named === undefined ||
  (asked?.agent === named.agent &&
    asked.provider === named.provider &&
    (asked.model ?? null) === (named.model ?? null) &&
    asked.effort === named.effort);

function measured(...turns: ReviewTurn[]): Pick<ReviewResult, "tokens" | "durationMs"> {
  const sum = (field: "tokens" | "durationMs") => {
    const known = turns.flatMap((turn) => turn[field] ?? []);
    return known.length ? { [field]: known.reduce((all, one) => all + one, 0) } : {};
  };
  return { ...sum("tokens"), ...sum("durationMs") };
}

function localTurns(deps: AcpAgentDeps): ReviewTurns {
  let seq = 0;
  return {
    unusable: async () => {},
    async take(request, _turn, ask) {
      const question = await ask();
      const { prompt, profile, resume, reviewCommand } = question;
      const launch = deps.launch({
        ...{ role: "reviewer", profile, purpose: "review", prompt },
        itemId: request.taskId,
        worktree: request.worktree,
      });
      seq += 1;
      let text = "";
      let refused: Extract<AcpEvent, { type: "permission" }> | undefined;
      const result = await (deps.agentRunner ?? runAgent)({
        repository: deps.repository,
        prepareInputFiles: deps.prepareInputFiles,
        postUpdate: deps.postUpdate,
        role: "reviewer",
        profile,
        itemId: request.taskId,
        runId: `rev-${request.taskId}-${seq}`,
        prompt,
        worktreePath: request.worktree,
        pawsRoot: deps.pawsRoot,
        checkpoint: false,
        readOnly: true,
        ...(resume ? { resume } : {}),
        ...(reviewCommand ? { reviewCommand, mainSha: request.base } : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        ...(deps.home ? { home: deps.home } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...spawnOf(launch),
        onEvent(event, origin) {
          if (event.type === "permission" && event.decision === "deny") refused = event;
          if (event.type === "progress")
            void deps.postUpdate
              ?.post(event.text, origin, event.visible, event.temporary)
              .catch((error) => {
                journalCaught(error, "agents.localTurns.post", request.taskId);
              });
          if (event.type !== "session_update") return;
          if (event.update.sessionUpdate !== "agent_message_chunk") return;
          if (event.update.content.type === "text") text += event.update.content.text ?? "";
        },
      });
      if (!result.agentExited) await deps.onCleanupFailure?.();
      if (result.cancelled && !result.timedOut && refused && !deps.signal?.aborted)
        throw refusedToolError(refused.name || refused.title || refused.kind, refused.reason);
      if (result.authRequired)
        throw new Error(result.errorMessage ?? "The agent's sign-in is missing.");
      if (
        result.cancelled ||
        result.timedOut ||
        result.errorMessage !== undefined ||
        result.stopReason !== "end_turn"
      )
        throw new Error(result.errorMessage ?? `Review did not complete: ${result.stopReason}`);
      if (!result.identity) throw new Error("Reviewer did not report a concrete session model");
      return {
        ...{ identity: result.identity, text, question },
        sessionId: result.sessionId ?? result.identity.session,
        ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
      };
    },
  };
}

export const refusedToolError = (tool: string | null | undefined, reason: string) =>
  new Error(
    `The reviewer stopped after Paws refused its tool call \`${tool || "a tool"}\` (${reason}), so the change was not reviewed.`,
  );

function reviewAnswer(
  text: string,
  acceptance?: AcceptanceSnapshot,
  decisions: readonly string[] = [],
  firstFindings?: Finding[],
) {
  const parsed = parseReviewFindings(text, acceptance, decisions);
  if (!parsed.ok && !firstFindings) throw new Error(`Invalid review findings: ${parsed.reason}`);
  return {
    findings: firstFindings ?? (parsed.ok ? parsed.findings : []),
    ...(acceptance
      ? {
          issueMatch:
            parsed.ok && parsed.issueMatch ? parsed.issueMatch : uncheckedMatch(acceptance),
        }
      : {}),
  };
}

export function parseFindings(text: string): Finding[] {
  const parsed = parseReviewFindings(text);
  if (!parsed.ok) throw new Error(`Invalid review findings: ${parsed.reason}`);
  return parsed.findings;
}

function spawnOf(launch: ReturnType<AgentLaunch>): {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cancelGraceMs?: number;
} {
  return {
    ...(launch.command ? { command: launch.command, args: launch.args ?? [] } : {}),
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.cancelGraceMs !== undefined ? { cancelGraceMs: launch.cancelGraceMs } : {}),
  };
}

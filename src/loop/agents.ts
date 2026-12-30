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
import type { Reviewer, ReviewResult } from "../closeout";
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
  | "notebook"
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
  timeoutMs?: number;
};

export { GITHUB_READ_PROMPT } from "../acp";
export { closeoutFocusPrompt, closeoutPrompt, implementPrompt } from "../plugins";

export function createAcpReviewer(deps: AcpAgentDeps): Reviewer {
  let seq = 0;
  return {
    async review(request): Promise<ReviewResult> {
      await deps.checkReviewer?.();
      const acceptance = request.issueMatch === "off" ? undefined : deps.acceptance;
      const launchProfiles = await deps.profiles?.();
      const prompt = [
        ...(deps.reviewCommand
          ? [
              deps.reviewCommand,
              `Review the changes from base ${request.base} to head ${request.head}: run \`git diff ${request.base}...${request.head}\`.`,
            ]
          : []),
        reviewInstructions({
          brief: deps.brief,
          decisions: deps.decisions,
          acceptance,
          earlier: request.earlier,
        }),
        request.prompt ?? "Review the change.",
        `Task ${request.taskId}, item ${request.itemId}.`,
        `Base ${request.base}, head ${request.head}.`,
        FINDING_FORMAT,
      ].join("\n");
      const launch = deps.launch({
        role: "reviewer",
        profile: launchProfiles?.reviewer,
        purpose: "review",
        itemId: request.taskId,
        worktree: request.worktree,
        prompt,
      });
      const turn = async (
        turnPrompt: string,
        resume?: RunAgentOptions["resume"],
      ): Promise<{ identity: AgentIdentity; sessionId: string; text: string; tokens?: number }> => {
        let text = "";
        const refusals: Extract<AcpEvent, { type: "permission" }>[] = [];
        let result: RunAgentResult;
        for (let attempt = 1; ; attempt++) {
          seq += 1;
          text = "";
          refusals.length = 0;
          const profiles = await deps.profiles?.();
          result = await (deps.agentRunner ?? runAgent)({
            repository: deps.repository,
            prepareInputFiles: deps.prepareInputFiles,
            role: "reviewer",
            profile: profiles?.reviewer,
            itemId: request.taskId,
            runId: `rev-${request.taskId}-${seq}`,
            prompt: turnPrompt,
            worktreePath: request.worktree,
            pawsRoot: deps.pawsRoot,
            checkpoint: false,
            readOnly: true,
            ...(resume ? { resume } : {}),
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
            ...(deps.home ? { home: deps.home } : {}),
            ...(deps.signal ? { signal: deps.signal } : {}),
            ...spawnOf(launch),
            onEvent(event, origin) {
              if (event.type === "permission" && event.decision === "deny") refusals.push(event);
              if (event.type === "progress")
                void deps.postUpdate
                  ?.post(event.text, origin, event.visible)
                  .catch((caughtError1) => {
                    journalCaught(caughtError1, "agents.onEvent.post", request.itemId);
                    return undefined;
                  });
              if (event.type !== "session_update") return;
              if (event.update.sessionUpdate !== "agent_message_chunk") return;
              if (event.update.content.type === "text") text += event.update.content.text ?? "";
            },
          });
          if (attempt > 1 || !result.cancelled || deps.signal?.aborted) break;
        }
        if (!result.agentExited) await deps.onCleanupFailure?.();
        const refused = refusals.at(-1);
        if (result.cancelled && !result.timedOut && refused && !deps.signal?.aborted) {
          const tool = refused.name || refused.title || refused.kind || "a tool";
          throw new Error(
            `The reviewer stopped after Paws refused its tool call \`${tool}\` (${refused.reason}), so the change was not reviewed.`,
          );
        }
        if (result.authRequired) {
          throw new Error(result.errorMessage ?? "The agent's sign-in is missing.");
        }
        if (
          result.cancelled ||
          result.timedOut ||
          result.errorMessage !== undefined ||
          result.stopReason !== "end_turn"
        ) {
          throw new Error(result.errorMessage ?? `Review did not complete: ${result.stopReason}`);
        }
        if (!result.identity) throw new Error("Reviewer did not report a concrete session model");
        return {
          identity: result.identity,
          sessionId: result.sessionId ?? result.identity.session,
          text,
          ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
        };
      };
      const requestedThrough = deps.requestedThrough?.(launchProfiles?.reviewer);
      const first = await turn(prompt);
      const parsed = parseReviewFindings(first.text, acceptance, deps.decisions ?? []);
      if (parsed.ok && (!acceptance || parsed.issueMatch))
        return {
          ...first.identity,
          ...(requestedThrough ? { requestedThrough } : {}),
          findings: parsed.findings,
          ...(acceptance && parsed.issueMatch ? { issueMatch: parsed.issueMatch } : {}),
          ...(first.tokens === undefined ? {} : { tokens: first.tokens }),
        };
      const followUp = reaskPrompt(
        parsed.ok ? "The issue match was incomplete." : parsed.reason,
        !!acceptance,
      );
      const second = await turn(followUp, {
        sessionId: first.sessionId,
        replayPrompt: [prompt, "Your earlier reply:", first.text, followUp].join("\n\n"),
      });
      const tokens =
        first.tokens === undefined && second.tokens === undefined
          ? undefined
          : (first.tokens ?? 0) + (second.tokens ?? 0);
      return {
        ...second.identity,
        ...(requestedThrough ? { requestedThrough } : {}),
        ...reviewAnswer(
          second.text,
          acceptance,
          deps.decisions,
          parsed.ok ? parsed.findings : undefined,
        ),
        ...(tokens === undefined ? {} : { tokens }),
      };
    },
  };
}

export function createReviewCommandReviewer(deps: AcpAgentDeps): Reviewer {
  let seq = 0;
  return {
    async review(request): Promise<ReviewResult> {
      await deps.checkReviewer?.();
      const acceptance = request.issueMatch === "off" ? undefined : deps.acceptance;
      const profiles = await deps.profiles?.();
      const requestedThrough = deps.requestedThrough?.(profiles?.reviewer);
      const reviewBrief = reviewBriefWithDecisions(deps.brief, deps.decisions);
      const prompt = [
        `Review ${request.base}..${request.head} with the agent's review command.`,
        "",
        reviewInstructions({
          brief: deps.brief,
          decisions: deps.decisions,
          acceptance,
          earlier: request.earlier,
        }),
      ].join("\n");
      const launch = deps.launch({
        role: "reviewer",
        profile: profiles?.reviewer,
        purpose: "review",
        itemId: request.taskId,
        worktree: request.worktree,
        prompt,
      });
      seq += 1;
      let text = "";
      const result = await (deps.agentRunner ?? runAgent)({
        repository: deps.repository,
        role: "reviewer",
        profile: profiles?.reviewer,
        itemId: request.taskId,
        runId: `rev-${request.taskId}-${seq}`,
        prompt,
        worktreePath: request.worktree,
        pawsRoot: deps.pawsRoot,
        checkpoint: false,
        readOnly: true,
        mainSha: request.base,
        reviewCommand: {
          base: request.base,
          ...(acceptance ? { acceptance: reviewAcceptance(acceptance) } : {}),
          ...(reviewBrief ? { brief: reviewBrief } : {}),
          ...(request.earlier?.length ? { earlier: request.earlier } : {}),
        },
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        ...(deps.home ? { home: deps.home } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...spawnOf(launch),
        onEvent(event, origin) {
          if (event.type === "progress")
            void deps.postUpdate?.post(event.text, origin, event.visible).catch((caughtError) => {
              journalCaught(caughtError, "agents.reviewCommand.post", request.itemId);
              return undefined;
            });
          if (event.type !== "session_update") return;
          if (event.update.sessionUpdate !== "agent_message_chunk") return;
          if (event.update.content.type === "text") text += event.update.content.text ?? "";
        },
      });
      if (!result.agentExited) await deps.onCleanupFailure?.();
      if (result.authRequired) throw new Error(result.errorMessage ?? "Reviewer login is missing");
      if (
        result.cancelled ||
        result.timedOut ||
        result.errorMessage !== undefined ||
        result.stopReason !== "end_turn"
      )
        throw new Error(result.errorMessage ?? `Review did not complete: ${result.stopReason}`);
      if (!result.identity) throw new Error("Reviewer did not report a concrete session model");
      if (!text.trimStart().startsWith("{"))
        throw new Error("Invalid review findings: expected a review object");
      return {
        ...result.identity,
        ...(requestedThrough ? { requestedThrough } : {}),
        ...reviewAnswer(text, acceptance, deps.decisions),
        ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
      };
    },
  };
}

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

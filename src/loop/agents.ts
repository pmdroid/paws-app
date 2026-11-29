import { journalCaught } from "../journal";
import { reviewInstructions } from "../closeout";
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
import type { AgentProfile, AgentProfiles } from "../config";
import { git, runAgent } from "../acp";
import type {
  CloseoutFocus,
  Finding,
  FixRequest,
  FixResult,
  FixRunner,
  ReviewResult,
} from "../closeout";
import type { CodexReviewer } from "../closeout";
import { evidenceOnly, FINDING_FORMAT, parseFindings as parseReviewFindings } from "../closeout";

export type AgentPurpose =
  | "implement"
  | "fix"
  | "review"
  | "prepare"
  | "classify"
  | "answer"
  | "artifact"
  | "plan"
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
  // How long the command gets to exit after SIGTERM before SIGKILL.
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
  onCandidate?: (identity: AgentIdentity) => void | Promise<void>;
  home?: string;
  launch: AgentLaunch;
  brief?: string;
  fixBrief?: string;
  signal?: AbortSignal;
  onCleanupFailure?: () => void | Promise<void>;
  promptRunner?: (options: RunAgentOptions) => Promise<RunAgentResult>;
  agentRunner?: (options: RunAgentOptions) => Promise<RunAgentResult>;
  timeoutMs?: number;
};

export function closeoutPrompt(): string {
  return [
    "After changes and before finishing, call get_closeout.",
    "It returns the required checks, matched paths, statuses, and the pending ids to run with run_closeout.",
    "It does not run checks.",
    "Run only the pending ids listed, in order, with run_closeout, then call get_closeout again. Closeout reruns every check after the turn.",
    "run_closeout runs matching setup steps first.",
    "Further edits can make passed checks stale.",
    "If blocked is non-null, stop retrying. When the blocker is an exhausted check, finish with a short note on why, and Paws asks the team how to continue. Otherwise report the blocker.",
    "When get_closeout shows a broken rule, fix it unless the break is intended. If it is intended, say so and why in the final response.",
    "If a required check fails, fix it and call run_closeout again.",
    "If you cannot fix it, call ask_team with the error and what you tried.",
    "Reviews stay in required and are not pending. An independent reviewer runs those.",
    "When CI failed and `gh` is signed in, read the failed jobs' logs with `gh run view <run-id> --log-failed` before changing code.",
    "If a failed job is outside your change and looks flaky, call rerun_ci once with your evidence instead of asking.",
  ].join(" ");
}

export function closeoutChecksPrompt(
  head: string,
  fromCi: readonly string[] = [],
  carried: readonly string[] = [],
): string {
  return [
    `Run Paws Closeout on commit ${head}. Main moved or the commit is new, so its checks have not run yet.`,
    "Do not edit, create, or delete files, and do not commit. Do not try to fix anything.",
    "Call get_closeout, run only the pending ids listed, in order, with run_closeout, then call get_closeout again. Closeout reruns every check after this run.",
    ...(fromCi.length > 0
      ? [
          `Skip these pending ids: ${fromCi.join(", ")}. Paws took their results from green CI on this commit.`,
        ]
      : []),
    ...(carried.length > 0
      ? [
          `Skip these pending ids too: ${carried.join(", ")}. They passed before this fix and Paws does not run them again.`,
        ]
      : []),
    "Keep going when a check fails, so every pending check has a result.",
    "Reviews stay in required and are not pending. Leave them.",
    "Finish with one line per check: its id and status.",
  ].join("\n");
}

export { GITHUB_READ_PROMPT } from "../acp";

export function closeoutFocusPrompt(
  focus: CloseoutFocus,
  conflictRun?: readonly string[],
  ciFailed?: readonly string[],
): string {
  const head = focus.head.slice(0, 12);
  if (conflictRun?.length)
    return `This restart only resolves a merge conflict with main. get_closeout lists only ${conflictRun.join(", ")} as pending. The other checks passed on ${head} and Paws does not run them again for this fix. Resolve the conflict and change nothing else.`;
  if (ciFailed?.length)
    return [
      `CI failed on ${head} in ${ciFailed.join(", ")}. Run the failing tests yourself before you end your turn.`,
      ...(focus.since?.length
        ? [
            `Closeout runs ${focus.since.join(", ")} only for what changed after ${head}; GitHub CI runs the full suite before the merge.`,
          ]
        : []),
      `get_closeout lists as pending the checks CI failed and those whose paths include files you change after ${head}. The others passed on ${head}, and Paws keeps them.`,
    ].join("\n");
  return focus.scope === "failed"
    ? `Closeout failed on ${head}. get_closeout lists only the checks that did not pass there as pending; fix them and rerun only those. The others passed on ${head}, and Closeout reruns them at the end.`
    : `get_closeout lists as pending only the checks whose paths include files you change after ${head}. The others passed on ${head}, and Closeout reruns them at the end.`;
}

export const POST_UPDATE_PROMPT =
  "Call post_update when a step of your plan completes or changes, when you find something that matters (a cause, a constraint, a failing or passing check), and when you are blocked. Say what you found and what you do next. Combine changes that happen close together.";

export const REPLY_PROMPT =
  "When a person in Linear asks you something or sends a follow-up, answer them with reply; it posts in the conversation where they wrote. Use post_update only for progress.";

/** The run prompt's line for paths the checkout left out, so the agent neither seeks nor recreates them. */
export function hiddenPathsPrompt(paths: readonly string[]): string {
  return `Not checked out in this run: ${paths.join(", ")}.\nAsk in the session if the task needs one of them.`;
}

export function implementPrompt(input: {
  identifier: string;
  title: string;
  handoff?: string;
  brief?: string;
  /** Paths this run's checkout leaves out. */
  hiddenPaths?: readonly string[];
  /** The earlier attempt's branch this run continues. */
  continuesBranch?: string;
  closeoutFocus?: CloseoutFocus;
  conflictRun?: readonly string[];
  ciFailed?: readonly string[];
}): string {
  const brief = [
    `Implement ${input.identifier}: ${input.title}.`,
    ...(input.continuesBranch ? [continuationPrompt(input.continuesBranch)] : []),
    ...(input.brief ? [input.brief] : []),
    "Work only in this repository.",
    "History older than the last 200 commits has no file contents in this checkout, so git show or git blame on old versions can fail. Read the current files instead.",
    ...(input.hiddenPaths?.length ? [hiddenPathsPrompt(input.hiddenPaths)] : []),
    "When this repository has `test/proofs/` and you change how an item moves through Paws (Linear, GitHub, merge, questions), add or update a proof scenario in `test/proofs/` that shows the new behaviour, and run `bun run verify:proof <name>`.",
    "For a command expected to take more than a few minutes, start it once and wait on it with your own tools, for example run it in the background and wait for it to finish, rather than polling it in a loop.",
    "When you need a product decision, call ask_team with select options when there is a closed set of choices. ask_team ends your turn, and the answer arrives as your next message, so state the question completely and stop working on that path.",
    "Call update_plan with the full working checklist whenever the steps or their statuses change. Statuses are pending, inProgress, completed, and canceled. Leave verification and publication out of that list.",
    POST_UPDATE_PROMPT,
    "People and other agents may push to this branch. Keep their commits; never force-push or reset the branch to drop them.",
    REPLY_PROMPT,
    closeoutPrompt(),
    ...(input.closeoutFocus
      ? [closeoutFocusPrompt(input.closeoutFocus, input.conflictRun, input.ciFailed)]
      : []),
    "When the code change is ready, call open_pull_request with a title and a description of what changed, why, and how you verified it.",
    "This item ends when its pull request merges. When you split the work into several pull requests, ship one and list the rest in open_pull_request's `remaining` (at most 3 parts, each a title and a scope naming the files and what is left); Paws files each part as a sub-issue delegated to Paws after the merge. For more than 3 parts, call ask_team.",
    "Commit your work yourself in reviewable steps, each with a message that says what changed and why. Paws commits anything you leave uncommitted when you finish.",
  ].join("\n");
  if (input.handoff === undefined || input.handoff.trim() === "") return brief;
  return `${input.handoff.trim()}\n\n${brief}`;
}

function continuationPrompt(branch: string): string {
  return `This continues earlier work on this issue. The checkout starts at the tip of \`${branch}\`, which holds the earlier attempt's commits, and its pull request stays the same. Review what is already there with git log and git diff origin/main before changing anything, and build on it rather than starting over.`;
}

export function createAcpCodexReviewer(deps: AcpAgentDeps): CodexReviewer {
  let seq = 0;
  return {
    async review(request): Promise<ReviewResult> {
      await deps.checkReviewer?.();
      const launchProfiles = await deps.profiles?.();
      const prompt = [
        ...(launchProfiles?.reviewer?.agent === "opencode"
          ? [
              "/review",
              `Review the changes from base ${request.base} to head ${request.head}: run \`git diff ${request.base}...${request.head}\`.`,
            ]
          : []),
        reviewInstructions({ brief: deps.brief, earlier: request.earlier }),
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
            ...(profiles?.reviewerFallback ? { fallbackProfile: profiles.reviewerFallback } : {}),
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
              if (event.type === "progress" && !event.messageChunk)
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
          throw new Error(result.errorMessage ?? "Codex login is missing");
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
      const first = await turn(prompt);
      const parsed = parseReviewFindings(first.text);
      if (parsed.ok)
        return {
          ...first.identity,
          findings: parsed.findings,
          ...(first.tokens === undefined ? {} : { tokens: first.tokens }),
        };
      // One follow-up in the same reviewer session. A runner that cannot load the
      // session replays the review prompt and the earlier reply instead.
      const followUp = findingsFollowUp(parsed.reason);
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
        findings: parseFindings(second.text),
        ...(tokens === undefined ? {} : { tokens }),
      };
    },
  };
}

export function createReviewCommandReviewer(deps: AcpAgentDeps): CodexReviewer {
  let seq = 0;
  return {
    async review(request): Promise<ReviewResult> {
      await deps.checkReviewer?.();
      const profiles = await deps.profiles?.();
      const prompt = [
        `Review ${request.base}..${request.head} with the agent's review command.`,
        "",
        reviewInstructions({ brief: deps.brief, earlier: request.earlier }),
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
        ...(profiles?.reviewerFallback ? { fallbackProfile: profiles.reviewerFallback } : {}),
        itemId: request.taskId,
        runId: `rev-${request.taskId}-${seq}`,
        prompt,
        worktreePath: request.worktree,
        pawsRoot: deps.pawsRoot,
        checkpoint: false,
        readOnly: true,
        // The diff base goes in the runner's bundle next to the head.
        mainSha: request.base,
        reviewCommand: {
          base: request.base,
          ...(deps.brief ? { brief: deps.brief } : {}),
          ...(request.earlier?.length ? { earlier: request.earlier } : {}),
        },
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        ...(deps.home ? { home: deps.home } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...spawnOf(launch),
        onEvent(event, origin) {
          if (event.type === "progress" && !event.messageChunk)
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
      return {
        ...result.identity,
        findings: parseFindings(text),
        ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
      };
    },
  };
}

export function createAcpFixRunner(deps: AcpAgentDeps): FixRunner {
  return {
    async applyFix(request): Promise<FixResult> {
      const profiles = await deps.profiles?.();
      const prompt = fixPrompt(request, deps.fixBrief ?? deps.brief);
      const launch = deps.launch({
        role: "implementer",
        profile: profiles?.implementer,
        purpose: "fix",
        itemId: request.taskId,
        worktree: request.worktree,
        prompt,
      });
      const result = await (deps.promptRunner ?? deps.agentRunner ?? runAgent)({
        repository: deps.repository,
        prepareInputFiles: deps.prepareInputFiles,
        onEvent: deps.onEvent,
        updatePlan: deps.updatePlan,
        pullRequest: deps.pullRequest,
        postUpdate: deps.postUpdate,
        role: "implementer",
        publishArtifact: deps.publishArtifact,
        profile: profiles?.implementer,
        itemId: request.taskId,
        runId: `fix-${request.taskId}-${request.fixAttempt}`,
        prompt,
        worktreePath: request.worktree,
        pawsRoot: deps.pawsRoot,
        ...(deps.home ? { home: deps.home } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...spawnOf(launch),
      });
      if (!result.agentExited) await deps.onCleanupFailure?.();
      if (result.cancelled) return { ok: false, reason: "fix cancelled" };
      if (result.authRequired || result.stopReason === "error" || result.stopReason === "timeout") {
        return { ok: false, reason: result.errorMessage ?? result.stopReason };
      }
      if (!result.identity)
        return { ok: false, reason: "Fix agent did not report a concrete session model" };
      const head = (await git(["-C", request.worktree, "rev-parse", "HEAD"])).trim();
      if (head === "" || (head === request.head && !evidenceOnly(request.items))) {
        return { ok: false, reason: "fix did not move HEAD to a new commit" };
      }
      await deps.onCandidate?.(result.identity);
      return {
        ok: true,
        head,
        ...(result.closeoutReport ? { closeoutReport: result.closeoutReport } : {}),
      };
    },
  };
}

export function fixPrompt(request: FixRequest, brief?: string): string {
  return [
    "Fix Closeout findings.",
    "Call update_plan with the full working checklist as the steps or their statuses change. Statuses are pending, inProgress, completed, and canceled. Leave verification and publication out of that list.",
    POST_UPDATE_PROMPT,
    closeoutPrompt(),
    ...(brief ? [brief] : []),
    `This is fix attempt ${request.fixAttempt} of ${request.maxFixAttempts}.`,
    request.summary,
  ].join("\n\n");
}

function findingsFollowUp(reason: string): string {
  return `Your findings were not valid JSON: ${reason}. Send only the findings array.`;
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

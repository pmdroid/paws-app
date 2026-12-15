import { RunnerAgentCredentialSchema } from "./agent-credentials";
import { z } from "zod";
import { RunnerAccountSchema } from "./accounts";
import { RunnerInputFilesSchema, RunnerPromptContextSchema } from "./inputs";
import { HostToolDefinitionsSchema } from "./host-tools";
import { RunnerLivePreviewSchema } from "./preview";
import { RunnerProbePathSchema } from "./probes";
import { RunnerStorageCleanupFields } from "./storage";

/** Maximum time granted by a work assignment or heartbeat renewal. */
export const RUNNER_LEASE_MS = 60_000;
export const RUNNER_LEASE_GRACE_MS = 5 * 60_000;
/**
 * Work the runner acknowledged this long ago and no longer reports is lost. The margin covers a
 * heartbeat sampled just before the runner acknowledged the command.
 */
export const RUNNER_LIVE_GRACE_MS = 30_000;
/**
 * How much time Paws is unreachable does not count against a runner lease. `creditedLeaseUntil`
 * adds it, capped by this budget and the command's `expiresAt`.
 */
export const RUNNER_OFFLINE_BUDGET_MS = 30 * 60_000;
/** A handover waits this long for a safe point; after that the session keeps running. */
export const RUNNER_HANDOVER_LIMIT_MS = 120_000;
/**
 * Why a handover failed after the agent stopped: the WIP commit, the session snapshot or their
 * publication. The run then stays on its runner, and its next turn loads the session there.
 */
export const RUNNER_HANDOVER_FAILURES = ["commit", "snapshot", "publication"] as const;
export type RunnerHandoverFailure = (typeof RUNNER_HANDOVER_FAILURES)[number];
/** A checkpoint before a stop has this long to commit and publish the worktree. */
export const RUNNER_CHECKPOINT_LIMIT_MS = 90_000;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const agent = z.enum(["claude", "codex", "grok", "opencode"]);
const owner = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/);
const repo = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/)
  .refine((name) => ![".", ".."].includes(name));
export const RUNNER_HELPER_REPOSITORIES = 5;
export const RunnerRepositoryNameSchema = z.string().refine((name) => {
  const [first, second, ...rest] = name.split("/");
  return rest.length === 0 && owner.safeParse(first).success && repo.safeParse(second).success;
});
const ownerRepository = RunnerRepositoryNameSchema;

export const RunnerCheckoutExclusionsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (folder) =>
          Buffer.byteLength(folder) <= 1024 &&
          !folder.includes("\\") &&
          [...folder].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127) &&
          folder
            .split("/")
            .every(
              (part) =>
                part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
            ) &&
          Buffer.from(folder, "utf8").toString("utf8") === folder,
      ),
  )
  .max(128)
  .refine((folders) => Buffer.byteLength(JSON.stringify(folders)) <= 32768);

export const RunnerRepositorySchema = z
  .strictObject({
    owner,
    repo,
    checkoutExclusions: RunnerCheckoutExclusionsSchema.optional(),
    remoteUrl: z.string().max(512),
    baseSha: z.string().regex(/^[a-f0-9]{40}$/),
    mainSha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
  })
  .refine(
    (repository) =>
      repository.remoteUrl === `https://github.com/${repository.owner}/${repository.repo}.git`,
  );

const sha = z.string().regex(/^[a-f0-9]{40}$/);

export const RunnerRepositoryBranchSchema = z
  .string()
  .max(256)
  .regex(/^paws\/[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (branch) =>
      !branch.includes("..") &&
      !branch.includes("//") &&
      !branch.includes("/.") &&
      !branch.endsWith("/") &&
      !branch.endsWith(".") &&
      !branch.endsWith(".lock"),
  );

export const RunnerRepositoryCommandResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("rebased"), head: sha }),
  z.strictObject({
    outcome: z.literal("conflict"),
    files: z.array(z.string().min(1).max(1024)).max(1000),
  }),
  z.strictObject({ outcome: z.literal("failed"), reason: z.string().min(1).max(4096) }),
]);

export const RunnerCheckpointBotSchema = z.strictObject({
  appId: z.string().regex(/^[1-9][0-9]*$/),
  login: z
    .string()
    .regex(/^[a-z0-9-]+\[bot\]$/)
    .max(128),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const coauthor = z.strictObject({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/),
  name: z.string().min(1).max(256),
  email: z.string().email().max(256),
});
export const RunnerCommitPolicySchema = z.strictObject({
  bot: RunnerCheckpointBotSchema,
  credit: coauthor.nullable(),
});

export const RunnerProfileSchema = z.strictObject({
  agent,
  model: z.string().trim().min(1).max(256).nullable(),
  effort: z.string().trim().min(1).max(64).optional(),
  fast: z.boolean().optional(),
});

const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\0\r\n]/.test(value));

export const PullRequestLabelsSchema = z
  .array(oneLine(50))
  .max(10)
  .transform((labels) => [...new Set(labels)]);
const hookEvent = z.enum(["after_edit", "before_shell", "before_tool", "stop", "session_start"]);

/** A workspace hook Paws signed into the run. The runner merges it after Closeout's Stop hook. */
export const RunnerHookSchema = z
  .strictObject({
    id,
    event: hookEvent,
    matcher: oneLine(256).nullable(),
    command: oneLine(4096),
    timeoutSeconds: z.number().int().min(1).max(600),
    agents: z
      .array(z.enum(["claude", "codex"]))
      .min(1)
      .max(2),
    skill: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
      .nullable(),
  })
  .refine((hook) => hook.matcher === null || hook.event === "before_tool");

/**
 * A runtime from the task repository's mise config on origin/main, installed by the runner
 * before the agent starts. Any mise tool is carried: a registry short name or `backend:name`. It
 * cannot start with `-` or hold characters mise would read as options.
 */
export const RunnerRuntimeSchema = z.strictObject({
  tool: z
    .string()
    .max(256)
    .regex(/^(?:[a-z][a-z0-9-]{0,31}:)?[A-Za-z0-9@][A-Za-z0-9@._/+-]{0,199}$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/),
});

export const RunnerRuntimesSchema = z.array(RunnerRuntimeSchema).max(32);

/**
 * A runtime as the runner reports it in its heartbeat. `installed`: mise installed it for a
 * task and every later task reuses it. `failed`: the last install of that version failed, and
 * `error` is the line the task failed with.
 */
export const RunnerInstalledRuntimeSchema = z.object({
  ...RunnerRuntimeSchema.shape,
  status: z.enum(["installed", "failed"]),
  error: z.string().min(1).max(500).optional(),
});

export const RunnerInstalledRuntimesSchema = z.array(RunnerInstalledRuntimeSchema).max(64);

const common = {
  id,
  runnerId: id,
  workspaceId: id,
  memberId: id.optional(),
  issuedAt: time,
  expiresAt: time,
};

export const REVIEW_BRIEF_LIMIT = 65_536;
export const REVIEW_LOCATION_LIMIT = 1_024;
export const REVIEW_EXPLANATION_LIMIT = 1_024;

const RunnerSlackReplyScopeSchema = z.strictObject({
  requestId: id,
  teamId: z.string().regex(/^T[A-Z0-9]{2,31}$/),
  channelId: z.string().regex(/^[CD][A-Z0-9]{2,31}$/),
  threadTs: z.string().regex(/^\d{1,12}\.\d{1,8}$/),
  memberUserId: id,
  installGeneration: generation,
});

const work = {
  runId: id,
  itemId: id,
  generation,
  repository: RunnerRepositorySchema,
  runtimes: RunnerRuntimesSchema.optional(),
};

const agentWork = {
  ...work,
  profile: RunnerProfileSchema,
  prompt: z.string().min(1).max(65_536),
  inputFiles: RunnerInputFilesSchema.optional(),
  promptContext: RunnerPromptContextSchema.optional(),
  account: RunnerAccountSchema.optional(),
};

const closeoutFields = {
  closeoutRulesFirst: z.literal(true).optional(),
  fromCi: z.array(z.string().min(1).max(200)).max(200).optional(),
  carried: z.array(z.string().min(1).max(200)).max(200).optional(),
  closeoutFocus: z
    .strictObject({
      scope: z.enum(["failed", "changed"]),
      head: z.string().regex(/^[0-9a-f]{40,64}$/),
      policyDigest: z.string().min(1).max(200),
      passed: z.array(z.string().min(1).max(200)).max(200),
      since: z.array(z.string().min(1).max(200)).max(200).optional(),
    })
    .optional(),
  closeoutRoute: z
    .strictObject({
      name: z
        .string()
        .min(1)
        .max(40)
        .regex(/^[a-z0-9][a-z0-9-]*$/),
      review: z.enum(["security", "none"]),
      paths: z.array(z.string().min(1).max(300)).min(1).max(50),
      maxFiles: z.number().int().min(1).max(100),
      maxLines: z.number().int().min(1).max(2000),
      highRiskGlobs: z.array(z.string().min(1).max(300)).max(500),
    })
    .optional(),
  pullRequestDraft: z
    .strictObject({
      title: oneLine(256),
      body: z.string().min(1).max(12_000),
      labels: PullRequestLabelsSchema.optional(),
    })
    .optional(),
};

export const RunnerCommandSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      ...common,
      type: z.literal("run"),
      ...agentWork,
      skillsInputId: z.number().int().min(0).max(20).optional(),
      hooks: z.array(RunnerHookSchema).max(20).optional(),
      checkpointBot: RunnerCheckpointBotSchema.optional(),
      commitPolicy: RunnerCommitPolicySchema.optional(),
      checkpoint: z.literal(false).optional(),
      restoreCheckpoint: z
        .strictObject({
          sha: z.string().regex(/^[a-f0-9]{40}$/),
          branch: z
            .string()
            .max(255)
            .regex(/^paws\/[A-Za-z0-9][A-Za-z0-9._/-]*$/),
        })
        .optional(),
      closeoutChecks: z.literal("full").optional(),
      /** `notify`: `run_check` returns at once and the result arrives as the next prompt. */
      closeoutCheckResults: z.literal("notify").optional(),
      closeoutStopLimits: z
        .strictObject({
          refusals: z.number().int().min(1).max(10).optional(),
          unavailable: z.number().int().min(1).max(10).optional(),
        })
        .optional(),
      ...closeoutFields,
      suggestedFindings: z
        .array(
          z.strictObject({
            id: z.string().regex(/^F[0-9a-f]{6}$/),
            severity: z.string().min(1).max(8),
            location: z.string().max(1000),
            explanation: z.string().max(4000),
            reviewId: z.string().min(1).max(200),
          }),
        )
        .max(50)
        .optional(),
      reviewFindings: z
        .array(
          z.strictObject({
            reviewId: z.string().min(1).max(200),
            lines: z.array(z.string().min(1).max(4000)).min(1).max(21),
          }),
        )
        .max(20)
        .optional(),
      githubRead: z.literal(true).optional(),
      ciRerun: z.literal(true).optional(),
      remember: z.literal(true).optional(),
      recall: z.literal(true).optional(),
      tools: HostToolDefinitionsSchema.optional(),
      addRepositories: z.boolean().optional(),
      questionEndsTurn: z.literal(true).optional(),
      resumeSessionId: id.optional(),
      livePreview: RunnerLivePreviewSchema.optional(),
      /** The sealed session snapshot to unpack before the agent starts, when the run moved. */
      restoreSession: z
        .strictObject({
          generation: generation.min(1),
          agent: z.enum(["claude", "codex", "grok", "opencode"]),
          agentVersion: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/),
          sessionId: id,
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          sizeBytes: z.number().int().min(1).max(1_073_741_824),
        })
        .optional(),
    }),
    z.strictObject({
      ...common,
      type: z.literal("checks"),
      ...work,
      ...closeoutFields,
      closeoutRulesFirst: z.literal(true),
      rulecheckMode: z.enum(["shadow", "enforce"]),
      testRetries: z
        .array(
          z.strictObject({
            id: z.string().min(1).max(200),
            key: z.string().regex(/^[a-f0-9]{64}$/),
            attempt: z.number().int().positive(),
            files: z.array(z.string().min(1).max(1_000)).min(1).max(200),
          }),
        )
        .max(20)
        .optional(),
    }),
    z.strictObject({
      ...common,
      type: z.literal("review"),
      ...agentWork,
      fallback: z.literal(true).optional(),
      /**
       * Run the agent's own review command of `base..HEAD` in the checkout instead of an ACP
       * turn: `codex exec --output-schema` or Claude `/code-review`. HEAD is `repository.baseSha`.
       */
      reviewCommand: z
        .strictObject({
          base: z.string().regex(/^[a-f0-9]{40}$/),
          brief: z.string().min(1).max(REVIEW_BRIEF_LIMIT).optional(),
          earlier: z
            .array(
              z.strictObject({
                severity: z.enum(["P0", "P1", "P2", "P3"]),
                location: z.string().min(1).max(REVIEW_LOCATION_LIMIT),
                explanation: z.string().max(REVIEW_EXPLANATION_LIMIT),
                head: z.string().regex(/^[a-f0-9]{7,64}$/),
                status: z.enum(["open", "fixed"]),
              }),
            )
            .max(50)
            .optional(),
        })
        .optional(),
    }),
    z.strictObject({
      ...common,
      type: z.literal("task"),
      runId: id,
      itemId: id,
      generation,
      sessionId: id,
      sessionGeneration: generation,
      taskModeGeneration: generation,
      purpose: z.enum(["answer", "artifact", "plan"]),
      publishArtifacts: z.literal(true).optional(),
      tools: HostToolDefinitionsSchema.optional(),
      repository: RunnerRepositorySchema.optional(),
      profile: RunnerProfileSchema,
      prompt: agentWork.prompt,
      inputFiles: agentWork.inputFiles,
      promptContext: agentWork.promptContext,
      runtimes: work.runtimes,
      account: agentWork.account,
    }),
    z.strictObject({
      ...common,
      type: z.literal("helper"),
      sessionId: id,
      sessionGeneration: generation,
      purpose: z.enum([
        "classify",
        "select_repository",
        "finding_groups",
        "conversation",
        "slack_reply",
        "repository_summary",
        "probe_distill",
        "probe_write",
        "consult",
      ]),
      profile: RunnerProfileSchema,
      prompt: z.string().min(1).max(393_216),
      account: agentWork.account,
      tools: HostToolDefinitionsSchema.optional(),
      conversation: z.strictObject({ itemId: id, runId: id, resumeSessionId: id }).optional(),
      slack: RunnerSlackReplyScopeSchema.optional(),
      summary: z.strictObject({ repository: ownerRepository }).optional(),
      probe: z
        .strictObject({ repository: ownerRepository, path: RunnerProbePathSchema })
        .optional(),
      repositories: z
        .array(ownerRepository)
        .max(RUNNER_HELPER_REPOSITORIES)
        .refine((names) => new Set(names).size === names.length)
        .optional(),
    }),
    z.strictObject({
      ...common,
      type: z.literal("probe"),
      profile: RunnerProfileSchema,
      account: agentWork.account,
    }),
    z.strictObject({
      ...common,
      type: z.literal("login_check"),
      agent,
      account: agentWork.account,
    }),
    z.strictObject({ ...common, type: z.literal("cancel"), runId: id, generation }),
    z.strictObject({ ...common, type: z.literal("storage.report") }),
    z.strictObject({
      ...common,
      type: z.literal("storage.cleanup"),
      ...RunnerStorageCleanupFields,
    }),
    /** Stop the run's agent at a safe point and publish what another runner needs to continue. */
    z.strictObject({ ...common, type: z.literal("handover"), runId: id, generation }),
    /** Publish the run's worktree as a WIP commit now, without stopping its agent. */
    z.strictObject({ ...common, type: z.literal("checkpoint"), runId: id, generation }),
    z.strictObject({
      ...common,
      type: z.literal("rebase"),
      itemId: id,
      repository: z
        .strictObject({ owner, repo, remoteUrl: z.string().max(512) })
        .refine(
          (repository) =>
            repository.remoteUrl ===
            `https://github.com/${repository.owner}/${repository.repo}.git`,
        ),
      branch: RunnerRepositoryBranchSchema,
      head: sha,
      main: sha,
      bot: RunnerCheckpointBotSchema,
      title: oneLine(256).optional(),
    }),
    z.strictObject({
      ...common,
      type: z.literal("upgrade"),
      version: z
        .string()
        .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/)
        .max(128),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  ])
  .refine(
    (command) =>
      command.type !== "run" ||
      !command.commitPolicy ||
      !command.checkpointBot ||
      (command.commitPolicy.bot.appId === command.checkpointBot.appId &&
        command.commitPolicy.bot.id === command.checkpointBot.id &&
        command.commitPolicy.bot.login === command.checkpointBot.login),
  )
  .refine(
    (command) =>
      command.type !== "run" ||
      command.skillsInputId === undefined ||
      command.inputFiles?.[command.skillsInputId]?.mimeType === "application/vnd.paws.skills+json",
  )
  .refine(
    (command) =>
      !("inputFiles" in command) ||
      (command.inputFiles?.length ?? 0) <= 20 ||
      (command.type === "run" && command.skillsInputId !== undefined),
  )
  .refine(
    (command) =>
      command.type !== "run" ||
      !command.restoreSession ||
      (command.profile.agent === command.restoreSession.agent &&
        command.resumeSessionId === command.restoreSession.sessionId),
  )
  .refine(
    (command) =>
      command.type !== "review" ||
      !command.reviewCommand ||
      (command.profile.agent !== "grok" &&
        command.profile.agent !== "opencode" &&
        command.profile.model !== null &&
        command.reviewCommand.base !== command.repository.baseSha),
  )
  .refine((command) => command.expiresAt > command.issuedAt)
  .refine(
    (command) =>
      command.type !== "helper" ||
      command.expiresAt - command.issuedAt <= runnerHelperAcceptedLifetime(command.purpose),
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "slack_reply" ||
      command.purpose === "consult" ||
      probeHelper(command.purpose)
        ? Buffer.byteLength(command.prompt) <= RUNNER_SLACK_REPLY_ACCEPTED_PROMPT_BYTES
        : command.prompt.length <= 65_536),
    { path: ["prompt"], message: "prompt is too long" },
  )
  .refine(
    (command) =>
      command.type !== "helper" || command.purpose === "slack_reply" || command.tools === undefined,
    { path: ["tools"], message: "only slack_reply carries tools" },
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "conversation") === (command.conversation !== undefined),
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "slack_reply") === (command.slack !== undefined),
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "repository_summary") === (command.summary !== undefined),
    { path: ["summary"], message: "only repository_summary carries summary" },
  )
  .refine(
    (command) =>
      command.type !== "helper" || !probeHelper(command.purpose) || command.account !== undefined,
    { path: ["account"], message: "probe helpers run under an agent account" },
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "probe_write") === (command.probe !== undefined),
    { path: ["probe"], message: "only probe_write carries probe" },
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      command.purpose === "slack_reply" ||
      command.purpose === "consult" ||
      command.repositories === undefined,
    { path: ["repositories"], message: "only slack_reply and consult carry repositories" },
  );

type HelperPurpose =
  | "classify"
  | "select_repository"
  | "finding_groups"
  | "conversation"
  | "slack_reply"
  | "repository_summary"
  | "probe_distill"
  | "probe_write"
  | "consult";

const probeHelper = (purpose: HelperPurpose) =>
  purpose === "probe_distill" || purpose === "probe_write";

export function runnerHelperLifetime(purpose: HelperPurpose): number {
  if (purpose === "conversation") return RUNNER_CONVERSATION_MS;
  if (purpose === "slack_reply") return RUNNER_SLACK_REPLY_MS;
  if (purpose === "repository_summary") return 120_000;
  if (probeHelper(purpose) || purpose === "consult") return 900_000;
  return purpose === "finding_groups" ? 600_000 : 60_000;
}

export function runnerHelperAcceptedLifetime(purpose: HelperPurpose): number {
  return purpose === "slack_reply" ? RUNNER_SLACK_REPLY_ACCEPTED_MS : runnerHelperLifetime(purpose);
}

export const RUNNER_CONVERSATION_MS = 900_000;
export const RUNNER_SLACK_REPLY_MS = 600_000;
export const RUNNER_SLACK_REPLY_PROMPT_BYTES = 393_216;
export const RUNNER_SLACK_REPLY_ACCEPTED_MS = 600_000;
export const RUNNER_SLACK_REPLY_ACCEPTED_PROMPT_BYTES = 393_216;

export const SignedRunnerCommandSchema = z.strictObject({
  keyId: id,
  payload: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(524_288),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  credential: RunnerAgentCredentialSchema.optional(),
});

export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

export function isLeasedRunnerCommand(
  command: Pick<RunnerCommand, "type">,
): command is Extract<RunnerCommand, { type: "run" | "review" | "task" | "checks" }> {
  return ["run", "review", "task", "checks"].includes(command.type);
}
export type RunnerRepository = z.infer<typeof RunnerRepositorySchema>;
export type RunnerProfile = z.infer<typeof RunnerProfileSchema>;
export type RunnerSlackReplyScope = z.infer<typeof RunnerSlackReplyScopeSchema>;
export type RunnerHook = z.infer<typeof RunnerHookSchema>;
export type RunnerRuntime = z.infer<typeof RunnerRuntimeSchema>;
export type RunnerInstalledRuntime = z.infer<typeof RunnerInstalledRuntimeSchema>;
export type SignedRunnerCommand = z.infer<typeof SignedRunnerCommandSchema>;
export type RunnerRepositoryCommand = Extract<RunnerCommand, { type: "rebase" }>;
export type RunnerRepositoryCommandResult = z.infer<typeof RunnerRepositoryCommandResultSchema>;

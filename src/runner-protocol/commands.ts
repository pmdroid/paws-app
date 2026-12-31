import { RUNNER_ARTIFACT_LIMITS } from "./artifacts";
import { z } from "zod";
import { RunnerAgentIdSchema } from "./agents";
import { ProviderLaunchRefSchema, RunnerAccountSchema } from "./accounts";
import { RUN_SECRET_MIME, RunnerInputFilesSchema, RunnerPromptContextSchema } from "./inputs";
import { HostToolDefinitionsSchema } from "./host-tools";
import { RunnerLivePreviewSchema } from "./preview";
import { RunnerBrowserSchema } from "./browser";
import { RunnerProbePathSchema } from "./probes";
import { RunnerStorageCleanupFields } from "./storage";

export const RUNNER_LEASE_MS = 60_000;
export const RUNNER_LEASE_GRACE_MS = 5 * 60_000;
export const RUNNER_LIVE_GRACE_MS = 30_000;
export const RUNNER_OFFLINE_BUDGET_MS = 30 * 60_000;
export const RUNNER_HANDOVER_LIMIT_MS = 120_000;
export const RUNNER_HANDOVER_FAILURES = ["commit", "snapshot", "publication"] as const;
export type RunnerHandoverFailure = (typeof RUNNER_HANDOVER_FAILURES)[number];
export const RUNNER_CHECKPOINT_LIMIT_MS = 90_000;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const agent = RunnerAgentIdSchema;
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
export const RunnerRepositoryIdSchema = z.union([
  RunnerRepositoryNameSchema,
  z.string().regex(/^local:[0-9A-HJKMNP-TV-Z]{26}$/),
]);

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

const sha = z.string().regex(/^[a-f0-9]{40}$/);

export const RunnerRepositorySchema = z.strictObject({
  id: RunnerRepositoryIdSchema,
  checkoutExclusions: RunnerCheckoutExclusionsSchema.optional(),
  baseSha: sha,
  mainSha: sha.optional(),
});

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

const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\0\r\n]/.test(value));

// Why: Not z.email(), because it refuses the "[bot]" in a GitHub App's address.
const commitEmail = z
  .string()
  .max(256)
  .regex(/^[^\s<>@\p{Cc}]+@[^\s<>@\p{Cc}]+$/u);

export const RunnerCommitBotSchema = z.strictObject({
  login: z.string().min(1).max(128),
  name: oneLine(256),
  email: commitEmail,
});

export const RunnerCommitPolicySchema = z.strictObject({
  bot: RunnerCommitBotSchema,
  credit: RunnerCommitBotSchema.nullable(),
});

export const RunnerProfileSchema = z.strictObject({
  agent,
  model: z.string().trim().min(1).max(256).nullable(),
  effort: z.string().trim().min(1).max(64).optional(),
  fast: z.boolean().optional(),
});

export const PullRequestLabelsSchema = z
  .array(oneLine(50))
  .max(10)
  .transform((labels) => [...new Set(labels)]);

export const RunnerRuntimeSchema = z.strictObject({
  tool: z
    .string()
    .max(256)
    .regex(/^(?:[a-z][a-z0-9-]{0,31}:)?[A-Za-z0-9@][A-Za-z0-9@._/+-]{0,199}$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/),
});

export const RunnerRuntimesSchema = z.array(RunnerRuntimeSchema).max(32);

export const RunnerInstalledRuntimeSchema = z.object({
  ...RunnerRuntimeSchema.shape,
  status: z.enum(["installed", "failed"]),
  error: z.string().min(1).max(500).optional(),
});

export const RunnerInstalledRuntimesSchema = z.array(RunnerInstalledRuntimeSchema).max(64);

export const LOOK_MINUTES = { least: 5, most: 60 };
const LOOK_MARGIN_MS = 300_000;

const RunnerLookSchema = z.strictObject({
  repository: ownerRepository,
  commit: sha,
  minutes: z.number().int().min(LOOK_MINUTES.least).max(LOOK_MINUTES.most),
  /* Why: The JSON Schema of the answer's form. */
  answer: HostToolDefinitionsSchema.element.shape.inputSchema.refine(
    (schema) => Buffer.byteLength(JSON.stringify(schema)) <= 16_384,
  ),
  runtimes: RunnerRuntimesSchema.optional(),
});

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

const work = {
  runId: id,
  itemId: id,
  generation,
  repository: RunnerRepositorySchema,
  runtimes: RunnerRuntimesSchema.optional(),
  languages: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
        version: z.string().max(64),
        roots: z.array(z.string().max(512)).min(1).max(128),
      }),
    )
    .max(32)
    .optional(),
};

export const RunnerSecretsSchema = z.strictObject({
  fileId: z.number().int().min(0).max(21),
  targets: z.record(
    z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/),
    z.array(z.enum(["agent", "checks", "preview"])).min(1),
  ),
});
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
      profile: z
        .string()
        .max(100)
        .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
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

const RunnerRebaseFields = {
  type: z.literal("rebase"),
  itemId: id,
  repository: RunnerRepositoryIdSchema,
  branch: RunnerRepositoryBranchSchema,
  head: sha,
  main: sha,
  bot: RunnerCommitBotSchema,
  title: oneLine(256).optional(),
};

export const RUNNER_TOOL_LIMITS = {
  toolBytes: 200 * 1024 * 1024,
  outputBytes: RUNNER_ARTIFACT_LIMITS.file,
  seconds: 600,
} as const;

/* Security: One executable, bound to its checksum. The runner starts it by path with these arguments and never through a shell. */
const toolFile = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{1,100}$/)
  .refine((value) => value !== "." && value !== "..");
const toolDownload = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(2048),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  archiveMember: toolFile.optional(),
});

export const RunnerToolSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  url: z.url({ protocol: /^https$/ }).max(2048),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  args: z
    .array(
      z
        .string()
        .max(4096)
        .refine((value) => !value.includes("\0")),
    )
    .max(64),
  timeoutSeconds: z.number().int().min(1).max(RUNNER_TOOL_LIMITS.seconds),
  stage: z
    .strictObject({
      downloads: z.strictObject({ x64: toolDownload, arm64: toolDownload }),
      on: z.enum(["base", "head"]),
      trustedFiles: z
        .array(z.strictObject({ path: toolFile, content: z.string().max(65536) }))
        .max(8)
        .optional(),
      discardStderr: z.boolean().optional(),
      outputJsonFields: z
        .array(
          z.strictObject({
            name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
            type: z.enum(["string", "integer"]),
          }),
        )
        .min(1)
        .max(16)
        .refine((fields) => new Set(fields.map(({ name }) => name)).size === fields.length)
        .optional(),
      httpsHosts: z
        .array(
          z
            .string()
            .max(253)
            .regex(
              /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
            ),
        )
        .max(8)
        .optional(),
      requiresFullHistory: z.boolean().optional(),
      refuseCandidateFiles: z.array(toolFile).max(16).optional(),
    })
    .optional(),
});
export type RunnerTool = z.infer<typeof RunnerToolSchema>;

export const RunnerCommandSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      ...common,
      type: z.literal("run"),
      ...agentWork,
      provider: ProviderLaunchRefSchema.optional(),
      skillsInputId: z.number().int().min(0).max(20).optional(),
      checkpointBot: RunnerCommitBotSchema.optional(),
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
      secrets: RunnerSecretsSchema.optional(),
      livePreview: RunnerLivePreviewSchema.optional(),
      restoreSession: z
        .strictObject({
          generation: generation.min(1),
          agent: RunnerAgentIdSchema,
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
      secrets: RunnerSecretsSchema.optional(),
      inputFiles: RunnerInputFilesSchema.optional(),
      ...work,
      // Why: With a tool, the command runs only that tool on the commit and no Closeout.
      tool: RunnerToolSchema.optional(),
      browser: RunnerBrowserSchema.optional(),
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
      tools: HostToolDefinitionsSchema.optional(),
      ...agentWork,
      reviewCommand: z
        .strictObject({
          base: z.string().regex(/^[a-f0-9]{40}$/),
          brief: z.string().min(1).max(REVIEW_BRIEF_LIMIT).optional(),
          acceptance: z
            .strictObject({
              hash: z.string().regex(/^[0-9a-f]{64}$/),
              scenarios: z
                .array(
                  z.strictObject({
                    id: z.string().regex(/^scenario-[1-9][0-9]?$/),
                    text: z.string().min(1).max(4096),
                  }),
                )
                .max(20),
            })
            .optional(),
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
      type: z.literal("helper"),
      sessionId: id.optional(),
      sessionGeneration: generation.optional(),
      purpose: z.enum([
        "classify",
        "select_repository",
        "conversation",
        "probe_distill",
        "probe_write",
        "consult",
        "look",
      ]),
      profile: RunnerProfileSchema,
      prompt: z.string().min(1).max(393_216),
      account: agentWork.account,
      conversation: z.strictObject({ itemId: id, runId: id, resumeSessionId: id }).optional(),
      probe: z
        .strictObject({ repository: ownerRepository, path: RunnerProbePathSchema })
        .optional(),
      repositories: z
        .array(ownerRepository)
        .max(RUNNER_HELPER_REPOSITORIES)
        .refine((names) => new Set(names).size === names.length)
        .optional(),
      look: RunnerLookSchema.optional(),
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
    z.strictObject({ ...common, type: z.literal("handover"), runId: id, generation }),
    z.strictObject({ ...common, type: z.literal("checkpoint"), runId: id, generation }),
    z.strictObject({
      ...common,
      ...RunnerRebaseFields,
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
  .refine((command) => {
    if (!("account" in command) || !command.account?.route) return true;
    const route = command.account.route;
    if (command.type !== "run" && command.type !== "review" && command.type !== "helper")
      return false;
    if (command.type === "helper" && !isLook(command)) return false;
    if (
      command.profile.agent !== route.agent ||
      command.profile.model !== route.model ||
      command.profile.effort
    )
      return false;
    return command.type !== "run" || !command.provider;
  })
  .refine(
    (command) =>
      command.type !== "run" ||
      !command.provider ||
      (command.profile.agent === command.provider.providerId &&
        command.account &&
        !command.restoreSession),
  )
  .refine(
    (command) =>
      command.type !== "run" ||
      !command.commitPolicy ||
      !command.checkpointBot ||
      (command.commitPolicy.bot.login === command.checkpointBot.login &&
        command.commitPolicy.bot.name === command.checkpointBot.name &&
        command.commitPolicy.bot.email === command.checkpointBot.email),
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
      (command.type === "run" &&
        (command.inputFiles?.length ?? 0) <=
          20 + Number(command.skillsInputId !== undefined) + Number(!!command.secrets)),
  )
  .refine((command) => {
    if (!("inputFiles" in command)) return !("secrets" in command && command.secrets);
    const secret = "secrets" in command ? command.secrets : undefined;
    const files = command.inputFiles ?? [];
    const matches = files.filter((f) => f.mimeType === RUN_SECRET_MIME);
    if (!secret) return !matches.length && (command.type !== "checks" || !files.length);
    return (
      Object.keys(secret.targets).length > 0 &&
      matches.length === 1 &&
      matches[0]!.id === secret.fileId &&
      (command.type !== "checks" || files.length === 1) &&
      Object.values(secret.targets).every((ts) =>
        ts.every((t) => (command.type === "checks" ? t === "checks" : t !== "checks")),
      )
    );
  })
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
      (command.profile.model !== null && command.reviewCommand.base !== command.repository.baseSha),
  )
  .refine(
    (command) =>
      command.type !== "checks" ||
      !command.browser ||
      (!command.tool &&
        command.browser.head ===
          (command.browser.on === "base"
            ? (command.repository.mainSha ?? command.repository.baseSha)
            : command.repository.baseSha)),
  )
  .refine((command) => command.expiresAt > command.issuedAt)
  .refine(
    (command) =>
      command.type !== "helper" ||
      command.expiresAt - command.issuedAt <= runnerHelperLifetime(command.purpose),
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "consult" || isLook(command) || probeHelper(command.purpose)
        ? Buffer.byteLength(command.prompt) <= RUNNER_LONG_HELPER_PROMPT_BYTES
        : command.prompt.length <= 65_536),
    { path: ["prompt"], message: "prompt is too long" },
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      (command.purpose === "conversation") === (command.conversation !== undefined),
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      !(isLook(command) || probeHelper(command.purpose)) ||
      command.account !== undefined,
    { path: ["account"], message: "probe and look helpers run under an agent account" },
  )
  .refine(
    (command) => command.type !== "helper" || isLook(command) === (command.look !== undefined),
    { path: ["look"], message: "only look carries look" },
  )
  .refine(
    (command) =>
      command.type !== "helper" ||
      [command.sessionId, command.sessionGeneration].every(
        (value) => (value === undefined) === isLook(command),
      ),
    { path: ["sessionId"], message: "every helper but look belongs to a session" },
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
      command.purpose === "consult" ||
      command.repositories === undefined,
    { path: ["repositories"], message: "only consult carries repositories" },
  );

type HelperPurpose =
  | "classify"
  | "select_repository"
  | "conversation"
  | "probe_distill"
  | "probe_write"
  | "consult"
  | "look";

const isLook = (command: { type: string; purpose?: string }) =>
  command.type === "helper" && command.purpose === "look";

const probeHelper = (purpose: HelperPurpose) =>
  purpose === "probe_distill" || purpose === "probe_write";

export function runnerHelperLifetime(purpose: HelperPurpose): number {
  if (purpose === "conversation") return RUNNER_CONVERSATION_MS;
  if (purpose === "look") return runnerLookLifetime(LOOK_MINUTES.most);
  if (probeHelper(purpose) || purpose === "consult") return 900_000;
  return 60_000;
}

export const RUNNER_CONVERSATION_MS = 900_000;
/* Why: The minutes are the agent's own. The checkout before and the answer after it need some more. */
export const runnerLookLifetime = (minutes: number) => minutes * 60_000 + LOOK_MARGIN_MS;
export const RUNNER_LONG_HELPER_PROMPT_BYTES = 393_216;

export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

export function isLeasedRunnerCommand(
  command: Pick<RunnerCommand, "type">,
): command is Extract<RunnerCommand, { type: "run" | "review" | "checks" }> {
  return ["run", "review", "checks"].includes(command.type);
}
export type RunnerLook = z.infer<typeof RunnerLookSchema>;
export type RunnerProfile = z.infer<typeof RunnerProfileSchema>;
export type RunnerRuntime = z.infer<typeof RunnerRuntimeSchema>;
export type RunnerInstalledRuntime = z.infer<typeof RunnerInstalledRuntimeSchema>;
export type RunnerRepositoryCommand = Extract<RunnerCommand, { type: "rebase" }>;
export type RunnerRepositoryCommandResult = z.infer<typeof RunnerRepositoryCommandResultSchema>;

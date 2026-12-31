import { resolve, sep } from "node:path";
import { checkStage } from "./check-extension";
import { compareStageScreenshots } from "./stage-image";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import {
  approvalFiles,
  ApprovalRefused,
  parseApproval,
  parseFindings,
  reviewIndependenceFailure,
  type CandidateIdentity,
  type CloseoutCommandPort,
  type LoggedCommandRequest,
} from "../closeout-spec";
import type { EvidenceStore } from "../evidence";
import {
  createPluginRegistry,
  type JsonValue,
  type CandidateSide,
  type AgentEvidence,
  type FileChange,
  type ReviewOutcome,
  type StageTool,
  type ToolRequest,
  type ToolResult,
  type VisitPagesRequest,
  type PageObservation,
  type ObservationHandle,
  type CheckExtension,
  type StageNeed,
  type StagePlugin,
  type VerifyContext,
  type VerifyInput,
  type VerifyVerdict,
} from "../plugins";

type Attempt = Omit<VerifyInput, "config">;

// Security: A checkout reviewer has access to the candidate source. Require an isolated host instead.
export type StageHost = {
  signal: AbortSignal;
  /* Why: The check's name in the Closeout file, which may differ from the plugin's. */
  checkId?: string;
  assertCurrent(): Promise<void>;
  candidate?: {
    commands: CloseoutCommandPort;
    launch: Omit<LoggedCommandRequest, "expectedHead" | "signal" | "onOutput" | "itemId">;
    close(): Promise<void>;
  };
  isolatedVerifier?: {
    implementer: CandidateIdentity;
    differentModel: boolean;
    // Security: The host must keep this workspace isolated from the checkout and credentials.
    workspace: string;
    pawsRoot: string;
    prompt: string;
    profile: NonNullable<RunAgentOptions["profile"]>;
    timeoutMs: number;
    run(options: RunAgentOptions): Promise<RunAgentResult>;
  };
  tools?: {
    run(tool: StageTool, request: ToolRequest): Promise<ToolResult>;
  };
  pages?: {
    launch(on: CandidateSide): Promise<ObservationHandle>;
    visit(request: VisitPagesRequest): Promise<readonly PageObservation[]>;
    close(): Promise<void>;
  };
  evidence?: Pick<EvidenceStore, "save">;
  reportProgress?(note: string): Promise<void>;
  agentEvidence?(checkId: string): Promise<AgentEvidence>;
  changes?(): Promise<readonly FileChange[]>;
  reviews?(): Promise<readonly ReviewOutcome[]>;
};

// Security: Spreading a work item could leak private fields into the plugin.
function stageInput(input: Attempt, config: JsonValue): VerifyInput {
  const { source, issueId, identifier, title, description, acceptanceCriteria } = input.brief;
  return {
    itemId: input.itemId,
    brief: { source, issueId, identifier, title, description, acceptanceCriteria },
    repository: input.repository,
    branch: input.branch,
    base: input.base,
    head: input.head,
    policyDigest: input.policyDigest,
    scenarioDigest: input.scenarioDigest,
    config: structuredClone(config),
    attemptId: input.attemptId,
    round: input.round,
    ...(input.handoff === undefined ? {} : { handoff: input.handoff }),
    ...(input.answer
      ? { answer: { questionId: input.answer.questionId, text: input.answer.text } }
      : {}),
  };
}

async function verify(
  turn: NonNullable<StageHost["isolatedVerifier"]>,
  input: Attempt,
  signal: AbortSignal,
) {
  let reply = "";
  const result = await turn.run({
    role: "reviewer",
    itemId: input.itemId,
    runId: input.attemptId,
    profile: turn.profile,
    prompt: turn.prompt,
    worktreePath: turn.workspace,
    pawsRoot: turn.pawsRoot,
    signal,
    timeoutMs: turn.timeoutMs,
    readOnly: true,
    checkpoint: false,
    sandbox: {},
    env: {},
    captureReply: true,
    onEvent(event) {
      if (
        event.type === "session_update" &&
        event.update.sessionUpdate === "agent_message_chunk" &&
        event.update.content.type === "text"
      )
        reply += event.update.content.text;
    },
  });
  if (
    result.cancelled ||
    result.timedOut ||
    !result.agentExited ||
    result.authRequired ||
    result.stopReason !== "end_turn" ||
    result.role !== "reviewer"
  ) {
    throw new Error("Verifier turn did not complete");
  }
  const producer = result.identity;
  if (
    !producer ||
    reviewIndependenceFailure(
      { differentSession: true, differentModel: turn.differentModel },
      turn.implementer,
      { session: producer.session, model: producer.model, provider: producer.provider },
    )
  ) {
    throw new Error("Verifier is not independent of the implementer");
  }
  const parsed = parseFindings(reply);
  if (!parsed.ok) throw new Error("Invalid verifier findings");
  return { findings: parsed.findings };
}

/* Why: A stage gets no signal, so one that never answers must not keep a cancelled check open. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function installStage<N extends StageNeed>(
  installed: StagePlugin<N> | CheckExtension,
  config: JsonValue = {},
) {
  const plugin = checkStage(installed as StagePlugin<StageNeed> | CheckExtension);
  if (plugin.phase !== "verify" && plugin.phase !== "work") throw new Error("Invalid stage phase");
  const registry = createPluginRegistry([{ definition: plugin.definition, config }]);
  const definition = registry.resolveInstalled("stage", plugin.definition.name)!;
  const needs = definition.needs;
  const pinned = structuredClone(config);
  return async (input: Attempt, host: StageHost): Promise<VerifyVerdict> => {
    if (needs.includes("runIndependentVerifier") && host.isolatedVerifier && host.candidate) {
      const workspace = resolve(host.isolatedVerifier.workspace) + sep;
      const checkout = resolve(host.candidate.launch.cwd) + sep;
      if (workspace.startsWith(checkout) || checkout.startsWith(workspace))
        throw new Error("Verifier workspace must be separate from the checkout");
    }
    let started = false;
    let verified = false;
    const observations = new Set<ObservationHandle>();
    let visits = 0;
    const tools = new Map(
      (definition.tools ?? []).map((tool) => [tool.name, structuredClone(tool)]),
    );
    let handle: ObservationHandle | undefined;
    const saved = new Set<string>();
    const capabilities: Partial<VerifyContext> = {
      compareScreenshots: compareStageScreenshots,
      async launchTrustedCandidate(on = "head") {
        if (on !== "head" && on !== "base") throw new Error("Unknown candidate side");
        if (host.pages) {
          if (needs.includes("runIndependentVerifier"))
            throw new Error("Page and independent verifier hosts cannot be combined");
          if (observations.size >= 2) throw new Error("Candidate launch limit exceeded");
          const opened = await host.pages.launch(on);
          observations.add(opened);
          return opened;
        }
        if (on !== "head") throw new Error("Base launch unavailable");
        if (started) throw new Error("Candidate launch already requested");
        started = true;
        const candidate = host.candidate!;
        const result = await candidate.commands.runLogged({
          ...candidate.launch,
          itemId: input.itemId,
          expectedHead: input.head,
          signal: host.signal,
        });
        if (result.exitCode !== 0 || result.timedOut || result.headMoved || result.dirty)
          throw new Error("Candidate failed to launch");
        handle = Object.freeze({}) as ObservationHandle;
        return handle;
      },
      async runTool(request) {
        const tool = tools.get(request.tool);
        if (!tool) throw new Error("Undeclared stage tool");
        if (
          (request.on !== "head" && request.on !== "base") ||
          !Array.isArray(request.args) ||
          request.args.length > 64 ||
          request.args.some(
            (arg) => typeof arg !== "string" || arg.length > 4096 || arg.includes("\0"),
          )
        )
          throw new Error("Invalid tool request");
        return host.tools!.run(tool, request);
      },
      async visitPages(request) {
        if (!observations.has(request.handle)) throw new Error("Invalid observation handle");
        if (
          !Array.isArray(request.paths) ||
          request.paths.length === 0 ||
          request.paths.length > 20 ||
          (visits += request.paths.length) > 160 ||
          request.paths.some(
            (path) =>
              typeof path !== "string" ||
              !path.startsWith("/") ||
              path.startsWith("//") ||
              path.includes("\\") ||
              path.length > 2048 ||
              [...path].some((character) => character.charCodeAt(0) <= 32),
          ) ||
          typeof request.script !== "string" ||
          Buffer.byteLength(request.script) > 1024 * 1024 ||
          ![request.viewport.width, request.viewport.height].every(
            (n) => Number.isInteger(n) && n >= 1 && n <= 4096,
          )
        )
          throw new Error("Page visit exceeds its limits");
        return host.pages!.visit(request);
      },
      async runIndependentVerifier(given) {
        if (!handle || given !== handle || verified) throw new Error("Invalid observation handle");
        verified = true;
        return verify(host.isolatedVerifier!, input, host.signal);
      },
      async storeEvidence({ displayName, source }) {
        const { id, sha256 } = await host.evidence!.save({
          itemId: input.itemId,
          runId: input.attemptId,
          checkId: definition.name,
          attempt: input.round,
          headCommit: input.head,
          displayName,
          ...(source.type.startsWith("application/json") ? { json: true } : {}),
          source,
        });
        saved.add(id + ":" + sha256);
        return { id, sha256 };
      },
      async reportProgress(note) {
        await host.reportProgress!(note);
      },
      async readAgentEvidence(checkId) {
        if (typeof checkId !== "string" || !checkId || checkId.length > 200)
          throw new Error("Invalid evidence check");
        const found = await host.agentEvidence!(checkId);
        if (found.state === "ready")
          for (const { id, sha256 } of found.files) saved.add(id + ":" + sha256);
        return structuredClone(found);
      },
      readChanges: async () => structuredClone(await host.changes!()),
      readReviews: async () => structuredClone(await host.reviews!()),
    };
    if (!host.candidate && !host.pages) delete capabilities.launchTrustedCandidate;
    if (!host.tools) delete capabilities.runTool;
    if (!host.pages) delete capabilities.visitPages;
    if (!host.isolatedVerifier || !needs.includes("launchTrustedCandidate"))
      delete capabilities.runIndependentVerifier;
    if (!host.evidence) delete capabilities.storeEvidence;
    if (!host.reportProgress) delete capabilities.reportProgress;
    if (!host.agentEvidence) delete capabilities.readAgentEvidence;
    if (!host.changes) delete capabilities.readChanges;
    if (!host.reviews) delete capabilities.readReviews;
    try {
      const turn = { signal: host.signal, checkId: host.checkId ?? definition.name };
      return await withStageContext<StageNeed>(
        definition,
        host,
        capabilities,
        (context) =>
          untilStopped(plugin.run(stageInput(input, pinned), context, turn), host.signal),
        saved,
      );
    } finally {
      if (host.pages) await host.pages.close();
      if (started) await host.candidate!.close();
    }
  };
}

export async function withStageContext<N extends StageNeed>(
  definition: { name: string; needs: readonly string[] },
  host: { signal: AbortSignal; assertCurrent?(): Promise<void> },
  capabilities: Partial<VerifyContext>,
  run: (context: Pick<VerifyContext, N>) => Promise<VerifyVerdict>,
  saved: ReadonlySet<string> = new Set(),
) {
  const { needs } = definition;
  let active = true;
  const current = async () => {
    if (!active) throw new Error("Stage invocation ended");
    host.signal.throwIfAborted();
    await host.assertCurrent?.();
    host.signal.throwIfAborted();
    if (!active) throw new Error("Stage invocation ended");
  };
  let failure: { error: unknown } | undefined;
  type Capability = (...args: never[]) => Promise<unknown>;
  const context: Record<string, Capability> = Object.create(null);
  for (const need of needs) {
    if (!Object.hasOwn(capabilities, need) || !capabilities[need as StageNeed])
      throw new Error(`Stage ${definition.name} cannot use ${need}`);
    const fn: Capability = capabilities[need as StageNeed]!;
    context[need] = async (...args: never[]) => {
      try {
        await current();
        const value = await fn(...args);
        await current();
        return value;
      } catch (error) {
        failure = { error };
        // Security: The original cause can disclose credentials to the stage.
        return Promise.reject(new Error(`Stage capability ${need} failed`));
      }
    };
  }
  try {
    await current();
    const verdict = await run(Object.freeze(context) as Pick<VerifyContext, N>).catch((error) => {
      throw failure?.error ?? error;
    });
    if (failure) throw failure.error;
    await current();
    if (verdict.kind === "needs_approval") {
      const approval = parseApproval(verdict);
      for (const entry of approval.show)
        if (approvalFiles([entry]).some((ref) => !saved.has(ref.id + ":" + ref.sha256)))
          throw new ApprovalRefused(`"${entry.title}" shows a file that this run didn't save`);
      return { kind: "needs_approval" as const, ...approval };
    }
    if (
      "evidence" in verdict &&
      verdict.evidence.some((ref) => !saved.has(ref.id + ":" + ref.sha256))
    )
      throw new Error("Unrecognized stage evidence");
    return verdict;
  } finally {
    active = false;
  }
}

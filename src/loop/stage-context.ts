import { resolve, sep } from "node:path";
import { compareStageScreenshots } from "./stage-image";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import {
  parseFindings,
  type CandidateIdentity,
  type CloseoutCommandPort,
  type LoggedCommandRequest,
} from "../closeout-spec";
import type { EvidenceStore } from "../evidence";
import {
  createPluginRegistry,
  type JsonValue,
  type ObservationHandle,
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
  evidence?: Pick<EvidenceStore, "save">;
  reportProgress?(note: string): Promise<void>;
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
  const different = (a: string, b: string) =>
    a.trim() !== "" && b.trim() !== "" && a.trim() !== b.trim();
  if (
    !producer ||
    !different(producer.session, turn.implementer.session) ||
    (turn.differentModel && !different(producer.model, turn.implementer.model))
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

export function installStage<N extends StageNeed>(plugin: StagePlugin<N>, config: JsonValue = {}) {
  if (plugin.phase !== "verify" && plugin.phase !== "work") throw new Error("Invalid stage phase");
  const registry = createPluginRegistry([{ definition: plugin.definition, config }]);
  const definition = registry.resolveInstalled("stage", plugin.definition.name)!;
  const needs = definition.needs;
  const pinned = structuredClone(config);
  const run = plugin.run.bind(plugin);
  return async (input: Attempt, host: StageHost): Promise<VerifyVerdict> => {
    if (needs.includes("runIndependentVerifier") && host.isolatedVerifier && host.candidate) {
      const workspace = resolve(host.isolatedVerifier.workspace) + sep;
      const checkout = resolve(host.candidate.launch.cwd) + sep;
      if (workspace.startsWith(checkout) || checkout.startsWith(workspace))
        throw new Error("Verifier workspace must be separate from the checkout");
    }
    let started = false;
    let verified = false;
    let handle: ObservationHandle | undefined;
    const saved = new Set<string>();
    const capabilities: Partial<VerifyContext> = {
      compareScreenshots: compareStageScreenshots,
      async launchTrustedCandidate() {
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
          source,
        });
        saved.add(id + ":" + sha256);
        return { id, sha256 };
      },
      async reportProgress(note) {
        await host.reportProgress!(note);
      },
    };
    if (!host.candidate) delete capabilities.launchTrustedCandidate;
    if (!host.isolatedVerifier || !needs.includes("launchTrustedCandidate"))
      delete capabilities.runIndependentVerifier;
    if (!host.evidence) delete capabilities.storeEvidence;
    if (!host.reportProgress) delete capabilities.reportProgress;
    try {
      return await withStageContext<N>(
        definition,
        host,
        capabilities,
        (context) => untilStopped(run(stageInput(input, pinned), context), host.signal),
        saved,
      );
    } finally {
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

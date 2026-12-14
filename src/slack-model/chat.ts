import {
  generateText,
  isStepCount,
  jsonSchema,
  tool,
  type LanguageModelUsage,
  type StopCondition,
  type ToolSet,
  ToolChoiceViolationError,
} from "ai";
import { openSecret } from "../credentials";
import {
  finishSlackModelUsageSteps,
  insertSlackModelUsageSteps,
  slackModelKeySteps,
  slackModelUsageWindowSteps,
  type Db,
  type SlackModelUsageFinish,
} from "../db";
import { estimateContextTokens } from "../project-context";
import { HOST_TOOL_LIMITS, type HostToolDefinitions } from "../runner-protocol";
import type { ModelFetch } from "./providers";
import {
  SLACK_CHAT_BASE_INSTRUCTIONS,
  slackChatModelMessages,
  validateSlackChatAnswer,
  type SlackChatModelNote,
  type SlackChatQuestion,
  type SlackChatRecord,
} from "./records";
import { sealName, type SlackModelSettings } from "./store";
import {
  guardedFetch,
  languageModel,
  providerOptions,
  type ProviderPolicy,
  type TransportFailure,
  type TransportState,
} from "./transport";

export type SlackChatToolAnswer = { text: string; isError?: boolean; sources?: readonly string[] };

export type SlackChatTools = {
  definitions: HostToolDefinitions;
  call(
    name: string,
    args: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal },
  ): Promise<SlackChatToolAnswer>;
};

export type SlackChatRequest = {
  workspaceId: string;
  requestId: string;
  attempt: number;
  question: SlackChatQuestion;
  history: readonly SlackChatRecord[];
  notes?: readonly SlackChatModelNote[];
  instructions?: string;
  tools?: SlackChatTools;
  signal?: AbortSignal;
};

export type SlackChatFailure =
  | "not_routed"
  | "missing_key"
  | "duplicate"
  | "request_limit"
  | "daily_token_limit"
  | "input_too_large"
  | "cancelled"
  | "revoked"
  | "timeout"
  | "token_limit"
  | "tool_exhausted"
  | "no_text"
  | "invalid_output"
  | TransportFailure;

export type SlackChatUsage = {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  latencyMs: number;
};

export type SlackChatOutcome =
  | {
      status: "answered";
      requestId: string;
      attempt: number;
      model: string;
      text: string;
      answer: string;
      notes: unknown[] | null;
      followUp: Record<string, unknown> | null;
      sources: string[];
      usage: SlackChatUsage;
    }
  | {
      status: "failed";
      requestId: string;
      attempt: number;
      failure: SlackChatFailure;
      retryable: boolean;
      usage: SlackChatUsage | null;
    };

export type SlackChat = { answer(request: SlackChatRequest): Promise<SlackChatOutcome> };

export type SlackChatOptions = {
  db: Db;
  secretsDir: string;
  settings: Pick<SlackModelSettings, "route">;
  fetch?: ModelFetch;
  now?: () => number;
};

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const RETRYABLE: ReadonlySet<SlackChatFailure> = new Set(["rate_limited", "provider_error"]);

const emptyUsage = (): SlackChatUsage => ({
  steps: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  latencyMs: 0,
});

function addUsage(total: SlackChatUsage, step: LanguageModelUsage) {
  const input = step.inputTokens ?? 0;
  const output = step.outputTokens ?? 0;
  total.steps++;
  total.inputTokens += input;
  total.outputTokens += output;
  total.cachedInputTokens += step.inputTokenDetails?.cacheReadTokens ?? 0;
  total.reasoningTokens += step.outputTokenDetails?.reasoningTokens ?? 0;
  total.totalTokens += step.totalTokens ?? input + output;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function clipBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  return `${Buffer.from(text).subarray(0, limit).toString("utf8").replace(/�$/, "")}…`;
}

export function openSlackChat(options: SlackChatOptions): SlackChat {
  const { db, secretsDir, settings } = options;
  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init));

  return {
    async answer(request) {
      const { workspaceId, requestId, attempt } = request;
      const failed = (
        failure: SlackChatFailure,
        usage: SlackChatUsage | null = null,
      ): SlackChatOutcome => ({
        status: "failed",
        requestId,
        attempt,
        failure,
        retryable: RETRYABLE.has(failure) && (usage?.toolCalls ?? 0) === 0,
        usage,
      });
      if (request.signal?.aborted) return failed("cancelled");
      const route = await settings.route(workspaceId);
      if (route.agent !== "api") return failed("not_routed");
      const policy: ProviderPolicy = {
        provider: route.provider,
        model: route.model,
        zeroDataRetention: route.zeroDataRetention,
      };
      const { limits } = route;
      const instructions = request.instructions
        ? `${SLACK_CHAT_BASE_INSTRUCTIONS}${request.instructions}`
        : SLACK_CHAT_BASE_INSTRUCTIONS;
      const definitions = request.tools?.definitions ?? [];
      const fixed =
        estimateContextTokens(instructions) + estimateContextTokens(JSON.stringify(definitions));
      let history = request.history.slice();
      let messages = slackChatModelMessages(history, request.question, request.notes);
      const estimate = () => fixed + estimateContextTokens(JSON.stringify(messages));
      while (estimate() > limits.maxInputTokens && history.length) {
        history = history.slice(1);
        messages = slackChatModelMessages(history, request.question, request.notes);
      }
      const startedAt = now();
      const base = {
        requestId,
        attempt,
        workspaceId,
        slackUserId: request.question.speaker.slackUserId,
        provider: route.provider,
        model: route.model,
        settingsRevision: route.revision,
        startedAt,
      };
      const refused = (failure: SlackChatFailure) => ({
        ...base,
        sent: false,
        status: "failed" as const,
        failure,
        finishedAt: startedAt,
        latencyMs: 0,
      });
      const admitted = await db.transaction(function* (q) {
        const key = yield* slackModelKeySteps(q, workspaceId, { lock: true });
        const window = yield* slackModelUsageWindowSteps(
          q,
          workspaceId,
          startedAt - HOUR,
          startedAt - DAY,
        );
        let refusal: SlackChatFailure | null = null;
        if (key === null || key.provider !== route.provider || key.revision !== route.keyRevision)
          refusal = "missing_key";
        else if (estimate() > limits.maxInputTokens) refusal = "input_too_large";
        else if (window.requests >= limits.requestsPerHour) refusal = "request_limit";
        else if (
          window.tokens + window.running * (limits.maxInputTokens + limits.maxOutputTokens) >=
          limits.tokensPerDay
        )
          refusal = "daily_token_limit";
        const inserted = yield* insertSlackModelUsageSteps(
          q,
          refusal === null ? { ...base, sent: true, status: "running" } : refused(refusal),
        );
        if (!inserted) return { refusal: "duplicate" as const, key: null };
        return { refusal, key };
      });
      if (admitted.refusal !== null || admitted.key === null)
        return failed(admitted.refusal ?? "missing_key");
      const { key } = admitted;

      const usage = emptyUsage();
      const state: TransportState = { requests: 0, failure: null, responseModel: null };
      const sources = new Set<string>();
      const executions = new Map<string, Promise<SlackChatToolAnswer>>();
      const revocation = new AbortController();
      const timeout = AbortSignal.timeout(limits.timeoutMs);
      const signal = AbortSignal.any([
        timeout,
        revocation.signal,
        ...(request.signal ? [request.signal] : []),
      ]);
      let revoked = false;
      const stillRouted = async () => {
        const current = await settings.route(workspaceId);
        const same =
          current.agent === "api" &&
          current.revision === route.revision &&
          current.keyRevision === route.keyRevision &&
          current.provider === route.provider &&
          current.model === route.model;
        if (!same) {
          revoked = true;
          revocation.abort(new DOMException("The Slack model settings changed.", "AbortError"));
        }
        signal.throwIfAborted();
      };

      const tools: ToolSet = {};
      const adapter = request.tools;
      if (adapter)
        for (const definition of adapter.definitions)
          tools[definition.name] = tool({
            description: definition.description,
            inputSchema: jsonSchema<Record<string, unknown>>(
              definition.inputSchema as Parameters<typeof jsonSchema>[0],
            ),
            execute: (args, { toolCallId }) => {
              const known = executions.get(toolCallId);
              if (known) return known;
              const run = (async (): Promise<SlackChatToolAnswer> => {
                if (executions.size > HOST_TOOL_LIMITS.callsPerCommand)
                  return { text: "This request has used all of its tool calls.", isError: true };
                if (bytes(args) > HOST_TOOL_LIMITS.argumentBytes)
                  return { text: "The tool arguments are too large.", isError: true };
                await stillRouted();
                try {
                  const answer = await adapter.call(definition.name, args, { toolCallId, signal });
                  for (const source of answer.sources ?? []) sources.add(source);
                  return {
                    text: clipBytes(answer.text, HOST_TOOL_LIMITS.answerBytes),
                    isError: answer.isError === true,
                  };
                } catch (error) {
                  if (signal.aborted) throw error;
                  return { text: "The tool failed.", isError: true };
                }
              })();
              executions.set(toolCallId, run);
              return run;
            },
            toModelOutput: ({ output }) =>
              output.isError
                ? { type: "error-text", value: output.text }
                : { type: "text", value: output.text },
          });

      let lastCallInputTokens = 0;
      let budgetSpent = false;
      const overBudget: StopCondition<ToolSet> = () => {
        budgetSpent =
          lastCallInputTokens >= limits.maxInputTokens ||
          usage.outputTokens >= limits.maxOutputTokens;
        return budgetSpent;
      };

      let outcome: SlackChatOutcome;
      let responseModel: string | null = null;
      let keyOpened = false;
      try {
        const apiKey = openSecret(
          secretsDir,
          sealName(workspaceId, route.provider, key.revision),
          key.ciphertext,
        );
        keyOpened = true;
        const result = await generateText({
          model: languageModel(policy, apiKey, guardedFetch(policy, fetch, state)),
          instructions,
          messages,
          ...(adapter ? { tools } : {}),
          maxOutputTokens: limits.maxOutputTokens,
          maxRetries: 0,
          abortSignal: signal,
          stopWhen: [isStepCount(limits.maxSteps), overBudget],
          toolCallConcurrency: 1,
          prepareStep: async ({ stepNumber }) => {
            await stillRouted();
            return adapter && stepNumber >= limits.maxSteps - 1
              ? { toolChoice: "none" as const }
              : undefined;
          },
          onLanguageModelCallEnd: (call) => {
            lastCallInputTokens = call.usage.inputTokens ?? 0;
            addUsage(usage, call.usage);
          },
          providerOptions: providerOptions(policy),
          telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false },
        });
        await stillRouted();
        responseModel = state.responseModel ?? result.response.modelId;
        const answer = result.finishReason === "stop" ? validateSlackChatAnswer(result.text) : null;
        if (result.finishReason === "tool-calls")
          outcome = failed(budgetSpent ? "token_limit" : "tool_exhausted");
        else if (result.finishReason === "length") outcome = failed("token_limit");
        else if (!result.text.trim()) outcome = failed("no_text");
        else if (answer === null) outcome = failed("invalid_output");
        else
          outcome = {
            status: "answered",
            requestId,
            attempt,
            model: responseModel,
            ...answer,
            sources: [...sources].sort(),
            usage,
          };
      } catch (error) {
        responseModel = state.responseModel;
        const failure: SlackChatFailure = !keyOpened
          ? "missing_key"
          : request.signal?.aborted
            ? "cancelled"
            : revoked
              ? "revoked"
              : timeout.aborted
                ? "timeout"
                : (state.failure ??
                  (ToolChoiceViolationError.isInstance(error) ? "tool_exhausted" : "bad_response"));
        outcome = failed(failure);
      }
      const finishedAt = now();
      usage.toolCalls = executions.size;
      usage.latencyMs = Math.max(0, finishedAt - startedAt);
      if (outcome.status === "failed") outcome = { ...outcome, ...failed(outcome.failure, usage) };
      const finish: SlackModelUsageFinish = {
        status: outcome.status,
        failure: outcome.status === "failed" ? outcome.failure : null,
        responseModel,
        steps: usage.steps,
        toolCalls: usage.toolCalls,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        reasoningTokens: usage.reasoningTokens,
        totalTokens: usage.totalTokens,
        finishedAt,
        latencyMs: usage.latencyMs,
      };
      await db.transaction((q) => finishSlackModelUsageSteps(q, requestId, attempt, finish));
      return outcome;
    },
  };
}

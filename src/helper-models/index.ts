import { ContractResponseError, readBody, send } from "../http-contract";
import { helperContracts, embeddingModel } from "./http-contracts";
export { helperContracts, HTTP_CONTRACTS } from "./http-contracts";
import { z } from "zod";
import { ulid, type GenerateHelper } from "../core";
import { savedProviderKeySteps } from "../credentials";
import * as data from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  capabilities,
  embeddingRoute,
  INDEX_DIMENSIONS,
  invoke,
  textRoute,
  type Provider,
} from "./client";

export { keyHasCredit } from "./key-credit";

/* Why: Without a chosen provider no helper runs, so a key saved for coding pays for helpers only once an admin says so. */
const Settings = z.object({
  revision: z.int().default(0),
  enabled: z.boolean().default(true),
  provider: z.string().nullable().default(null),
  model: z.string().default(""),
  embeddingModel: embeddingModel.default(null),
  limit: z.int().default(10000000),
});
type Settings = z.infer<typeof Settings>;

/* Why: Legacy models keep their IDs. Older Paws ignores new embedding selections and uses keyword search. */
const SavedSettings = Settings.extend({ sessionEmbedding: embeddingModel.optional() });
function savedSettings(value: string | undefined | null) {
  const { sessionEmbedding, ...settings } = SavedSettings.parse(JSON.parse(value ?? "{}"));
  const legacy = settings.embeddingModel !== null;
  settings.embeddingModel ??= sessionEmbedding ?? null;
  return { settings, legacy };
}

type Host = {
  store: data.Db;
  secretsDir: string;
  model?: GenerateHelper;
  fetch?: typeof fetch;
};
export type HelperHost = Host;

export async function helperStatus(store: data.Db, workspaceId: string) {
  return store.transaction(function* (q) {
    return (yield* read(q, workspaceId)).status;
  });
}

export async function helperReady(store: data.Db, workspaceId: string) {
  return (await helperStatus(store, workspaceId)) === "ready";
}

const name = (id: string) => "helper-" + id;

function* read(q: data.Q, id: string) {
  const { busy, used } = yield* data.helperBudgetSteps(q, id);
  const { settings, legacy } = savedSettings(yield* data.readSettingSteps(q, name(id)));
  const { provider, enabled, limit } = settings;
  if (provider === null)
    return { settings, legacy, busy, used, status: "no-provider", accountIds: [] } as const;
  const { state, accountIds } = yield* data.workspaceProviderKeySteps(q, id, provider);
  const usable = state === "ready" || state === "refused" || state === "used-up";
  const selected = q.inference?.providers.find((p) => p.name === provider);
  const status =
    usable && !enabled
      ? "off"
      : state !== "ready"
        ? state
        : !selected || !capabilities(selected)
          ? "no-helpers"
          : !(yield* validTextModel(q, selected, settings.model))
            ? "model-unavailable"
            : used >= limit
              ? "limit"
              : state;
  return { settings, legacy, busy, used, status, accountIds } as const;
}
function* modelsSteps(q: data.Q, provider: Provider) {
  return (yield* data.codingModelsSteps(q, provider.name))
    .filter(({ protocols }) => textRoute(provider, protocols))
    .map(({ model }) => model);
}

function* validTextModel(q: data.Q, provider: Provider, model: string) {
  if (!model) return false;
  const known = yield* data.inferenceModelSteps(q, provider.name, model);
  if (known) return known.listed && known.tools && !!textRoute(provider, known.protocols);
  // Why: An admin can enter the ID before the provider has its first catalogue.
  return !(yield* data.hasInferenceModelsSteps(q, provider.name));
}

function* view(q: data.Q, id: string) {
  const { settings, status, used } = yield* read(q, id);
  const providers = [];
  let label = settings.provider;
  for (const provider of q.inference?.providers ?? []) {
    if (provider.name === settings.provider) label = provider.label;
    const { state } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
    const embeddingModels = embeddingRoute(provider)?.models ?? [];
    providers.push({
      name: provider.name,
      label: provider.label,
      // Why: A provider without an address takes only plan logins, which never pay for helpers.
      state: !Object.keys(provider.endpoints).length
        ? ("takes-no-key" as const)
        : capabilities(provider)
          ? state
          : ("no-helpers" as const),
      embeddings: embeddingModels.length > 0,
      embeddingModels,
      models: yield* modelsSteps(q, provider),
    });
  }
  return {
    ...settings,
    label,
    status,
    used,
    providers,
    defaultProvider: q.inference?.defaultHelperProvider ?? null,
  };
}

export type HelperView = ReturnType<typeof view> extends data.Steps<infer Value> ? Value : never;

function* changeProblemSteps(q: data.Q, host: Host, id: string, next: Settings) {
  const provider = q.inference?.providers.find((entry) => entry.name === next.provider);
  if (!provider) return "no-key";
  if (!capabilities(provider)) return "no-helpers";
  if (next.embeddingModel && !embeddingRoute(provider)?.models.includes(next.embeddingModel))
    return "embedding";
  const { state, accountIds } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
  if (state === "no-key" || state === "provider-off") return "no-key";
  if (!(yield* validTextModel(q, provider, next.model))) return "model";
  // Security: A key pasted as the model would be saved in plain text and shown.
  const key = yield* savedProviderKeySteps(q, host.secretsDir, accountIds);
  if (!key?.trim()) return "no-key";
  if (next.embeddingModel?.includes(key)) return "embedding";
  return next.model.includes(key) ? "model" : null;
}

export async function manageHelpers(request: Request, principal: WorkspacePrincipal, host: Host) {
  const contract = request.method === "GET" ? helperContracts.read : helperContracts.update;
  if (!isWorkspaceAdmin(principal.role)) return send(contract, 403, { error: "forbidden" });
  const { store } = host;
  const id = principal.workspaceId;
  try {
    if (request.method === "GET")
      return send(contract, 200, await store.transaction((q) => view(q, id)));
    if (request.method !== "PUT") return send(contract, 405, { error: "method" });
    const json = new Request(request, { headers: { "content-type": "application/json" } });
    const parsed = await readBody(helperContracts.update, json, Number.MAX_SAFE_INTEGER).catch(
      () => null,
    );
    if (!parsed) return send(contract, 400, { error: "invalid" });
    const { revision, ...patch } = parsed;
    const result = await store.transaction(function* (q) {
      const { settings, legacy } = yield* read(q, id);
      if (settings.revision !== revision) return "conflict";
      const next = { ...settings, ...patch, revision: revision + 1 };
      // Security: Only initial setup may choose a default. A saved key alone never starts helpers.
      if (!next.provider && (patch.model || patch.enabled === true))
        next.provider = q.inference?.defaultHelperProvider?.name ?? null;
      const moved = next.provider !== settings.provider;
      if (moved) next.model = patch.model ?? "";
      // Security: A provider change requires fresh permission to send session data.
      if (moved) next.embeddingModel = patch.embeddingModel ?? null;
      if (
        moved ||
        (next.enabled && !settings.enabled) ||
        next.model !== settings.model ||
        (next.embeddingModel && next.embeddingModel !== settings.embeddingModel)
      ) {
        const problem = yield* changeProblemSteps(q, host, id, next);
        if (problem) return problem;
      }
      if (settings.embeddingModel && (moved || next.embeddingModel !== settings.embeddingModel))
        yield* data.clearSessionEmbeddingsSteps(q, id);
      const preserve = legacy && !moved && next.embeddingModel === settings.embeddingModel;
      const saved =
        preserve || !next.embeddingModel
          ? next
          : { ...next, embeddingModel: null, sessionEmbedding: next.embeddingModel };
      yield* data.updateSettingSteps(q, name(id), () => JSON.stringify(saved));
      return yield* view(q, id);
    });
    if (typeof result !== "string") return send(contract, 200, result);
    return send(contract, result === "conflict" ? 409 : 400, { error: result });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    // Security: The error may hold the key.
    return send(contract, 503, { error: "unavailable" });
  }
}

type Purpose =
  | "classify"
  | "select_repository"
  | "repository_summary"
  | "finding_groups"
  | "probe_distill";
type Input = { workspaceId: string; purpose: Purpose; prompt: string; signal: AbortSignal };
type Result<T> =
  | { answer: T }
  | {
      reason:
        | "no-provider"
        | "no-helpers"
        | "model-unavailable"
        | "not-installed"
        | "provider-off"
        | "no-key"
        | "off"
        | "refused"
        | "used-up"
        | "limit"
        | "busy"
        | "cancelled"
        | "timeout"
        | "context-limit"
        | "invalid-answer"
        | "unavailable";
    };
export function callHelper<T>(
  host: Host,
  input: Input & { schema: z.ZodType<T> },
): Promise<Result<T>>;
export function callHelper(
  host: Host,
  input: Input & { schema?: undefined },
): Promise<Result<string>>;
export async function callHelper(
  host: Host,
  input: Input & { schema?: z.ZodType },
): Promise<Result<unknown>> {
  const { workspaceId, purpose, prompt, schema, signal } = input;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const call = await admit(host, workspaceId, purpose, signal, deadline);
  if (call.reason) return { reason: call.reason };
  const { key, route, usage } = call;
  try {
    if (!("generate" in route) || Buffer.byteLength(prompt) > 1024 * 1024)
      return { reason: "unavailable" };
    const generate = host.model ?? route.generate;
    const request = {
      model: route.model,
      prompt,
      maxOutputTokens: 4096,
      signal: deadline,
      ...(schema && { schema: z.toJSONSchema(schema, { io: "input", target: "draft-7" }) }),
    };
    for (let attempt = 0; ; attempt++) {
      const response = await invoke(route.url, key, deadline, host.fetch, (post) =>
        generate(request, post),
      );
      deadline.throwIfAborted();
      if ("reason" in response) {
        if (response.reason === "retry" && !attempt) continue;
        if (response.reason === "refused" || response.reason === "used-up") {
          usage.refused = response.reason === "refused";
          usage.usedUp = response.reason === "used-up";
          return { reason: response.reason };
        }
        if (response.reason === "context-limit" && purpose === "probe_distill")
          return { reason: "context-limit" };
        return { reason: "unavailable" };
      }
      usage.tokens += checkedTokens(response.tokens) ?? 0;
      if (
        typeof response.value !== "string" ||
        Buffer.byteLength(response.value) > 1024 * 1024 ||
        response.value.includes(key)
      )
        return { reason: "invalid-answer" };
      if (!schema) return { answer: response.value };
      try {
        const parsed = schema.safeParse(JSON.parse(response.value));
        if (parsed.success) return { answer: parsed.data };
      } catch {
        // Security: Invalid JSON can include prompt or key material.
      }
      if (attempt) return { reason: "invalid-answer" };
    }
  } catch {
    if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" };
    return { reason: "unavailable" };
  } finally {
    await call.finish();
  }
}

async function admit(
  host: Host,
  workspaceId: string,
  purpose: Purpose | "session_embedding",
  signal: AbortSignal,
  deadline: AbortSignal,
  profile?: string,
) {
  const id = ulid();
  const startedAt = Date.now();

  const call = await host.store.transaction(function* (q) {
    const { settings, status, busy, accountIds } = yield* read(q, workspaceId);
    if (status !== "ready") return { reason: status } as const;
    if (busy >= 4) return { reason: "busy" } as const;
    if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" } as const;
    const model = profile ? settings.embeddingModel : settings.model;
    if (!model || (profile && profile !== embeddingProfile(settings)))
      return { reason: "off" } as const;
    const provider = q.inference!.providers.find((entry) => entry.name === settings.provider)!;
    const known = profile ? undefined : yield* data.inferenceModelSteps(q, provider.name, model);
    const adapter = profile ? embeddingRoute(provider) : textRoute(provider, known?.protocols);
    if (!adapter || ("embed" in adapter && !adapter.models.includes(model)))
      return { reason: "unavailable" } as const;
    yield* data.startHelperSteps(q, { id, workspaceId, purpose, provider: provider.name, model });
    return { route: { ...adapter, model }, accountIds };
  });
  if (call.reason) return { reason: call.reason };
  const { route, accountIds } = call;
  const usage = { tokens: 0, refused: false, usedUp: false };
  const finish = () =>
    host.store.transaction(function* (q) {
      if (usage.refused || usage.usedUp)
        for (const accountId of accountIds)
          yield* data.recordWorkspaceKeyFailureSteps(q, {
            accountId,
            usedUp: usage.usedUp,
            startedAt,
            now: Date.now(),
          });
      yield* data.finishHelperSteps(q, id, usage.tokens);
    });
  try {
    const key = await host.store.transaction((q) =>
      savedProviderKeySteps(q, host.secretsDir, accountIds),
    );
    if (key?.trim()) return { key, route, usage, finish };
  } catch {
    await finish();
    return { reason: "unavailable" } as const;
  }
  await finish();
  return { reason: "no-key" } as const;
}

function checkedTokens(tokens: number | undefined) {
  return tokens !== undefined &&
    Number.isSafeInteger(tokens) &&
    tokens > 0 &&
    tokens <= 1_000_000_000
    ? tokens
    : null;
}

function embeddingProfile(settings: Settings) {
  return settings.enabled && settings.provider && settings.embeddingModel
    ? JSON.stringify([settings.provider, settings.embeddingModel])
    : null;
}

export function* sessionEmbeddingWorkspacesSteps(q: data.Q) {
  const prefix = name("");
  const workspaces: string[] = [];
  for (const [key, value] of yield* data.readSettingsByPrefixSteps(q, prefix)) {
    if (embeddingProfile(savedSettings(value).settings)) workspaces.push(key.slice(prefix.length));
  }
  return workspaces;
}

export function* sessionEmbeddingProfileSteps(q: data.Q, workspaceId: string) {
  const { settings } = savedSettings(yield* data.readSettingSteps(q, name(workspaceId)));
  const provider = q.inference?.providers.find(({ name: id }) => id === settings.provider);
  if (
    !provider ||
    !settings.embeddingModel ||
    !embeddingRoute(provider)?.models.includes(settings.embeddingModel)
  )
    return null;
  return embeddingProfile(settings);
}

const vectors = z.array(
  z.object({
    index: z.int().nonnegative(),
    vector: z.array(z.number()).length(INDEX_DIMENSIONS),
  }),
);

export async function embedSessionText(
  host: Host,
  input: {
    workspaceId: string;
    profile: string;
    texts: string[];
    signal?: AbortSignal;
    query?: boolean;
  },
) {
  const { workspaceId, profile, texts, signal = new AbortController().signal } = input;
  if (!texts.length || texts.length > 16) return null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(input.query ? 2500 : 30000)]);
  const call = await admit(host, workspaceId, "session_embedding", signal, deadline, profile);
  if (call.reason) return null;
  const { key, route, usage } = call;
  try {
    // Security: The workspace key could have changed since the passages were cleaned.
    if (texts.some((text) => text.includes(key))) return null;
    if (!("embed" in route)) return null;
    const estimate = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    if (estimate > 1024 * 1024) return null;
    const response = await invoke(route.url, key, deadline, host.fetch, (post) =>
      route.embed({ model: route.model, texts, signal: deadline }, post),
    );
    deadline.throwIfAborted();
    if ("reason" in response) {
      usage.refused = response.reason === "refused";
      usage.usedUp = response.reason === "used-up";
      return null;
    }
    usage.tokens = checkedTokens(response.tokens) ?? estimate;
    const parsed = vectors.length(texts.length).safeParse(response.value);
    if (!parsed.success) return null;
    const result: number[][] = [];
    for (const { index, vector: embedding } of parsed.data.sort((a, b) => a.index - b.index)) {
      const norm = Math.hypot(...embedding);
      if (index !== result.length || !norm || !Number.isFinite(norm)) return null;
      result.push(embedding.map((value) => value / norm));
    }
    return result;
  } catch {
    // Security: Provider failures can include the key and the submitted text.
    return null;
  } finally {
    await call.finish();
  }
}

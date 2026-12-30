export { createSharedCatalog } from "./catalog";
import {
  enqueueJobOnce,
  hasInferenceModelsSteps,
  runPendingJobNowSteps,
  saveInferenceModelsSteps,
  saveModelsDevPricesSteps,
  seenAgentModelsSteps,
  type Db,
  type InferenceModelRow,
  type JobLoop,
  type ModelsDevPriceRow,
} from "../db";
import { journalCaught } from "../journal";
import {
  takesKey,
  MOVED_PLUGINS,
  type CatalogSnapshot,
  type AgentProvider,
  type InferenceModel,
  type InferenceProvider,
  type KeyProvider,
} from "../plugins";

const MODEL_PRICES_JOB = "model-prices.refresh";
const EVERY_MS = 6 * 3_600_000;
const FIRST_LIST_RETRY_MS = 5 * 60_000;
const MICRO = 1_000_000;

type Agent = Pick<AgentProvider, "definition" | "modelsDev" | "modelsDevModel">;

export function modelsDevEntry(agent: Agent | undefined, model: string) {
  if (!agent) return null;
  if (agent.modelsDevModel) return agent.modelsDevModel(model);
  return agent.modelsDev ? { provider: agent.modelsDev.provider, model } : null;
}

// Why: models.dev lists USD per million tokens; Paws keeps micro-USD per million tokens.
const micros = (usd: number) => Math.round(usd * MICRO);

/* Invariant: Only a price that models.dev lists for exactly this model. A model it doesn't list
 * gets no row, so its turns stay unknown instead of borrowing another model's price.
 */
export function modelsDevPrices(
  providers: CatalogSnapshot,
  agents: readonly Agent[],
  seen: readonly { agent: string; model: string }[],
): ModelsDevPriceRow[] {
  const byName = new Map(agents.map((agent) => [agent.definition.name, agent]));
  return seen.flatMap(({ agent, model }) => {
    let entry: ReturnType<typeof modelsDevEntry>;
    try {
      entry = modelsDevEntry(byName.get(agent), model);
    } catch (error) {
      // Why: One plugin that fails must not leave the other agents' models unpriced.
      journalCaught(error, "model-prices.entry", null);
      return [];
    }
    const cost = entry && providers.get(entry.provider)?.get(entry.model)?.usdPerMillionTokens;
    if (!cost) return [];
    const { input, output, cacheRead: read, cacheWrite: write } = cost;
    return [
      {
        agent,
        model,
        inputMicros: micros(input),
        // Why: A model with no cache price bills reused input as plain input.
        cachedReadMicros: micros(read ?? input),
        cachedWriteMicros: write === undefined ? null : micros(write),
        outputMicros: micros(output),
      },
    ];
  });
}

function offered({ id, price, ...model }: InferenceModel): InferenceModelRow {
  const cost = (usd: number | undefined) => (usd === undefined ? null : micros(usd));
  return {
    model: id,
    label: model.label,
    contextTokens: model.contextTokens,
    tools: model.tools,
    protocols: [...model.protocols],
    inputMicros: cost(price?.input),
    cachedReadMicros: cost(price?.cacheRead),
    cachedWriteMicros: cost(price?.cacheWrite),
    outputMicros: cost(price?.output),
  };
}

type Provider = Pick<KeyProvider, "definition" | "models" | "catalogProvider">;
type Catalog = () => Promise<CatalogSnapshot>;

// Why: A plugin that ignores the signal must not hold up the other providers.
async function modelsFrom(provider: Provider, limitMs: number, catalog: Catalog) {
  // Why: Older maker packages would still fetch the public feed on their own, even when disabled.
  const { name } = provider.definition;
  if (!provider.catalogProvider && MOVED_PLUGINS.some((p) => p.usesCatalog && p.id === name))
    throw new Error(
      `Update the ${name} provider under Workspace › Plugins to refresh its model catalog.`,
    );
  const listings = provider.catalogProvider
    ? (await catalog()).get(provider.catalogProvider)
    : undefined;
  if (provider.catalogProvider && !listings)
    throw new Error(`The model catalog doesn't list ${provider.catalogProvider}.`);
  const signal = AbortSignal.timeout(limitMs);
  const answer = provider.models(signal, listings && [...listings.values()]);
  const late = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
  const models = await Promise.race([answer, late]);
  // Why: An explicit deprecation retires even the last model. An empty response is a failure.
  if (
    !models.length &&
    !(listings?.size && [...listings.values()].every((entry) => entry.status === "deprecated"))
  )
    throw new Error(`${provider.definition.name} listed no models.`);
  return models.map(offered);
}

type Options = {
  agents: () => readonly Agent[];
  providers?: readonly InferenceProvider[];
  providerLimitMs?: number;
  catalog?: Catalog;
  now?: () => number;
};

export function createModelPrices(store: Db, options: Options) {
  const now = options.now ?? Date.now;
  let failing = false;
  const down = new Set<string>();
  async function refreshProvider(provider: Provider, catalog: Catalog) {
    const { name } = provider.definition;
    try {
      const rows = await modelsFrom(provider, options.providerLimitMs ?? 30_000, catalog);
      await store.transaction((q) => saveInferenceModelsSteps(q, name, rows, now()));
      down.delete(name);
    } catch (error) {
      // Why: The last list stays, and the next refresh tries again.
      if (!down.has(name)) journalCaught(error, "model-prices.provider", null);
      down.add(name);
    }
  }
  async function refreshAgents(catalog: Catalog) {
    const seen = await store.run(seenAgentModelsSteps);
    if (!seen.length) return 0;
    let rows: ModelsDevPriceRow[];
    try {
      rows = modelsDevPrices(await catalog(), options.agents(), seen);
      failing = false;
    } catch (error) {
      // Why: Prices read earlier stay. Turns of a model never priced stay unknown until it answers.
      if (!failing) journalCaught(error, "model-prices.refresh", null);
      failing = true;
      return 0;
    }
    if (rows.length) await store.transaction((q) => saveModelsDevPricesSteps(q, rows, now()));
    return rows.length;
  }
  async function refresh() {
    // Why: A fast failure still belongs to every consumer of this refresh.
    let shared: Promise<CatalogSnapshot> | undefined;
    const catalog = () =>
      (shared ??=
        options.catalog?.() ?? Promise.reject(new Error("No model catalog is installed.")));
    const [priced] = await Promise.all([
      refreshAgents(catalog),
      ...(options.providers ?? [])
        .filter(takesKey)
        .map((provider) => refreshProvider(provider, catalog)),
    ]);
    return priced;
  }
  // Why: Work can't use a provider before its first list, so that one is worth asking for sooner.
  async function unlisted() {
    const names: string[] = [];
    for (const name of down)
      if (
        options.providers?.some((p) => p.definition.name === name) &&
        !(await store.run((q) => hasInferenceModelsSteps(q, name)))
      )
        names.push(name);
    return names;
  }
  return { refresh, unlisted };
}

export async function registerModelPrices(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  options: Options,
) {
  const prices = createModelPrices(store, options);
  jobs.register(MODEL_PRICES_JOB, async () => {
    await prices.refresh();
    const unlisted = await prices.unlisted();
    if (unlisted.length)
      throw Object.assign(new Error(`No models yet from ${unlisted.join(", ")}.`), {
        retryAfterMs: FIRST_LIST_RETRY_MS,
      });
  });
  // Why: A provider installed since the last start needs its models before new work can use them.
  await refreshModelPricesSoon(store, options.now);
}

export async function refreshModelPricesSoon(store: Db, clock = Date.now) {
  const now = clock();
  const id = await enqueueJobOnce(store, {
    queue: MODEL_PRICES_JOB,
    jobKey: MODEL_PRICES_JOB,
    recurringEveryMs: EVERY_MS,
    now,
  });
  await store.run((q) => runPendingJobNowSteps(q, id, now));
}

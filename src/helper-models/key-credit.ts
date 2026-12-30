import { paidModelsSteps, type Db } from "../db";
import { invoke, textRoute } from "./client";

// Why: A provider may refuse a request when the credit left can't cover a coding agent's output.
const OUTPUT_TOKENS = 32_000;

type Check = {
  provider: string;
  key: string;
  // Invariant: Models that ran out of credit with this key.
  models: readonly string[];
  fetch?: typeof fetch;
};

/* Why: A provider accepts a key without credit. Only an answer that costs something proves that work can go on. */
export async function keyHasCredit(store: Db, check: Check): Promise<boolean> {
  const { key, models } = check;
  if (!key.trim()) return false;
  const routes = await store.run(function* (q) {
    const provider = q.inference?.providers.find(({ name }) => name === check.provider);
    if (!provider) return [];
    return (yield* paidModelsSteps(q, provider.name, models)).flatMap(({ model, protocols }) => {
      const route = textRoute(provider, protocols);
      return route ? [{ ...route, model }] : [];
    });
  });
  for (const route of routes) {
    try {
      const signal = AbortSignal.timeout(60_000);
      const reply = await invoke(route.url, key, signal, check.fetch, (post) =>
        route.generate(
          {
            model: route.model,
            prompt: "Reply with OK.",
            maxOutputTokens: OUTPUT_TOKENS,
            signal,
          },
          post,
        ),
      );
      if ("value" in reply) return typeof reply.value === "string" && Boolean(reply.value.trim());
      if (reply.reason !== "model" && reply.reason !== "context-limit") return false;
    } catch {
      // Security: The error may hold the key.
      return false;
    }
  }
  return false;
}

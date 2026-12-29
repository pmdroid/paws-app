import { APICallError, generateText } from "ai";
import { apiKeyUsedUp } from "../core";
import { paidModelsSteps, type Db } from "../db";
import { client, formatFor } from "./client";

// Why: Coding agents ask for this much, and some providers refuse it when the credit left can't cover it.
const OUTPUT_TOKENS = 32_000;
const OTHER_MODEL = new Set([400, 403, 404, 422]);

type Check = {
  provider: string;
  key: string;
  // Invariant: Models that ran out of credit with this key.
  models: readonly string[];
  fetch?: typeof fetch;
};

/* Why: A provider accepts a key without credit, and only an answer that costs something proves that work can go on. Providers don't bill a request that they refuse. */
export async function keyHasCredit(store: Db, check: Check): Promise<boolean> {
  const { key, models } = check;
  const routes = await store.run(function* (q) {
    const provider = q.inference?.providers.find(({ name }) => name === check.provider);
    if (!provider) return [];
    return (yield* paidModelsSteps(q, provider.name, models)).flatMap(({ model, protocols }) => {
      const format = formatFor(provider, protocols);
      return format ? [{ format, address: provider.endpoints[format]!, model }] : [];
    });
  });
  for (const route of routes) {
    try {
      await generateText({
        model: client(route, key, check.fetch),
        prompt: "Reply with OK.",
        maxRetries: 0,
        maxOutputTokens: OUTPUT_TOKENS,
        abortSignal: AbortSignal.timeout(60_000),
        onWarning: () => undefined,
      });
      return true;
    } catch (error) {
      // Security: The error may hold the key.
      if (!APICallError.isInstance(error) || !OTHER_MODEL.has(error.statusCode ?? 0)) return false;
      if (apiKeyUsedUp(`${error.message} ${error.responseBody}`)) return false;
    }
  }
  return false;
}

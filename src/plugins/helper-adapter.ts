import type { GenerateHelper, HelperFailure, HelperPost, InferenceHelpers } from "./inference-api";

/* Why: This is the part of a language model client that sends one text request.
 * The public plugin API doesn't require the caller's SDK or its version. */
type TextModel = {
  doGenerate(input: {
    prompt: { role: "user"; content: { type: "text"; text: string }[] }[];
    maxOutputTokens: number;
    abortSignal: AbortSignal;
    responseFormat?: { type: "json"; schema: Record<string, unknown> };
  }): PromiseLike<{
    content: readonly { type: string; text?: string }[];
    usage: { inputTokens: { total?: number }; outputTokens: { total?: number } };
  }>;
};

function failure(status: number, body: string, noCredit: RegExp): HelperFailure {
  if (status === 401) return "refused";
  if (status === 402 || noCredit.test(body.slice(0, 16384))) return "used-up";
  if (
    status === 413 ||
    ((status === 400 || status === 422) &&
      /context[ _](window|length)|too many tokens|prompt is too long|input token count/i.test(body))
  )
    return "context-limit";
  if ([400, 403, 404, 422].includes(status)) return "model";
  return status === 429 || (status >= 500 && status < 600) ? "retry" : "unavailable";
}

/* Security: Only forward the JSON payload. Paws selects the destination and adds credentials. */
export function helperText(
  client: (model: string, send: typeof fetch) => TextModel,
  options: {
    auth: "bearer" | "x-api-key";
    retryBearer?: boolean;
    headers?: readonly string[];
    noCredit: RegExp;
  },
): GenerateHelper {
  return async ({ prompt, model, schema, maxOutputTokens, signal }, post) => {
    const send = async (_url: unknown, init?: RequestInit) => {
      const body = init?.body;
      if (typeof body !== "string") throw new Error("Expected a JSON request.");
      const headers = new Headers(init?.headers);
      const extra: Record<string, string> = {};
      for (const name of options.headers ?? [])
        if (headers.has(name)) extra[name] = headers.get(name)!;
      const result = await post(body, options.auth, extra);
      if (result.status !== 401 || !options.retryBearer) return result;
      await result.body?.cancel();
      return post(body, "bearer", extra);
    };
    try {
      const answer = await client(model, send as typeof fetch).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        maxOutputTokens,
        abortSignal: signal,
        ...(schema ? { responseFormat: { type: "json" as const, schema } } : {}),
      });
      const tokens = (answer.usage.inputTokens.total ?? 0) + (answer.usage.outputTokens.total ?? 0);
      const value = answer.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      return { value, tokens };
    } catch (error) {
      const detail = error as { statusCode?: number; message?: string; responseBody?: string };
      const reason = detail?.statusCode
        ? failure(
            detail.statusCode,
            String(detail.message) + " " + String(detail.responseBody),
            options.noCredit,
          )
        : "unavailable";
      return { reason };
    }
  };
}

type EmbeddingOperation = NonNullable<InferenceHelpers["embeddings"]>["embed"];

/* Why: Several providers implement the same float-vector wire format. Retain the positions so the host can verify the entire batch before storing it. */
export function floatEmbeddings(noCredit: RegExp): EmbeddingOperation {
  return async ({ model, texts }, post: HelperPost) => {
    const response = await post(
      JSON.stringify({ model, input: texts, encoding_format: "float" }),
      "bearer",
    );
    if (!response.ok) return { reason: failure(response.status, await response.text(), noCredit) };
    const body = (await response.json()) as {
      data?: { index: number; embedding: number[] }[];
      usage?: { total_tokens?: number; prompt_tokens?: number };
    };
    return {
      tokens: body?.usage?.total_tokens ?? body?.usage?.prompt_tokens,
      value: Array.isArray(body?.data)
        ? body.data.map((entry) => ({ index: entry?.index, vector: entry?.embedding }))
        : [],
    };
  };
}

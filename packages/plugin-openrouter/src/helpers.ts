import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { floatEmbeddings, helperText, type InferenceHelpers } from "../../../src/plugins/api";

const noCredit =
  /requires more credits|insufficient[ _](credits?|balance)|used all (available )?credits/i;
const options = { auth: "bearer" as const, noCredit };
const openai = (send: typeof fetch) => createOpenAI({ apiKey: "provided-by-host", fetch: send });
export const helpers: InferenceHelpers = {
  text: [
    {
      format: "anthropic-messages",
      path: "/v1/messages",
      generate: helperText(
        (model, send) => createAnthropic({ apiKey: "provided-by-host", fetch: send })(model),
        { ...options, headers: ["anthropic-version", "anthropic-beta"] },
      ),
    },
    {
      format: "openai-responses",
      path: "/responses",
      generate: helperText((model, send) => openai(send).responses(model), options),
    },
    {
      format: "openai-chat",
      path: "/chat/completions",
      generate: helperText((model, send) => openai(send).chat(model), options),
    },
  ],
  embeddings: {
    format: "openai-chat",
    path: "/embeddings",
    models: [{ id: "openai/text-embedding-3-small", dimensions: 1536 }],
    embed: floatEmbeddings(noCredit),
  },
};

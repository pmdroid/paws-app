import { createOpenAI } from "@ai-sdk/openai";
import { floatEmbeddings, helperText, type InferenceHelpers } from "../../../src/plugins/api";

const noCredit = /insufficient[ _](quota|funds)|exceeded your current quota|spending limit/i;
export const helpers: InferenceHelpers = {
  text: [
    {
      format: "openai-responses",
      path: "/responses",
      generate: helperText(
        (model, send) => createOpenAI({ apiKey: "provided-by-host", fetch: send }).responses(model),
        { auth: "bearer", noCredit },
      ),
    },
  ],
  embeddings: {
    format: "openai-responses",
    path: "/embeddings",
    models: [{ id: "text-embedding-3-small", dimensions: 1536 }],
    embed: floatEmbeddings(noCredit),
  },
};

import { createAnthropic } from "@ai-sdk/anthropic";
import { helperText, type InferenceHelpers } from "../../../src/plugins/api";

export const helpers: InferenceHelpers = {
  text: [
    {
      format: "anthropic-messages",
      path: "/v1/messages",
      generate: helperText(
        (model, send) => createAnthropic({ apiKey: "provided-by-host", fetch: send })(model),
        {
          auth: "x-api-key",
          retryBearer: true,
          headers: ["anthropic-version", "anthropic-beta"],
          noCredit: /credit balance is too low|insufficient[ _]credits?/i,
        },
      ),
    },
  ],
};

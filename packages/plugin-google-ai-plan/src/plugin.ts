import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type InferenceProvider,
} from "../../../src/plugins/api";
import { z } from "zod";
import {
  createGoogleAiPlanProvider,
  GOOGLE_AI_PLAN,
  GOOGLE_AI_PLAN_SETTING,
  googlePlan,
} from "./google-ai-plan";

const settingsForm = z.strictObject({
  [GOOGLE_AI_PLAN_SETTING]: z.boolean().default(true).meta({
    title: "Use a Google AI plan",
    description:
      "Work may run on accounts signed in with a Google AI plan. Google logs prompts, code and responses there.",
    repoOverride: true,
  }),
});

export const createProvider = (google = createGoogleAiPlanProvider()): InferenceProvider => ({
  definition: definePlugin({
    kind: "inference-provider",
    name: GOOGLE_AI_PLAN,
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "0.1.0",
    needs: [],
    settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values: settingsForm }),
  }),
  label: "Google AI plan",
  signIns: [googlePlan(google)],
});

// Why: The sign-in tests run the package's own sign-in against a fake service.
export default (_host?: unknown, google?: Parameters<typeof createProvider>[0]) =>
  createProvider(google);

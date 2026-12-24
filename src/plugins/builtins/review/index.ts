import {
  definePlugin,
  PLUGIN_API_VERSION,
  type StagePlugin,
  type VerifyContext,
  type VerifyInput,
  type VerifyVerdict,
} from "../../api";

const definition = definePlugin({
  kind: "stage",
  name: "review",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: ["runReviewer"],
  configSchema: { type: "object", additionalProperties: false },
});

type Need = (typeof definition.needs)[number];

export const reviewStage = {
  definition,
  phase: "verify",
  independentOf: ["implementer"],
  async run(
    _input: Pick<VerifyInput, "base" | "head">,
    context: Pick<VerifyContext, Need>,
  ): Promise<VerifyVerdict> {
    const { findings } = await context.runReviewer();
    return findings.length
      ? { kind: "send_back", findings, evidence: [] }
      : { kind: "pass", evidence: [] };
  },
} satisfies StagePlugin<Need>;

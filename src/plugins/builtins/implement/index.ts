import {
  definePlugin,
  PLUGIN_API_VERSION,
  type StagePlugin,
  type VerifyContext,
  type VerifyVerdict,
} from "../../api";
import { implementPrompt } from "./prompt";

const definition = definePlugin({
  kind: "stage",
  name: "implement",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: ["readTask", "runImplementer"],
  configSchema: { type: "object", additionalProperties: false },
});

type Need = (typeof definition.needs)[number];

export const implementStage = {
  definition,
  phase: "work",
  async run(_input: unknown, context: Pick<VerifyContext, Need>): Promise<VerifyVerdict> {
    const turn = await context.runImplementer(implementPrompt(await context.readTask()));
    if (turn.ended === "asked") return { kind: "needs_input", question: turn.question };
    if (turn.ended === "stopped") return { kind: "fail", code: turn.code };
    return { kind: "pass", evidence: [] };
  },
} satisfies StagePlugin<Need>;

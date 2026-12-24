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
  name: "checks",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: ["readCheckResults", "runChecks"],
  configSchema: { type: "object", additionalProperties: false },
});

type Need = (typeof definition.needs)[number];

export const checksStage = {
  definition,
  phase: "verify",
  async run(
    input: Pick<VerifyInput, "base" | "head">,
    context: Pick<VerifyContext, Need>,
  ): Promise<VerifyVerdict> {
    const result = (await context.readCheckResults()) ?? (await context.runChecks());
    if (result.base !== input.base || result.head !== input.head)
      return { kind: "blocked", reason: "Check results belong to another candidate" };
    if (result.blocked) return { kind: "blocked", reason: result.blocked };
    const findings = [];
    for (const check of result.items) {
      if (check.state === "passed" || check.state === "skipped") continue;
      if (check.state !== "failed") return { kind: "blocked", reason: check.message || check.id };
      findings.push({
        severity: "P1" as const,
        location: check.id,
        explanation: check.message,
        evidence: check.kind + " failed at " + input.head,
      });
    }
    return findings.length
      ? { kind: "send_back", findings, evidence: [] }
      : { kind: "pass", evidence: [] };
  },
} satisfies StagePlugin<Need>;

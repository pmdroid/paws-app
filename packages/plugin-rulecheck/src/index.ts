import { definePlugin, PLUGIN_API_VERSION, type RulecheckAdapter } from "../../../src/plugins/api";
import { remediation } from "./runner";

const definition = definePlugin({
  kind: "stage",
  name: "rulecheck",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: ["readCheckResults"],
});

export default function plugin(): RulecheckAdapter {
  return {
    definition,
    phase: "verify",
    rulecheckReceiptVersion: 1,
    async run(input, context) {
      const receipt = (await context.readCheckResults())?.rulecheck;
      if (
        !receipt ||
        receipt.format !== 1 ||
        receipt.itemId !== input.itemId ||
        receipt.attemptId !== input.attemptId ||
        receipt.base !== input.base ||
        receipt.head !== input.head ||
        receipt.rulesDigest !== input.rulesDigest ||
        !/^[a-f0-9]{64}$/.test(receipt.rulesDigest) ||
        !/^[a-f0-9]{64}$/.test(receipt.reportSha256)
      )
        return { kind: "blocked", reason: "Missing or stale Rulecheck receipt." };
      const { result } = receipt;
      if (result.outcome === "unjudged" || !result.version)
        return {
          kind: "blocked",
          reason: result.reason || "Rulecheck could not judge this change.",
        };
      if (
        result.outcome === "clean" &&
        !result.findings.length &&
        !result.findingsOmitted &&
        !result.baselineAllowed
      )
        return { kind: "pass", evidence: [] };
      if (result.outcome !== "findings" || !result.findings.length || result.findings.length > 20)
        return { kind: "blocked", reason: "Invalid Rulecheck findings." };
      return {
        kind: "send_back",
        findingsOmitted: result.findingsOmitted ?? 0,
        findings: result.findings.map((finding) => ({
          severity: finding.severity ?? "P1",
          location: `${finding.path}:${finding.line}:${finding.column}`,
          explanation: remediation(finding),
          evidence: receipt.reportSha256,
        })),
        evidence: [],
      };
    },
  };
}

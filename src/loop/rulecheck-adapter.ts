import { createHash } from "node:crypto";
import type {
  RulecheckAdapter,
  RulecheckAttempt,
  RulecheckReceipt,
  RulecheckResult,
} from "../plugins";
import { rulecheckRunner } from "../plugins";
import type { VerifyRegistration } from "./verify-stages";

export const RULECHECK_INSTALL =
  "Install or update @pmdroid/paws-plugin-rulecheck under Workspace › Plugins, check that plugins are enabled and retry Closeout.";

export function installedRulecheck(
  stages: readonly VerifyRegistration[],
): RulecheckAdapter | undefined {
  const stage = stages.find(({ plugin }) => plugin.definition.name === "rulecheck")?.plugin;
  if (
    !stage ||
    !("phase" in stage) ||
    stage.phase !== "verify" ||
    !("rulecheckReceiptVersion" in stage) ||
    stage.rulecheckReceiptVersion !== 1 ||
    typeof stage.run !== "function" ||
    stage.definition.needs.length !== 1 ||
    stage.definition.needs[0] !== "readCheckResults"
  )
    return undefined;
  return stage as typeof stage & RulecheckAdapter;
}

export type RulecheckHost = {
  required: boolean;
  installed(): RulecheckAdapter | undefined;
  attempt(report: string): RulecheckAttempt | undefined;
  warn(reason: string): void;
};

export function unavailable(reason: string): RulecheckResult {
  return { outcome: "unjudged", version: null, findings: [], stderrTail: "", reason };
}

/* Invariant: A package can explain a finding. Only Closeout can decide whether an observed
 * violation is allowed on this base, including for a proposed baseline or an approved bypass. */
export async function inspectRulecheck(
  host: RulecheckHost,
  attempt: RulecheckAttempt,
  report: string,
  result: RulecheckResult,
): Promise<RulecheckResult> {
  const plugin = host.installed();
  if (!plugin) return host.required ? unavailable(RULECHECK_INSTALL) : result;
  const receipt: RulecheckReceipt = {
    ...attempt,
    format: 1,
    reportSha256: createHash("sha256").update(report).digest("hex"),
    result,
  };
  const mismatch = () => {
    const reason = "The Rulecheck plugin did not confirm the runner result. " + RULECHECK_INSTALL;
    host.warn(reason);
    return host.required ? unavailable(reason) : result;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      plugin.run(
        { ...attempt },
        { readCheckResults: async () => ({ rulecheck: structuredClone(receipt) }) },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Rulecheck plugin timed out")), 20_000);
      }),
    ]);
    if (plugin !== host.installed()) return mismatch();
    if (result.outcome === "unjudged") return answer.kind === "blocked" ? result : mismatch();
    if (answer.kind === "blocked" || !Array.isArray(answer.evidence) || answer.evidence.length)
      return mismatch();
    if (result.outcome === "clean") return answer.kind === "pass" ? result : mismatch();
    if (
      answer.kind !== "send_back" ||
      answer.findingsOmitted !== (result.findingsOmitted ?? 0) ||
      !Array.isArray(answer.findings) ||
      answer.findings.length !== result.findings.length ||
      !result.findings.every((finding, i) => {
        const observed = answer.findings[i];
        return (
          observed?.location === `${finding.path}:${finding.line}:${finding.column}` &&
          observed.evidence === receipt.reportSha256 &&
          observed.severity === (finding.severity ?? "P1") &&
          observed.explanation === rulecheckRunner.remediation(finding)
        );
      })
    )
      return mismatch();
    return result;
  } catch {
    return mismatch();
  } finally {
    clearTimeout(timer);
  }
}

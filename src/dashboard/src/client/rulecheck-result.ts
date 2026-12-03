import { journalCaught } from "../journal";

export interface RulecheckFinding {
  ruleId: string;
  path: string;
  line: number;
  column: number;
  remediation: string;
}

export interface RulecheckSummary {
  rules: number;
  passed: number;
  failed: number;
  findings: RulecheckFinding[];
  policyDigest: string | null;
  version: string;
  error: string | null;
}

const PREFIX = "rulecheck-result: ";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function finding(value: unknown): RulecheckFinding | null {
  if (!record(value)) return null;
  const { ruleId, path, line, column, remediation } = value;
  if (typeof ruleId !== "string" || typeof path !== "string") return null;
  if (typeof line !== "number" || typeof column !== "number") return null;
  if (typeof remediation !== "string") return null;
  return { ruleId, path, line, column, remediation };
}

export function parseRulecheckResult(output: string): RulecheckSummary | null {
  const line = output
    .split("\n")
    .findLast((entry) => entry.startsWith(PREFIX))
    ?.slice(PREFIX.length);
  if (line === undefined) return null;
  let document: unknown;
  try {
    document = JSON.parse(line);
  } catch (caught) {
    journalCaught(caught, "rulecheck-result.parse", null);
    return null;
  }
  if (!record(document) || document["resultVersion"] !== 1) return null;
  const { exitCode, tools, policy, diagnostics, partial } = document;
  if (typeof exitCode !== "number" || !record(tools) || typeof tools["evaluator"] !== "string")
    return null;
  if (!record(policy) || !strings(policy["ruleIds"])) return null;
  if (!Array.isArray(document["findings"]) || !Array.isArray(diagnostics)) return null;
  const findings = document["findings"].map(finding);
  if (findings.some((entry) => entry === null)) return null;
  const listed = findings as RulecheckFinding[];
  const failing = new Set(listed.map((entry) => entry.ruleId));
  const unjudged = new Set(
    record(partial) && strings(partial["unevaluatedRuleIds"]) ? partial["unevaluatedRuleIds"] : [],
  );
  const rules = policy["ruleIds"].length;
  const passed = policy["ruleIds"].filter((id) => !failing.has(id) && !unjudged.has(id)).length;
  let error: string | null = null;
  if (exitCode === 2 || record(partial)) {
    const first = diagnostics.find(record);
    if (first && typeof first["message"] === "string")
      error =
        typeof first["ruleId"] === "string"
          ? `${first["ruleId"]}: ${first["message"]}`
          : first["message"];
    else if (record(partial) && typeof partial["reason"] === "string")
      error = `The scan stopped (${partial["reason"]}) before ${unjudged.size} of ${rules} rules ran.`;
    else error = "rulecheck couldn't judge this head.";
  }
  return {
    rules,
    passed,
    failed: failing.size,
    findings: listed,
    policyDigest: typeof policy["sha256"] === "string" ? policy["sha256"] : null,
    version: tools["evaluator"],
    error,
  };
}

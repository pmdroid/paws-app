import type { PluginDefinition } from "./api";

export type RulecheckFinding = {
  path: string;
  line: number;
  column: number;
  ruleId: string;
  remediation: string;
  severity?: "P0" | "P1" | "P2" | "P3";
};

export type RulecheckResult = {
  outcome: "clean" | "findings" | "unjudged";
  findings: RulecheckFinding[];
  findingsOmitted?: number;
  baselineAllowed?: true;
  version: string | null;
  stderrTail: string;
  reason?: string;
};

/* Security: Paws supplies the work and attempt IDs, commits, digest of the base's .rulecheck tree
 * and hash of the saved report. The runner supplies only the bounded observation and tool version.
 * An adapter gets neither the rest of the report nor a way to authorize a baseline or a bypass. */
export type RulecheckAttempt = Readonly<{
  itemId: string;
  attemptId: string;
  base: string;
  head: string;
  rulesDigest: string;
}>;
export type RulecheckReceipt = RulecheckAttempt &
  Readonly<{
    format: 1;
    reportSha256: string;
    result: RulecheckResult;
  }>;

export interface RulecheckAdapter {
  readonly definition: PluginDefinition & {
    kind: "stage";
    name: "rulecheck";
    needs: readonly ["readCheckResults"];
  };
  readonly phase: "verify";
  readonly rulecheckReceiptVersion: 1;
  run(
    input: RulecheckAttempt,
    context: { readCheckResults(): Promise<{ rulecheck?: RulecheckReceipt } | undefined> },
  ): Promise<
    | { kind: "pass"; evidence: [] }
    | { kind: "blocked"; reason: string }
    | {
        kind: "send_back";
        findingsOmitted: number;
        findings: {
          severity: NonNullable<RulecheckFinding["severity"]>;
          location: string;
          explanation: string;
          evidence: string;
        }[];
        evidence: [];
      }
  >;
}

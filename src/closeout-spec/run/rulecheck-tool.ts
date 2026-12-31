type RulecheckFinding = {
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

const MISSING =
  "Rulecheck isn't installed on this runner; update the runner or pin it in mise.toml";
const TEXT = 300;
const KEPT = 20;
const tail = (text: string) => text.trimEnd().slice(-2000);
type Execution = {
  started: boolean;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
};

function readFindings(
  stdout: string,
  exitCode: 0 | 1,
): { findings: RulecheckFinding[]; findingsOmitted?: number } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || !("findings" in raw) || !Array.isArray(raw.findings))
    return undefined;
  // Why: Older runners returned just findings. When present the CLI envelope must agree with the process.
  if (
    ("resultVersion" in raw && raw.resultVersion !== 1) ||
    ("command" in raw && raw.command !== "check") ||
    ("exitCode" in raw && raw.exitCode !== exitCode) ||
    ("outcome" in raw && raw.outcome !== (exitCode === 0 ? "pass" : "violation"))
  )
    return undefined;
  const findings: RulecheckFinding[] = [];
  for (const entry of raw.findings.slice(0, KEPT)) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.path !== "string" ||
      !entry.path ||
      typeof entry.ruleId !== "string" ||
      !entry.ruleId ||
      (entry.remediation != null && typeof entry.remediation !== "string") ||
      !Number.isSafeInteger(entry.line ?? 0) ||
      !Number.isSafeInteger(entry.column ?? 0) ||
      entry.line < 0 ||
      entry.column < 0
    )
      return undefined;
    findings.push({
      path: entry.path.slice(0, TEXT),
      line: entry.line ?? 0,
      column: entry.column ?? 0,
      ruleId: entry.ruleId.slice(0, TEXT),
      remediation: (entry.remediation ?? "").slice(0, TEXT),
      ...(["P0", "P1", "P2", "P3"].includes(entry.severity) ? { severity: entry.severity } : {}),
    });
  }
  const omitted = raw.findings.length - findings.length;
  return { findings, ...(omitted > 0 ? { findingsOmitted: omitted } : {}) };
}

function unjudged(reason: string, version: string | null, stderr: string): RulecheckResult {
  return {
    outcome: "unjudged",
    findings: [],
    version,
    stderrTail: tail(stderr),
    reason: reason.slice(0, 2000),
  };
}

export const rulecheckRunner = {
  versionArgs: () => ["rulecheck", "--version"],
  args: (root: string, baseline?: string) => [
    "rulecheck",
    "check",
    "--root",
    root,
    "--format",
    "json",
    ...(baseline ? ["--baseline", baseline] : []),
  ],
  version(asked: Execution): string | RulecheckResult {
    if (!asked.started) return unjudged(MISSING, null, asked.stderr);
    const version = asked.stdout.trim().replace(/^rulecheck\s+/, "");
    if (
      asked.timedOut ||
      asked.truncated ||
      asked.exitCode !== 0 ||
      !version ||
      version.length > 128 ||
      /[\r\n]/.test(version)
    )
      return unjudged("Rulecheck's version could not be read", null, asked.stderr);
    return version;
  },
  result(ran: Execution, version: string, timeoutSeconds: number): RulecheckResult {
    const fail = (reason: string) => unjudged(reason, version, ran.stderr);
    if (!ran.started) return fail(MISSING);
    if (ran.timedOut) return fail(`Rulecheck ran past ${timeoutSeconds} seconds`);
    if (ran.exitCode === 2) return fail("Rulecheck couldn't judge this head");
    if (ran.exitCode !== 0 && ran.exitCode !== 1)
      return fail(`Rulecheck stopped with exit ${ran.exitCode}`);
    const parsed = ran.truncated ? undefined : readFindings(ran.stdout, ran.exitCode);
    if (!parsed || (ran.exitCode === 0) !== (parsed.findings.length === 0))
      return fail("Rulecheck's JSON result could not be read");
    return {
      outcome: ran.exitCode === 0 ? "clean" : "findings",
      ...parsed,
      version,
      stderrTail: tail(ran.stderr),
    };
  },
  unjudged,
  remediation: ({ path, line, column, ruleId, remediation }: RulecheckFinding) =>
    `${path}:${line}:${column} [${ruleId}] ${remediation}`,
  output(result: RulecheckResult) {
    return [
      result.outcome === "unjudged"
        ? `Rulecheck couldn't judge this head (${result.reason}).`
        : undefined,
      ...result.findings.map(
        (finding) =>
          `${finding.path}:${finding.line}:${finding.column} ${finding.ruleId}: ${finding.remediation}`,
      ),
      result.findingsOmitted ? `${result.findingsOmitted} more findings.` : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  },
};

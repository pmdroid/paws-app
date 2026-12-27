import { createHash } from "node:crypto";

type Row = Record<string, unknown>;
type Severity = "P0" | "P1" | "P2" | "P3";
export type SecurityFinding = {
  key: string;
  location: string;
  rule: string;
  explanation: string;
  severity: Severity;
};
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid report");
  return value as Row;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid report");
  return value;
}
function label(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    throw new Error("Invalid report label");
  return value;
}
function fingerprint(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Invariant: Never copy Match, Secret, author, commit message, advisory text or stderr.
export function secretFindings(report: string): SecurityFinding[] {
  const rows = JSON.parse(report) as unknown;
  return array(rows === null ? [] : rows).map((value) => {
    const row = object(value);
    const file = label(row.File);
    const rule = label(row.RuleID);
    const commit = row.Commit === "" || row.Commit === undefined ? "" : label(row.Commit);
    const line = row.StartLine;
    if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)
      throw new Error("Invalid secret location");
    return {
      key: fingerprint("secret", file, rule, commit, String(line)),
      location: `${file}:${line}`,
      rule,
      severity: "P0",
      explanation: `Potential secret (${rule}). Remove it and rotate the exposed credential; deleting it from the latest commit is not sufficient.`,
    };
  });
}

// Why: CycloneDX already carries calculated CVSS ratings.
export function packageFindings(report: string): SecurityFinding[] {
  const document = object(JSON.parse(report));
  if (document.bomFormat !== "CycloneDX") throw new Error("Invalid vulnerability report");
  const components = new Map(
    array(document.components ?? []).map((entry) => {
      const component = object(entry);
      return [label(component["bom-ref"]), component] as const;
    }),
  );
  const findings: SecurityFinding[] = [];
  for (const value of array(document.vulnerabilities ?? [])) {
    const vulnerability = object(value);
    const rule = label(vulnerability.id);
    const scores = array(vulnerability.ratings ?? [])
      .map(object)
      .flatMap(({ score }) =>
        typeof score === "number" && score >= 0 && score <= 10 ? [score] : [],
      );
    if (!scores.length) throw new Error("Vulnerability has no numerical severity");
    const score = Math.max(...scores);
    const severity = score >= 9 ? "P0" : score >= 7 ? "P1" : score >= 4 ? "P2" : "P3";
    for (const target of array(vulnerability.affects)) {
      const component = components.get(label(object(target).ref));
      if (!component) throw new Error("Vulnerable package was not identified");
      const name = label(component.name);
      const version = label(component.version);
      const purl = label(component.purl);
      // Invariant: Remove the version, not the npm scope.
      const family = purl.slice(0, purl.lastIndexOf("@"));
      if (!family) throw new Error("Missing package identity");
      const occurrences = array(object(component.evidence ?? {}).occurrences ?? []).map((entry) =>
        label(object(entry).location),
      );
      if (!occurrences.length) throw new Error("Vulnerable package has no location");
      for (const location of occurrences)
        findings.push({
          key: fingerprint("package", family, location, rule),
          location,
          rule,
          severity,
          explanation: `${name}@${version} has vulnerability ${rule} (CVSS ${score}). Upgrade to a fixed version, or remove the dependency.`,
        });
    }
  }
  return findings;
}
export function newFindings(
  head: readonly SecurityFinding[],
  base: readonly SecurityFinding[],
  accepted: readonly string[],
): SecurityFinding[] {
  const known = new Set([...base.map(({ key }) => key), ...accepted]);
  return head.filter(({ key }) => {
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
}

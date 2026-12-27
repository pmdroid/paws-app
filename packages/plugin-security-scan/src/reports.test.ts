import { expect, test } from "bun:test";
import { newFindings, packageFindings, secretFindings } from "./reports";
test("secret findings expose only location and rule", () => {
  const secret = "synthetic-example-secret";
  const rows = secretFindings(
    JSON.stringify([
      {
        File: "src/config.ts",
        RuleID: "generic-api-key",
        StartLine: 4,
        Commit: "beef",
        Secret: secret,
        Match: secret,
        Message: secret,
        Author: secret,
      },
    ]),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ location: "src/config.ts:4", severity: "P0" });
  expect(JSON.stringify(rows)).not.toContain(secret);
  expect(newFindings(rows, [], [rows[0]!.key])).toEqual([]);
  expect(newFindings(rows, rows, [])).toEqual([]);
});
function bom(score: number, version = "1.2.0", id = "CVE-2026-0001") {
  return JSON.stringify({
    bomFormat: "CycloneDX",
    components: [
      {
        "bom-ref": "p",
        name: "sample",
        version,
        purl: `pkg:npm/sample@${version}`,
        evidence: { occurrences: [{ location: "bun.lock" }] },
      },
    ],
    vulnerabilities: [{ id, ratings: [{ score }], affects: [{ ref: "p" }] }],
  });
}
test("package issues compare by identity, not version", () => {
  const high = packageFindings(bom(8.2));
  const low = packageFindings(bom(3.4, "1.2.0", "CVE-2026-0002"));
  expect(high[0]!.severity).toBe("P1");
  expect(low[0]!.severity).toBe("P3");
  expect(newFindings([...high, ...low], packageFindings(bom(8.2, "1.1.0")), [])).toEqual(low);
});
test("malformed or incomplete tool reports never become empty successful findings", () => {
  expect(() => secretFindings("{}")).toThrow();
  expect(() => packageFindings("{}")).toThrow();
  expect(() => packageFindings(bom(-1))).toThrow();
});

import { z } from "zod";

const Violation = z.object({
  rule: z.string().min(1).max(160),
  impact: z.enum(["minor", "moderate", "serious", "critical"]),
  element: z.string().min(1).max(2048),
  help: z.string().min(1).max(2048),
});

const Scan = z.array(Violation).max(1000);
type Violation = z.infer<typeof Violation>;
type ScanPage = Readonly<{
  path: string;
  status: number;
  result: unknown;
  screenshot: Blob;
}>;

export function comparePages(base: readonly ScanPage[], head: readonly ScanPage[]) {
  const previous = new Map(base.map((page) => [page.path, page]));
  const findings: (Violation & { page: string; screenshot: Blob })[] = [];
  const skipped: string[] = [];
  let checked = 0;
  let existing = 0;
  for (const page of head) {
    const before = previous.get(page.path);
    if (!before) throw new Error("Missing base response");
    if ([401, 403].includes(page.status) || [401, 403].includes(before.status)) {
      skipped.push(`${page.path}: sign-in required`);
      continue;
    }
    if (page.status === 404 && before.status >= 200 && before.status < 300) {
      skipped.push(`${page.path}: page removed`);
      continue;
    }
    if (page.status < 200 || page.status >= 300)
      throw new Error("Candidate page did not open successfully");
    if (before.status !== 404 && (before.status < 200 || before.status >= 300))
      throw new Error("Base page did not open successfully");
    const key = (violation: Violation) => JSON.stringify([violation.rule, violation.element]);
    const old = new Set(before.status === 404 ? [] : Scan.parse(before.result).map(key));
    const seen = new Set<string>();
    for (const violation of Scan.parse(page.result)) {
      const id = key(violation);
      if (seen.has(id)) continue;
      seen.add(id);
      if (old.has(id)) existing++;
      else findings.push({ ...violation, page: page.path, screenshot: page.screenshot });
    }
    checked++;
  }
  return { findings, skipped, checked, existing };
}

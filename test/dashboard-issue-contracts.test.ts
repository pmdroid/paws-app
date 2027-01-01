import { expect, test } from "bun:test";
import { z } from "zod";
import * as dashboard from "../src/dashboard";

const schema = dashboard.dashboardContracts.issue.responses[200];
function populated(node: z.core.JSONSchema.JSONSchema | boolean, key = ""): unknown {
  if (typeof node === "boolean") throw new Error(key);
  const choice = (node.oneOf ?? node.anyOf)?.findLast((option) => option.type !== "null");
  if (choice) return populated(choice, key);
  if (node.properties)
    return Object.fromEntries(
      Object.entries(node.properties).map(([name, child]) => [name, populated(child, name)]),
    );
  const record = node.additionalProperties;
  if (record)
    return Object.fromEntries(
      (node.required ?? ["fact"]).map((name) => [name, populated(record, name)]),
    );
  if (node.items && !Array.isArray(node.items)) return [populated(node.items)];
  if (node.type?.includes("number")) return key === "recommendedOption" ? 0 : 1;
  if (node.type === "boolean") return true;
  if (key === "url") return "https://example.test";
  if (key === "target") return "outbox:1";
  return node.const ?? node.enum?.[0] ?? "2026-01-01T00:00:00Z";
}
const url = "https://paws.test/api/issues/PAWS-1";

test("the issue route retains all populated fields from the dashboard reader", async () => {
  const detail = schema.parse(populated(z.toJSONSchema(schema)));
  const parsed = dashboard.parseIssueDetailResponse(detail);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.response).toMatchObject({
    sessionSearch: { hidden: true },
    issue: { visualReviews: [{ carried: [{ approvalId: "2026-01-01T00:00:00Z" }] }] },
    verdicts: [{ checks: [{ failedTests: { shown: [{ kind: "failed" }] } }] }],
    timeCost: { group: { vm: { rates: [{ hourlyMicros: 1 }] } } },
  });
  const point = parsed.response.verdicts[0]?.issueMatch?.points[0];
  expect(point?.choice?.decision).toBe("counts_as_met");
  const provider = { ...dashboard.fakeStatusProvider(), issue: () => detail };
  const response = await dashboard.handleStatusRequest(new Request(url), { provider });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual(parsed.response);
  const headers = { "If-None-Match": response!.headers.get("etag")! };
  const cached = await dashboard.handleStatusRequest(new Request(url, { headers }), { provider });
  expect(cached?.status).toBe(304);
});

test("invalid nested checks fail the schema", () => {
  const detail = schema.parse(populated(z.toJSONSchema(schema)));
  const verdict = detail.verdicts[0]!;
  const check = { ...verdict.checks[0], waiting: { kind: "other" } };
  const invalid = { ...detail, verdicts: [{ ...verdict, checks: [check] }] };
  expect(schema.safeParse(invalid).success).toBe(false);
});

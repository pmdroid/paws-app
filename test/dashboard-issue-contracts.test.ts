import { expect, test } from "bun:test";
import { z } from "zod";
import {
  dashboardContracts,
  fakeStatusProvider,
  handleStatusRequest,
  parseIssueDetailResponse,
} from "../src/dashboard";

const schema = dashboardContracts.issue.responses[200];
function populated(node: z.core.JSONSchema.JSONSchema | boolean, key = ""): unknown {
  if (typeof node === "boolean") throw new Error(key);
  const choice = (node.oneOf ?? node.anyOf)?.findLast((option) => option.type !== "null");
  if (choice) return populated(choice, key);
  if (node.properties)
    return Object.fromEntries(
      Object.entries(node.properties).map(([name, child]) => [name, populated(child, name)]),
    );
  const record = node.additionalProperties;
  if (record && node.required)
    return Object.fromEntries(node.required.map((name) => [name, populated(record, name)]));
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
  const parsed = parseIssueDetailResponse(detail);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.response).toMatchObject({
    issue: { visualReviews: [{ carried: [{ match: "identical" }] }] },
    verdicts: [{ checks: [{ failedTests: { shown: [{ kind: "failed" }] } }] }],
    timeCost: { group: { vm: { rates: [{ hourlyMicros: 1 }] } } },
  });
  const provider = { ...fakeStatusProvider(), issue: () => detail };
  const response = await handleStatusRequest(new Request(url), { provider });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual(parsed.response);
  const headers = { "If-None-Match": response!.headers.get("etag")! };
  expect((await handleStatusRequest(new Request(url, { headers }), { provider }))?.status).toBe(
    304,
  );
});

test("invalid nested checks fail the schema and missing issues keep the 404", async () => {
  const detail = schema.parse(populated(z.toJSONSchema(schema)));
  const verdict = detail.verdicts[0]!;
  const check = { ...verdict.checks[0], waiting: { kind: "other" } };
  expect(schema.safeParse({ ...detail, verdicts: [{ ...verdict, checks: [check] }] }).success).toBe(
    false,
  );
  const response = await handleStatusRequest(new Request(url), { provider: fakeStatusProvider() });
  expect(response?.status).toBe(404);
  expect(await response?.json()).toEqual({ error: "Not found" });
});

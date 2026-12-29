import { expect, test } from "bun:test";
import { z } from "zod";
import { httpContracts } from "../scripts/http-contracts";
import * as http from "../src/http-contract";
import { setJournalSink } from "../src/journal";
import { JsonBodyError } from "../src/webhook-body";
import { DASHBOARD_ROUTES } from "./dashboard-routes";

const registered = new Set(
  DASHBOARD_ROUTES.filter((e) => e.surface === "http").flatMap((e) =>
    e.method.split(" ").map((method) => method + " " + e.pattern),
  ),
);
function check(contracts: http.RouteContract[]) {
  for (const { method, path } of contracts)
    if (!registered.has(method + " " + path)) throw new Error(`Unregistered ${method} ${path}`);
  return http.openApi(contracts);
}

const path = "/api/runners/:id/vm-host";
const item = z.object({ name: z.string() });
const responses = { 200: item, 400: http.errorBody };
const get = http.route({ method: "GET", path, summary: "Read", responses });
const put = http.route({ method: "PUT", path, summary: "Save", request: item, responses });

test("all discovered contracts are registered and produce unique operations", async () => {
  const contracts = await httpContracts();
  expect(contracts.length).toBeGreaterThanOrEqual(7);
  expect(Object.values(check(contracts).paths).flatMap(Object.keys)).toHaveLength(contracts.length);
  expect(() => check([get, get])).toThrow("Duplicate");
  expect(() => check([{ ...get, path: "/api/missing" }])).toThrow("Unregistered");
  expect(() => check([{ ...get, method: "PATCH" }])).toThrow("Unregistered");
});

test("OpenAPI combines methods and documents request, path and status schemas", () => {
  const doc = check([get, put]);
  const methods = doc.paths["/api/runners/{id}/vm-host"]!;
  expect(doc.openapi).toBe("3.1.0");
  expect(methods.get?.parameters).toMatchObject([{ in: "path", name: "id", required: true }]);
  const save = methods.put!;
  const json = "application/json";
  expect(save.requestBody?.content[json].schema.required).toEqual(["name"]);
  expect(save.responses[200]!.content[json].schema.required).toEqual(["name"]);
  expect(save.responses[400]!.content[json].schema.required).toEqual(["error"]);
});

test("send strips extra fields and rejects mismatches in tests", async () => {
  const response = http.send(put, 400, { error: "Invalid", extra: true });
  expect(response.status).toBe(400);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.json()).toEqual({ error: "Invalid" });
  expect(Object.isFrozen(put)).toBe(true);
  expect(() => http.send(get, 200, {})).toThrow("http_contract_mismatch");
  expect(() => http.send(get, 201, {})).toThrow("http_contract_mismatch");
});

test("production journals only the route and paths and fails just that response", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const before = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const response = http.send(get, 200, { name: { value: "secret" } });
    expect(response.status).toBe(500);
    const error = "Paws built a response that doesn't match its contract.";
    expect(await response.json()).toEqual({ error });
    expect(lines[0]).toContain(`http_contract_mismatch route=GET ${path} issues=name`);
    expect(lines.join()).not.toContain("secret");
    expect(http.send(get, 200, { name: "ok" }).status).toBe(200);
  } finally {
    process.env.NODE_ENV = before;
    restore();
  }
});

test("readBody retains validation issues and reader limits", async () => {
  const headers = { "content-type": "application/json" };
  const read = (body: string, limit = 64) =>
    http.readBody(put, new Request("https://paws.test", { method: "PUT", headers, body }), limit);
  expect(await read('{"name":"Item","extra":1}')).toEqual({ name: "Item" });
  await expect(read("{}")).rejects.toMatchObject({ issues: [{ path: ["name"] }] });
  await expect(read("{")).rejects.toBeInstanceOf(http.ContractBodyError);
  await expect(read("{}", 1)).rejects.toBeInstanceOf(JsonBodyError);
});

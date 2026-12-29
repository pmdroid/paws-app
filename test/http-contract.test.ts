import { expect, test } from "bun:test";
import { z } from "zod";
import { ContractBodyError, errorBody, openApi, readBody, route, send } from "../src/http-contract";
import { setJournalSink } from "../src/journal";
import { JsonBodyError } from "../src/webhook-body";

const item = z.object({ name: z.string() });
const get = route({
  method: "GET",
  path: "/api/items/:id",
  summary: "Read an item",
  responses: { 200: z.object({ items: z.array(item) }), 404: errorBody },
});
const put = route({
  method: "PUT",
  path: get.path,
  summary: "Save an item",
  request: item,
  responses: { 201: item, 400: errorBody },
});
const request = (body: string) =>
  new Request("https://paws.invalid/api/items/1", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body,
  });

test("send uses the status schema and only returns its parsed fields", async () => {
  expect(Object.isFrozen(put)).toBe(true);
  expect(Object.isFrozen(put.responses)).toBe(true);
  const saved = send(put, 201, { name: "Item", private: true });
  expect(saved.status).toBe(201);
  expect(await saved.json()).toEqual({ name: "Item" });
  expect(await send(put, 400, { error: "Invalid", name: "Item" }).json()).toEqual({
    error: "Invalid",
  });
});

const mismatch = () => send(get, 200, { items: [{ name: { value: "secret" } }] });

test("a response mismatch or undeclared status fails the test", () => {
  expect(mismatch).toThrow("http_contract_mismatch route=GET /api/items/:id issues=items.0.name");
  expect(() => send(get, 201, {})).toThrow("http_contract_mismatch");
});

test("production journals only the route and paths and fails just that response", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const before = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const response = mismatch();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Paws built a response that doesn't match its contract.",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "http_contract_mismatch route=GET /api/items/:id issues=items.0.name",
    );
    expect(lines[0]).not.toContain("secret");
    expect(send(get, 200, { items: [] }).status).toBe(200);
  } finally {
    process.env.NODE_ENV = before;
    restore();
  }
});

test("readBody parses bounded JSON and preserves schema issues and reader errors", async () => {
  expect(await readBody(put, request('{"name":"Item","extra":1}'), 64)).toEqual({ name: "Item" });
  await expect(readBody(put, request("{}"), 64)).rejects.toMatchObject({
    issues: [{ path: ["name"] }],
  });
  await expect(readBody(put, request("{"), 64)).rejects.toBeInstanceOf(ContractBodyError);
  await expect(readBody(put, request("{}"), 1)).rejects.toBeInstanceOf(JsonBodyError);
});

test("OpenAPI combines methods, converts path parameters and describes each status", () => {
  const json = {
    content: { "application/json": { schema: { properties: { name: { type: "string" } } } } },
  };
  const failure = {
    content: { "application/json": { schema: { properties: { error: { type: "string" } } } } },
  };
  const doc = openApi([get, put]);
  expect(doc.openapi).toBe("3.1.0");
  const path = doc.paths["/api/items/{id}"]!;
  expect(path.get).toMatchObject({
    summary: get.summary,
    parameters: [{ in: "path", name: "id", required: true }],
    responses: { 200: { description: "HTTP 200" }, 404: failure },
  });
  expect(path.get).not.toHaveProperty("requestBody");
  expect(path.put).toMatchObject({ requestBody: json, responses: { 201: json, 400: failure } });
});

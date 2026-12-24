import { test, expect } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { callHelper, manageHelpers } from "../src/helper-models";
import { readSecretSteps } from "../src/db";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const key = "secret-never-shown";
const input = {
  workspaceId: "one",
  purpose: "classify" as const,
  prompt: "secret prompt",
  signal: new AbortController().signal,
};
const output = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 6, noCache: 6, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  },
  warnings: [],
});
async function setup() {
  const { db: store, close } = await tempStore();
  await store.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspace)
        .values(["one", "two"].map((id) => ({ id, name: id, createdAt: 1 }))),
    ),
  );
  const host = {
    store,
    secretsDir: tempHome(),
    check: async (_: string, value: string) => value === key,
  };
  const request = async (method: string, body?: unknown, role: "member" | "admin" = "admin") => {
    const principal = { workspaceId: "one", userId: "user", authenticatedAt: 1, teamIds: [], role };
    const result = await manageHelpers(
      new Request("http://localhost/api/settings/helpers", { method, body: JSON.stringify(body) }),
      principal,
      host,
    );
    const text = await result.text();
    expect(text).not.toContain(key);
    return { ...JSON.parse(text), code: result.status };
  };
  return { host, request, close };
}
test("only admins configure a checked workspace key and usage includes schema retries", async () => {
  const { host, request, close } = await setup();
  try {
    const model = new MockLanguageModelV4({
      doGenerate: [output("answer"), output('{"answer":1}'), output("{}"), output("{}")],
    });
    const call = (schema?: z.ZodType) =>
      schema
        ? callHelper({ ...host, model }, { ...input, schema })
        : callHelper({ ...host, model }, input);
    expect((await request("GET", undefined, "member")).code).toBe(403);
    expect((await request("PUT", { revision: 0, key: "bad" })).code).toBe(400);
    expect(await call()).toEqual({ reason: "no-key" });
    expect(await request("PUT", { revision: 0, key, enabled: false })).toMatchObject({
      status: "off",
      limit: 10000000,
      model: "claude-haiku-5-5",
    });
    expect((await host.store.run((q) => readSecretSteps(q, "helper-one")))?.value).not.toContain(
      key,
    );
    expect(await call()).toEqual({ reason: "off" });
    expect((await request("PUT", { revision: 1, model: key })).code).toBe(400);
    for (const provider of ["openai", "openrouter"]) {
      for (const blank of [undefined, "", " "])
        expect((await request("PUT", { revision: 1, provider, key, model: blank })).code).toBe(400);
    }
    expect((await request("PUT", { revision: 0, enabled: true })).code).toBe(409);
    await request("PUT", { revision: 1, enabled: true, limit: 40 });
    expect(await callHelper({ ...host, model }, { ...input, workspaceId: "two" })).toEqual({
      reason: "no-key",
    });
    expect(await callHelper({ ...host, model }, { ...input, signal: AbortSignal.abort() })).toEqual(
      { reason: "cancelled" },
    );
    expect(await call()).toEqual({ answer: "answer" });
    const schema = z.object({ answer: z.number() });
    expect(await call(schema)).toEqual({ answer: { answer: 1 } });
    expect(await call(schema)).toEqual({ reason: "invalid-answer" });
    expect(await call()).toEqual({ reason: "limit" });
    expect(model.doGenerateCalls).toHaveLength(4);
    expect(await request("GET")).toMatchObject({ status: "limit", used: 40 });
    const rows = await host.store.run((q) => q.all(q.orm.select().from(q.t.helperUsage)));
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain(input.prompt);
    expect((await request("DELETE", { revision: 2 })).configured).toBe(false);
  } finally {
    await close();
  }
});
test("only direct provider URLs are attempted and refused keys stay blocked until checked", async () => {
  const { host, request, close } = await setup();
  try {
    const urls: string[] = [];
    let status = 429,
      revision = 0;
    const send = async (url: unknown) => {
      urls.push(new URL(String(url)).hostname);
      return Response.json({ error: { message: key } }, { status });
    };
    const call = () => callHelper({ ...host, fetch: send as typeof fetch }, input);
    for (const [provider, domain] of [
      ["anthropic", "api.anthropic.com"],
      ["openai", "api.openai.com"],
      ["openrouter", "openrouter.ai"],
    ] as const) {
      expect(
        (await request("PUT", { key, provider, model: "test", revision: revision++ })).status,
      ).toBe("ready");
      expect(await call()).toEqual({ reason: "unavailable" });
      expect(urls.splice(0)).toEqual([domain, domain]);
      status = 503;
    }
    status = 401;
    expect(await call()).toEqual({ reason: "refused" });
    expect(await call()).toEqual({ reason: "refused" });
    expect(urls).toHaveLength(1);
    expect((await request("POST", { revision: 4 })).status).toBe("ready");
  } finally {
    await close();
  }
});
test("four admitted calls share capacity across workers", async () => {
  const { host, request, close } = await setup();
  const gate = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  let running = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      if (++running === 4) ready.resolve();
      await gate.promise;
      return output("ok");
    },
  });
  const call = () => callHelper({ ...host, model }, input);
  try {
    await request("PUT", { revision: 0, key });
    const pending = Promise.all([call(), call(), call(), call()]);
    await ready.promise;
    expect(await call()).toEqual({ reason: "busy" });
    gate.resolve();
    await pending;
    expect(await call()).toEqual({ answer: "ok" });
  } finally {
    gate.resolve();
    await close();
  }
});

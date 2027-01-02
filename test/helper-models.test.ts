import { eq } from "drizzle-orm";
import { embedSessions, sessionHostTools } from "../src/session-search";
import { SESSION_RULES_VERSION } from "../src/runner-transcripts";
import { insertWorkItemSteps, insertWorkStartSteps } from "./pglite-fixtures";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mockGeneration } from "./mock-helper-model";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";
import { createAccountManagement, recheckWorkspaceKeys } from "../src/account-management";
import {
  readSecretSteps,
  readSettingSteps,
  updateSettingSteps,
  setSessionHiddenSteps,
  recordWorkspaceKeyFailureSteps,
  setWorkspacePluginSwitchSteps,
  workspaceProviderKeySteps,
} from "../src/db";
import { postgresDb } from "../src/db/db";
import {
  callHelper,
  manageHelpers,
  embedSessionText,
  sessionEmbeddingProfileSteps,
} from "../src/helper-models";
import { DEFAULT_HELPER_PROVIDER } from "../src/plugins";
import { setJournalSink } from "../src/journal";
import type { WorkspacePrincipal } from "../src/workspace";
import { TEST_AGENTS } from "./agent-facts";
import { tempHome, policyFixtureRepo } from "./helpers";
import { createProbeCollection } from "../src/probe-collector";
import { savePluginValues } from "./plugin-values";
import suggestionPlugin from "../packages/plugin-rule-suggestions/src";
import { getJob } from "../src/db";
import { REPOSITORY } from "./runner-slot-fixture";
import { inferenceModels, TEST_INFERENCE, testInferenceProviders } from "./inference-catalogue";
import { tempStore } from "./pglite";
import { ownAgents } from "./plugin-sources";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { waitFor } from "./wait-for";

const key = "sk-never-shown";
const journaled: string[] = [];
let restoreJournal: () => void;
beforeEach(() => (restoreJournal = setJournalSink((line) => journaled.push(line))));
afterEach(() => {
  restoreJournal();
  expect(journaled.splice(0).join("\n")).not.toContain("sk-");
});

const output = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 6, noCache: 6, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  },
  warnings: [],
});

/* Why: The three packages with the addresses that they name, and one provider that core never heard of. */
const CATALOGUE = {
  defaultHelperProvider: DEFAULT_HELPER_PROVIDER,
  agent: TEST_INFERENCE.agent,
  providers: [
    ...[anthropic(), openai(), openrouter()].map(({ definition, label, endpoints, helpers }) => ({
      helpers,
      name: definition.name,
      label,
      endpoints: endpoints!,
    })),
    {
      name: "west",
      label: "West",
      helpers: {
        text: openrouter().helpers!.text.filter(({ format }) => format === "openai-chat"),
        embeddings: {
          ...openrouter().helpers!.embeddings!,
          models: [
            { id: "west-vector-v2", dimensions: 1536 },
            { id: "other-size", dimensions: 3072 },
          ],
        },
      },
      endpoints: { "openai-chat": "https://west.example/v1" },
    },
  ],
};

async function setup() {
  const { db, close } = await tempStore();
  const store = postgresDb(db.orm, TEST_AGENTS, undefined, undefined, undefined, CATALOGUE);
  const secretsDir = tempHome();
  const { workspace, userId } = await workspaceWithRunners(store);
  const workspaceId = workspace.id;
  const admin: WorkspacePrincipal = {
    workspaceId,
    userId,
    role: "admin",
    teamIds: [],
    authenticatedAt: 1,
  };
  const host = { store, secretsDir };
  const checked = testInferenceProviders([key, "sk-next"], CATALOGUE);
  const agents = ownAgents();
  let clock = 0;
  const now = () => Date.now() + clock;
  const { providers: inferenceProviders } = checked;
  const accounts = createAccountManagement({
    ...host,
    ...{ providers: agents, agents: () => agents, inferenceProviders, now },
    canRunWork: async () => true,
  });
  const account = async (method: string, path: string, body?: unknown) => {
    const response = (await accounts(
      new Request(`https://paws.invalid/api/runners/agent-accounts/${path}`, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      admin,
    ))!;
    const text = await response.text();
    expect(text).not.toContain("sk-");
    return { code: response.status, ...JSON.parse(text) };
  };
  const saveKey = async (provider: string, value = key, path = "workspace/provider-keys") =>
    expect((await account("PUT", `${path}/${provider}`, { key: value })).code).toBe(200);
  const request = async (method: string, body?: unknown, role: "member" | "admin" = "admin") => {
    const result = await manageHelpers(
      new Request("http://localhost/api/settings/helpers", { method, body: JSON.stringify(body) }),
      { ...admin, role },
      host,
    );
    const text = await result.text();
    expect(text).not.toContain("sk-");
    return { ...JSON.parse(text), code: result.status };
  };
  const helpers = () => request("GET");
  const change = async (patch: object) =>
    request("PUT", { revision: (await helpers()).revision, ...patch });
  const input = {
    workspaceId,
    purpose: "classify" as const,
    prompt: "secret prompt",
    signal: new AbortController().signal,
  };
  const keyState = async (provider: string) =>
    (await account("GET", "payer")).keys.find((row: { name: string }) => row.name === provider)
      .state;
  const recheck = async (send?: typeof fetch, afterMinutes = 11) => {
    clock += afterMinutes * 60_000;
    await recheckWorkspaceKeys({
      ...{ ...host, inferenceProviders, now },
      ...(send ? { fetch: send } : {}),
    });
  };
  const runOut = (provider: string, model: string | null, usedUp = true) =>
    store.transaction(function* (q) {
      const { accountIds } = yield* workspaceProviderKeySteps(q, workspaceId, provider);
      for (const accountId of accountIds)
        yield* recordWorkspaceKeyFailureSteps(q, {
          ...{ accountId, usedUp, model },
          ...{ startedAt: now() + 1, now: now() },
        });
    });
  const turn = (id: string, enabled: boolean, expectedRevision: number) =>
    store.transaction((q) =>
      setWorkspacePluginSwitchSteps(
        q,
        { workspaceId, userId },
        { id: "inference-provider:" + id, enabled, expectedRevision },
        1,
      ),
    );
  return {
    ...{ db, store, host, admin, account, saveKey, request, helpers, change, input, keyState },
    ...{ recheck, runOut, turn, close, checks: checked.checks },
  };
}

type Sent = {
  url: string;
  headers: Headers;
  body: { model: string; input?: string[]; encoding_format?: string };
};
/* Why: Stands in for every provider. Only `accepts` says which header it reads the key from. */
function vendor(answer: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const send = async (url: unknown, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    const call = {
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    };
    sent.push(call);
    return answer(call);
  };
  return { sent, fetch: send as typeof fetch };
}
const keyOf = ({ headers }: Sent) => ({
  own: headers.get("x-api-key"),
  bearer: headers.get("authorization"),
});
const REPLIES: Record<string, object> = {
  "/v1/messages": {
    ...{ type: "message", id: "m", model: "m", role: "assistant", stop_reason: "end_turn" },
    content: [{ type: "text", text: "hello" }],
    usage: { input_tokens: 6, output_tokens: 4 },
  },
  "/v1/responses": {
    ...{ id: "r", object: "response", created_at: 1, model: "m" },
    output: [
      {
        ...{ type: "message", role: "assistant", id: "o", status: "completed" },
        content: [{ type: "output_text", text: "hello", annotations: [] }],
      },
    ],
    usage: { input_tokens: 6, output_tokens: 4 },
  },
  "/v1/chat/completions": {
    ...{ id: "c", object: "chat.completion", created: 1, model: "m" },
    choices: [
      { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
  },
};
const refusal = (status = 401) => Response.json({ error: { message: `bad ${key}` } }, { status });

for (const [provider, url, header] of [
  ["anthropic", "https://api.anthropic.com/v1/messages", "x-api-key"],
  ["openai", "https://api.openai.com/v1/responses", "authorization"],
  ["openrouter", "https://openrouter.ai/api/v1/messages", "authorization"],
  ["west", "https://west.example/v1/chat/completions", "authorization"],
] as const)
  test(`helpers of ${provider} work with the workspace's key at the address of its plugin`, async () => {
    const f = await setup();
    try {
      await f.saveKey(provider);
      const offered = await f.helpers();
      expect(offered.status).toBe("no-provider");
      const ready = offered.providers.filter((row: { state: string }) => row.state === "ready");
      expect(ready.map((row: { name: string }) => row.name)).toEqual([provider]);
      expect(await f.change({ provider, model: "test" })).toMatchObject({ status: "ready" });
      const { sent, fetch } = vendor((call) =>
        call.headers.get(header)?.endsWith(key)
          ? Response.json(REPLIES[/\/v1\/.*$/.exec(call.url)![0]])
          : refusal(),
      );
      expect(await callHelper({ ...f.host, fetch }, f.input)).toEqual({ answer: "hello" });
      expect(new Set(sent.map((call) => call.url))).toEqual(new Set([url]));
      expect(sent.at(-1)!.body.model).toBe("test");
      const { own, bearer } = keyOf(sent.at(-1)!);
      expect([own, bearer]).toEqual(header === "x-api-key" ? [key, null] : [null, `Bearer ${key}`]);
      expect(await f.keyState(provider)).toBe("ready");
      expect(await f.helpers()).toMatchObject({ used: 10 });
      const structured = vendor(() => {
        const body = JSON.stringify(REPLIES[/\/v1\/.*$/.exec(url)![0]]);
        return Response.json(JSON.parse(body.replace('"hello"', JSON.stringify('{"valid":true}'))));
      });
      const schema = z.object({ valid: z.boolean() });
      expect(
        await callHelper({ ...f.host, fetch: structured.fetch }, { ...f.input, schema }),
      ).toEqual({
        answer: { valid: true },
      });
      expect(JSON.stringify(structured.sent[0]!.body)).toContain("valid");
      expect(await f.helpers()).toMatchObject({ used: 20 });
      const full = vendor(() => refusal(413));
      expect(
        await callHelper(
          { ...f.host, fetch: full.fetch },
          { ...f.input, purpose: "probe_distill" },
        ),
      ).toEqual({ reason: "context-limit" });
    } finally {
      await f.close();
    }
  });

test("only admins choose among providers with a key, and the choice spends tokens until its limit", async () => {
  const f = await setup();
  try {
    const model = new MockLanguageModelV4({
      doGenerate: [output("answer"), output('{"answer":1}'), output("{}"), output("{}")],
    });
    const call = (schema?: z.ZodType) =>
      schema
        ? callHelper({ ...f.host, model: mockGeneration(model) }, { ...f.input, schema })
        : callHelper({ ...f.host, model: mockGeneration(model) }, f.input);
    expect((await f.request("GET", undefined, "member")).code).toBe(403);
    expect((await f.request("PUT", { revision: 0 }, "member")).code).toBe(403);
    expect(await f.helpers()).toMatchObject({
      status: "no-provider",
      provider: null,
      providers: ["Anthropic", "OpenAI", "OpenRouter", "West"].map((label) => ({
        ...{ name: label.toLowerCase(), label, models: [], state: "no-key" },
      })),
      limit: 10000000,
    });
    expect(await f.change({ provider: "west", model: "small" })).toMatchObject({
      code: 400,
      error: "no-key",
    });
    await f.saveKey("west");
    expect(await call()).toEqual({ reason: "no-provider" });
    expect(await f.change({ provider: "west" })).toMatchObject({ code: 400, error: "model" });
    expect(await f.change({ provider: "west", model: `x${key}` })).toMatchObject({
      code: 400,
      error: "model",
    });
    expect((await f.change({ key: "another" })).code).toBe(400);
    for (const method of ["POST", "DELETE"])
      expect((await f.request(method, { revision: 0 })).code).toBe(405);
    await f.store.run((q) => q.exec(inferenceModels("west", { model: "small" })(q)));
    expect((await f.helpers()).providers).toContainEqual({
      ...{
        embeddings: true,
        embeddingModels: ["west-vector-v2"],
        name: "west",
        label: "West",
        models: ["small"],
        state: "ready",
      },
    });
    expect(await f.change({ provider: "west", model: "unlisted" })).toMatchObject({
      code: 400,
      error: "model",
    });
    expect(
      await f.change({ provider: "west", model: "small", enabled: false, limit: 40 }),
    ).toMatchObject({ code: 200, status: "off", revision: 1 });
    expect(await call()).toEqual({ reason: "off" });
    expect((await f.request("PUT", { revision: 0, enabled: true })).code).toBe(409);
    expect(await f.change({ enabled: true })).toMatchObject({ status: "ready" });
    expect(
      await f.store.run((q) => readSecretSteps(q, "helper-" + f.input.workspaceId)),
    ).toBeNull();
    expect(
      await callHelper(
        { ...f.host, model: mockGeneration(model) },
        { ...f.input, signal: AbortSignal.abort() },
      ),
    ).toEqual({ reason: "cancelled" });
    expect(await call()).toEqual({ answer: "answer" });
    const schema = z.object({ answer: z.number() });
    expect(await call(schema)).toEqual({ answer: { answer: 1 } });
    expect(await call(schema)).toEqual({ reason: "invalid-answer" });
    expect(await call()).toEqual({ reason: "limit" });
    expect(model.doGenerateCalls).toHaveLength(4);
    expect(await f.helpers()).toMatchObject({ status: "limit", used: 40 });
    // Invariant: The limit is the helpers' own. The key goes on paying for coding work.
    expect(await f.keyState("west")).toBe("ready");
    const rows = await f.store.run((q) => q.all(q.orm.select().from(q.t.helperUsage)));
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain(f.input.prompt);
  } finally {
    await f.close();
  }
});

test("a key that the provider refuses shows on both pages until its check passes", async () => {
  const f = await setup();
  try {
    await f.saveKey("anthropic");
    await f.change({ provider: "anthropic", model: "test" });
    let status = 503;
    const { sent, fetch } = vendor(() => refusal(status));
    const call = () => callHelper({ ...f.host, fetch }, f.input);
    expect(await call()).toEqual({ reason: "unavailable" });
    expect(sent.splice(0)).toHaveLength(2);
    // Why: A 403 can be about one model, so it must not stop the coding work that uses the key.
    status = 403;
    expect(await call()).toEqual({ reason: "unavailable" });
    expect(await f.keyState("anthropic")).toBe("ready");
    sent.splice(0);
    status = 401;
    expect(await call()).toEqual({ reason: "refused" });
    expect(sent.map(keyOf)).toEqual([
      { own: key, bearer: null },
      { own: null, bearer: `Bearer ${key}` },
    ]);
    expect(await call()).toEqual({ reason: "refused" });
    expect(sent).toHaveLength(2);
    expect(await f.helpers()).toMatchObject({ status: "refused", label: "Anthropic" });
    expect(await f.keyState("anthropic")).toBe("refused");
    await f.recheck();
    expect(await f.helpers()).toMatchObject({ status: "ready" });
    expect(await f.keyState("anthropic")).toBe("ready");
  } finally {
    await f.close();
  }
});

/* Why: The answers of the three services to a key without credit, and what another says about one model. */
const NO_CREDIT = {
  anthropic: [400, "Your credit balance is too low to access the Anthropic API."],
  openai: [429, "You exceeded your current quota, please check your plan and billing details."],
  openrouter: [402, "This request requires more credits, or fewer max_tokens."],
} as const;

for (const provider of ["anthropic", "openai", "openrouter"] as const)
  test(`added credit at ${provider} is noticed by asking a paid model, and refused asks change nothing`, async () => {
    const f = await setup();
    try {
      await f.saveKey(provider);
      const seen = f.checks.length;
      await f.store.run((q) =>
        q.exec(
          inferenceModels(
            provider,
            { model: "free", price: 0 },
            { model: "cheap", price: 1 },
            { model: "worked", price: 9 },
            { model: "gone", price: 1, listed: false },
          )(q),
        ),
      );
      let funded = false;
      const { sent, fetch } = vendor(({ url }) => {
        const [status, message] = NO_CREDIT[provider];
        return funded
          ? Response.json(REPLIES[/\/v1\/.*$/.exec(url)![0]])
          : Response.json({ error: { message } }, { status });
      });
      await f.runOut(provider, "worked");
      expect(await f.keyState(provider)).toBe("used-up");
      await f.recheck(fetch, 9);
      expect(sent).toEqual([]);
      await f.recheck(fetch, 1);
      await f.recheck(fetch, 1);
      expect(sent.splice(0).map(({ body }) => body.model)).toEqual(["worked"]);
      expect(await f.keyState(provider)).toBe("used-up");
      funded = true;
      await f.recheck(fetch);
      expect(sent.splice(0).map(({ body }) => body.model)).toEqual(["worked"]);
      expect(await f.keyState(provider)).toBe("ready");
      await f.recheck(fetch);
      expect(sent).toEqual([]);
      // Why: The provider's own check accepts a key without credit, so it must not answer here.
      expect(f.checks).toHaveLength(seen);
    } finally {
      await f.close();
    }
  });

test("the credit check goes on to the next model only when the answer is about the model", async () => {
  const f = await setup();
  try {
    await f.saveKey("west");
    const asked = async (answer: (model: string) => Response) => {
      const { sent, fetch } = vendor(({ body }) => answer(body.model));
      await f.recheck(fetch);
      return sent.map(({ body }) => body.model);
    };
    // Why: A refusal that turns out to be missing credit must not pass the plain check either.
    await f.runOut("west", null, false);
    await f.runOut("west", null);
    expect(await asked(() => refusal(500))).toEqual([]);
    expect(await f.keyState("west")).toBe("used-up");
    await f.store.run((q) =>
      q.exec(
        inferenceModels(
          "west",
          { model: "unpriced" },
          { model: "dear", price: 9 },
          { model: "cheap", price: 1 },
        )(q),
      ),
    );
    for (const status of [401, 429, 500]) {
      expect(await asked(() => refusal(status))).toEqual(["cheap"]);
      expect(await f.keyState("west")).toBe("used-up");
    }
    expect(await asked(() => refusal(404))).toEqual(["cheap", "dear", "unpriced"]);
    expect(await f.keyState("west")).toBe("used-up");
    const answered = await asked((model) =>
      model === "cheap" ? refusal(404) : Response.json(REPLIES["/v1/chat/completions"]),
    );
    expect(answered).toEqual(["cheap", "dear"]);
    expect(await f.keyState("west")).toBe("ready");
  } finally {
    await f.close();
  }
});

test("a call ends with the key it began with, and the next one uses the replaced key", async () => {
  const f = await setup();
  try {
    await f.saveKey("west");
    await f.change({ provider: "west", model: "test" });
    const { sent, fetch } = vendor(async ({ headers }) => {
      if (headers.get("authorization") === "Bearer sk-next")
        return Response.json(REPLIES["/v1/chat/completions"]);
      // Why: The same millisecond can't tell which key came first.
      const failedAt = Date.now();
      await waitFor(() => Date.now() > failedAt);
      await f.saveKey("west", "sk-next");
      return refusal();
    });
    const call = () => callHelper({ ...f.host, fetch }, f.input);
    expect(await call()).toEqual({ reason: "refused" });
    expect(await f.keyState("west")).toBe("ready");
    expect(await call()).toEqual({ answer: "hello" });
    expect(sent.map((entry) => keyOf(entry).bearer)).toEqual([`Bearer ${key}`, "Bearer sk-next"]);
  } finally {
    await f.close();
  }
});

test("helpers stop with the reason when the provider goes, and never take a member's key", async () => {
  const f = await setup();
  try {
    const { sent, fetch } = vendor(() => Response.json(REPLIES["/v1/chat/completions"]));
    const call = () => callHelper({ ...f.host, fetch }, f.input);
    await f.saveKey("west", key, "provider-keys");
    expect(await f.account("GET", "payer")).toMatchObject({ payer: "member" });
    expect(await f.helpers()).toMatchObject({ status: "no-provider" });
    expect((await f.helpers()).providers).toContainEqual(
      expect.objectContaining({ name: "west", state: "no-key" }),
    );
    expect((await f.change({ provider: "west", model: "test" })).error).toBe("no-key");

    await f.saveKey("west");
    await f.change({ provider: "west", model: "test" });
    await f.turn("west", false, 0);
    expect(await call()).toEqual({ reason: "provider-off" });
    expect(await f.helpers()).toMatchObject({ status: "provider-off", label: "West" });
    await f.turn("west", true, 1);
    expect(await f.helpers()).toMatchObject({ status: "ready" });

    await f.account("DELETE", "workspace/provider-keys/west");
    expect(await call()).toEqual({ reason: "no-key" });
    // Why: An admin can still lower the limit or turn helpers off while the key is missing.
    expect(await f.change({ provider: "west", model: "test", limit: 5 })).toMatchObject({
      status: "no-key",
      limit: 5,
    });

    await f.saveKey("west");
    const without = {
      ...CATALOGUE,
      providers: CATALOGUE.providers.filter(({ name }) => name !== "west"),
    };
    const store = postgresDb(f.db.orm, undefined, undefined, undefined, undefined, without);
    expect(await callHelper({ ...f.host, fetch, store }, f.input)).toEqual({
      reason: "not-installed",
    });
    expect(sent).toEqual([]);
    expect(await call()).toEqual({ answer: "hello" });
  } finally {
    await f.close();
  }
});

test("four admitted calls share capacity across workers", async () => {
  const f = await setup();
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
  const call = () => callHelper({ ...f.host, model: mockGeneration(model) }, f.input);
  try {
    await f.saveKey("west");
    await f.change({ provider: "west", model: "test" });
    const pending = Promise.all([call(), call(), call(), call()]);
    await ready.promise;
    expect(await call()).toEqual({ reason: "busy" });
    gate.resolve();
    await pending;
    expect(await call()).toEqual({ answer: "ok" });
  } finally {
    gate.resolve();
    await f.close();
  }
});

const embeddingModel = "openai/text-embedding-3-small";
function vector(axis: number) {
  const result = Array<number>(1536).fill(0);
  result[axis] = 2;
  return result;
}

test("session embeddings use the helper route, explicit consent, shared limits and validated batch order", async () => {
  const f = await setup();
  try {
    const { workspaceId } = f.admin;
    const profile = () => f.store.run((q) => sessionEmbeddingProfileSteps(q, workspaceId));
    await f.saveKey("openrouter");
    await f.change({ provider: "openrouter", model: "test" });
    expect(await profile()).toBeNull();
    expect((await f.change({ embeddingModel: key })).code).toBe(400);
    expect((await f.change({ embeddingModel, limit: 12 })).code).toBe(200);
    const selected = (await profile())!;
    const input = { workspaceId, profile: selected, texts: ["one", "two"] };
    const answer = (data: unknown[]) => Response.json({ usage: { prompt_tokens: 4 }, data });
    const row = { index: 0, embedding: vector(0) };
    const responses = [
      answer([{ index: 1, embedding: vector(1) }, row]),
      answer([row, row]),
      answer([row, { index: 1, embedding: [1] }]),
    ];
    const { fetch, sent } = vendor(() => responses.shift()!);
    const run = () => embedSessionText({ ...f.host, fetch }, input);
    const result = await run();
    expect(result?.[0]?.[0]).toBe(1);
    expect(result?.[1]?.[1]).toBe(1);
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(keyOf(sent[0]!).bearer).toBe("Bearer " + key);
    expect(sent[0]?.body).toEqual({
      input: input.texts,
      model: embeddingModel,
      encoding_format: "float",
    });
    expect(await run()).toBeNull();
    expect(await run()).toBeNull();
    expect(await f.helpers()).toMatchObject({ used: 12, status: "limit" });
    expect(await run()).toBeNull();
    expect(await callHelper(f.host, f.input)).toEqual({ reason: "limit" });
    await f.saveKey("west");
    expect(await f.change({ provider: "west", model: "other", limit: 100 })).toMatchObject({
      embeddingModel: null,
    });
    expect(await run()).toBeNull();
    expect(sent).toHaveLength(3);
    await f.saveKey("anthropic");
    expect((await f.change({ provider: "anthropic", model: "test", embeddingModel })).code).toBe(
      400,
    );
    await f.change({ provider: "openrouter", model: "test", embeddingModel });
    const denied = vendor(() => refusal());
    expect(await embedSessionText({ ...f.host, fetch: denied.fetch }, input)).toBeNull();
    expect((await f.helpers()).status).toBe("refused");
  } finally {
    await f.close();
  }
});

test("hybrid session search backfills once, preserves exact lookups and degrades to local search", async () => {
  const f = await setup();
  try {
    const { workspaceId, userId } = f.admin;
    const repository = "acme/app";
    const scope = { workspaceId, repository };
    const bodies = ["The worker exhausted its deadline", "timeout retry_ms", "unrelated " + key];
    bodies.push(...Array.from({ length: 11 }, (_, i) => "roundtrip " + i));
    const fileList = "src/local_only.ts\nsrc/other.ts";
    bodies.push(fileList);
    await f.store.transaction(function* (q) {
      for (const itemId of ["current", "history", "private", "obsolete"]) {
        yield* insertWorkItemSteps(q, itemId);
        yield* insertWorkStartSteps(q, itemId, f.admin);
        if (itemId !== "private")
          yield* q.exec(
            q.orm
              .update(q.t.workItem)
              .set({ linearIssueId: null, linearIdentifier: null })
              .where(eq(q.t.workItem.id, itemId)),
          );
        yield* q.exec(
          q.orm.insert(q.t.workItemRepository).values({
            itemId,
            owner: "acme",
            repo: "app",
            remoteUrl: "https://github.com/acme/app.git",
          }),
        );
        if (itemId === "current") continue;
        yield* q.exec(
          q.orm.insert(q.t.sessionIndex).values({
            ...scope,
            itemId,
            state: "done",
            at: 1,
            revision: 1,
            rulesVersion: SESSION_RULES_VERSION - (itemId === "obsolete" ? 1 : 0),
          }),
        );
        yield* q.exec(
          q.orm.insert(q.t.sessionPassage).values(
            (itemId === "history" ? bodies : ["other " + itemId]).map((body, seq) => ({
              ...scope,
              itemId,
              body,
              id: itemId + seq,
              seq,
              at: seq === 0 ? 100 : seq,
              paths: ["src/t.ts"],
              kind: body === fileList ? ("change" as const) : ("person" as const),
            })),
          ),
        );
      }
    });
    let fail = false;
    const { fetch, sent } = vendor(({ body }) => {
      if (fail) return refusal(503);
      const input = body.input!;
      return Response.json({
        usage: { total_tokens: 7 },
        data: input.map((text, index) => ({
          index,
          embedding: vector(
            text.startsWith("roundtrip")
              ? 2
              : text === "timeout retry_ms" || text.startsWith("unrelated")
                ? 1
                : 0,
          ),
        })),
      });
    });
    const host = { ...f.host, fetch };
    const job = {
      ...host,
      readConfig: async () => ({}),
      download: async () => Buffer.alloc(0),
      log: (line: string) => {
        throw new Error(line);
      },
    };
    const tools = sessionHostTools({
      ...host,
      repository,
      item: { id: "current", sessionKey: null },
      starter: async () => f.admin,
      clientId: async () => "client",
    });
    const find = async (words: string, filters: object = {}) => {
      const result = await tools.call("session_search", { words, ...filters });
      expect("isError" in result).toBe(false);
      return JSON.parse(result.text).passages.map((r: { text: string }) => r.text);
    };
    await f.saveKey("openrouter");
    await f.change({ provider: "openrouter", model: "test" });
    await embedSessions(job);
    expect(await find("request stalled")).toEqual([]);
    expect(sent).toHaveLength(0);
    await f.change({ embeddingModel });
    await embedSessions({ ...job, readConfig: async () => ({ error: "unavailable" }) });
    expect(sent).toHaveLength(0);
    await embedSessions(job);
    await embedSessions(job);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]?.body)).not.toContain(key);
    expect(JSON.stringify(sent[0]?.body)).not.toContain("obsolete");
    expect(sent[0]?.body.input).not.toContain(fileList);
    expect(await find("local_only", { path: "src/t.ts" })).toContain(fileList);
    expect(await find("request stalled")).toEqual([bodies[0]]);
    expect(await find("timeout")).toEqual([bodies[1], bodies[0]]);
    expect(await find("why timeout")).toEqual([bodies[0], bodies[1]]);
    expect(await find("retry_ms")).toEqual([bodies[1], bodies[0]]);
    expect(await find("deadline")).toEqual([bodies[0]]);
    const count = sent.length;
    expect(await find("request stalled", { path: "elsewhere" })).toEqual([]);
    expect(await find("request stalled", { commit: "abcdef0" })).toEqual([]);
    expect(await find(key)).toEqual(["unrelated [redacted]"]);
    await tools.call("session_read", { session: "history" });
    await tools.call("session_search", { path: "src/t.ts" });
    expect(sent).toHaveLength(count);
    const paged = { words: "roundtrip" };
    const first = JSON.parse((await tools.call("session_search", paged)).text);
    expect(first.passages).toHaveLength(10);
    expect(first.next).toBeString();
    expect(await find(paged.words, { next: first.next })).toEqual(["roundtrip 0"]);
    fail = true;
    expect("isError" in (await tools.call("session_search", { ...paged, next: first.next }))).toBe(
      true,
    );
    const local = JSON.parse((await tools.call("session_search", paged)).text);
    expect(await find("timeout")).toEqual([bodies[1]]);
    fail = false;
    const requests = sent.length;
    expect(await find(paged.words, { next: local.next })).toEqual(["roundtrip 0"]);
    expect(sent).toHaveLength(requests);
    await f.change({ embeddingModel: null });
    const all = () => f.store.run((q) => q.all(q.orm.select().from(q.t.sessionPassage)));
    expect((await all()).every((row) => row.embedding === null)).toBe(true);
    expect(await find("request stalled")).toEqual([]);
    await f.change({ embeddingModel });
    const racing = vendor(async (call) => {
      await embedSessions(job);
      await f.store.transaction((q) =>
        setSessionHiddenSteps(q, { ...scope, itemId: "history" }, true, userId, 2),
      );
      const input = call.body.input!;
      return Response.json({ data: input.map((_, index) => ({ index, embedding: vector(0) })) });
    });
    const before = sent.length;
    await embedSessions({ ...job, fetch: racing.fetch });
    expect(racing.sent).toHaveLength(1);
    expect(sent).toHaveLength(before);
    expect((await all()).some((row) => row.itemId === "history")).toBe(false);
    expect(await find("request stalled")).toEqual([]);
  } finally {
    await f.close();
  }
});

test("only an authorized collection spends helper budget, and cancellation preserves the last successful collection", async () => {
  const f = await setup();
  try {
    await f.saveKey("west");
    expect(await f.change({ provider: "west", model: "small", limit: 10 })).toMatchObject({
      status: "ready",
    });
    const { workspaceId, userId } = f.admin;
    const plugin = suggestionPlugin();
    await savePluginValues(f.store, plugin.definition, workspaceId, { enabled: true });
    const repo = policyFixtureRepo(tempHome());
    await Bun.write(repo + "/AGENTS.md", "Keep the API independent of dashboard code.");
    for (const args of [
      ["add", "AGENTS.md"],
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Guidance",
      ],
    ]) {
      expect(Bun.spawnSync(["git", "-C", repo, ...args]).exitCode).toBe(0);
    }
    const main = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();
    const model = new MockLanguageModelV4({
      doGenerate: [
        output(
          JSON.stringify({
            candidates: [
              {
                id: "api-boundary",
                decidable: true,
                summary: "Keep dashboard imports out of the API.",
                sources: [{ source: "S1", line: 1 }],
              },
            ],
          }),
        ),
      ],
    });
    const options = {
      ...f.host,
      model: mockGeneration(model),
      plugin: () => plugin,
      pawsRoot: repo,
      clientId: async () => "",
      locate: () => ({
        repository: { owner: "pmdroid", repo: "paws-app", remoteUrl: "" },
        local: { path: repo + "/.git", ref: "refs/heads/main" },
      }),
    };
    const service = createProbeCollection(options);
    const actor = { workspaceId, userId, repository: REPOSITORY };
    const collect = async () => {
      const reply = await service.start(actor);
      expect(reply.status).toBe(202);
      return (await getJob(f.store, (reply.body as { jobId: number }).jobId))!;
    };
    const job = await collect();
    await service.run(job.payload, f.input.signal, job.id);
    await service.run(job.payload, f.input.signal, job.id);
    const read = { ...actor, action: "read" };
    expect((await service.start(read)).body).toMatchObject({
      collection: {
        main,
        included: 1,
        omitted: 0,
        candidates: [{ id: "api-boundary", sources: [{ url: "AGENTS.md#L1" }] }],
      },
    });
    expect((await service.start(actor)).body).toMatchObject({
      error: expect.stringContaining("budget"),
    });
    await f.change({ limit: 50 });
    const next = await collect();
    await expect(service.run(next.payload, AbortSignal.abort(), next.id)).rejects.toThrow(
      "cancelled",
    );
    expect((await service.start(read)).body).toMatchObject({
      message: "Collection cancelled.",
      collection: { main },
    });
    const internal = (text: string) => () => {
      throw new Error(text);
    };
    const general = "Collection failed. Check repository access and Background helpers.";
    for (const [locate, shown] of [
      [internal("connect ECONNREFUSED 192.0.2.1:5432"), general],
      [internal("Access changed."), general],
      [internal("Rule suggestion failed (secret)."), general],
      [() => null, "Repository unavailable."],
    ] as const) {
      const failing = createProbeCollection({ ...options, locate });
      const broken = await collect();
      await expect(failing.run(broken.payload, f.input.signal, broken.id)).rejects.toThrow(shown);
      expect((await service.start(read)).body).toMatchObject({ message: shown });
    }
    const off = await collect();
    await savePluginValues(f.store, plugin.definition, workspaceId, { enabled: false });
    await expect(service.run(off.payload, f.input.signal, off.id)).rejects.toThrow(
      "Access changed",
    );
    expect(model.doGenerateCalls).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a provider without an operation keeps the saved selection and doesn't run it", async () => {
  const f = await setup();
  try {
    const { workspaceId } = f.admin;
    const prior = {
      provider: "openai",
      model: "small",
      embeddingModel: "text-embedding-3-small",
      enabled: true,
      limit: 420,
      revision: 7,
    };
    const name = "helper-" + workspaceId;
    const raw = async () => JSON.parse((await f.store.run((q) => readSettingSteps(q, name)))!);
    await f.saveKey("openai");
    await f.store.transaction((q) => updateSettingSteps(q, name, () => JSON.stringify(prior)));
    const profile = (store = f.store) =>
      store.run((q) => sessionEmbeddingProfileSteps(q, workspaceId));
    const selected = (await profile())!;
    expect(await f.helpers()).toMatchObject({ ...prior, status: "ready" });
    const input = { workspaceId, profile: selected, texts: ["one"] };
    const { fetch, sent } = vendor(() =>
      Response.json({ data: [{ index: 0, embedding: vector(1) }] }),
    );
    for (const textOnly of [true, false]) {
      const before = {
        ...CATALOGUE,
        providers: CATALOGUE.providers.map((provider) =>
          provider.name !== "openai"
            ? provider
            : { ...provider, helpers: textOnly ? { text: provider.helpers!.text } : undefined },
        ),
      };
      const store = postgresDb(f.db.orm, TEST_AGENTS, undefined, undefined, undefined, before);
      const host = { ...f.host, store, fetch };
      const view = await manageHelpers(
        new Request("http://localhost/api/settings/helpers"),
        f.admin,
        host,
      );
      expect(await view.json()).toMatchObject({
        ...prior,
        status: textOnly ? "ready" : "no-helpers",
      });
      if (!textOnly) expect(await callHelper(host, f.input)).toEqual({ reason: "no-helpers" });
      expect(await profile(store)).toBeNull();
      expect(await embedSessionText(host, input)).toBeNull();
      expect(await raw()).toEqual(prior);
    }
    expect(sent).toHaveLength(0);
    expect((await embedSessionText({ ...f.host, fetch }, input))?.[0]?.[1]).toBe(1);
    expect(sent[0]?.url).toBe("https://api.openai.com/v1/embeddings");
    expect((await f.change({ limit: 400 })).used).toBe(3);
    expect(await raw()).toEqual({ ...prior, limit: 400, revision: 8 });
    await f.saveKey("west");
    expect(await f.change({ provider: "west", model: "small" })).toMatchObject({
      embeddingModel: null,
    });
    expect(await profile()).toBeNull();
    for (const stale of ["other-size", prior.embeddingModel, "unknown"])
      expect(await f.change({ embeddingModel: stale })).toMatchObject({
        code: 400,
        error: "embedding",
      });
    expect(await f.change({ embeddingModel: "west-vector-v2" })).toMatchObject({ code: 200 });
    expect((await raw()).embeddingModel).toBe("west-vector-v2");
    expect(await embedSessionText({ ...f.host, fetch }, input)).toBeNull();
    expect(
      (
        await embedSessionText({ ...f.host, fetch }, { ...input, profile: (await profile())! })
      )?.[0]?.[1],
    ).toBe(1);
    expect(sent[1]?.url).toBe("https://west.example/v1/embeddings");
    expect(sent[1]?.body.model).toBe("west-vector-v2");
    expect(sent).toHaveLength(2);
    expect(await f.change({ embeddingModel: null })).toMatchObject({
      embeddingModel: null,
      used: 6,
    });
    expect(await profile()).toBeNull();
  } finally {
    await f.close();
  }
});

test("redirects, cancelled requests and malformed embedding batches close each admission", async () => {
  const f = await setup();
  try {
    await f.saveKey("west");
    await f.change({ provider: "west", model: "small", embeddingModel: "west-vector-v2" });
    const redirect = vendor(() => Response.redirect("https://elsewhere.example", 307));
    expect(await callHelper({ ...f.host, fetch: redirect.fetch }, f.input)).toEqual({
      reason: "unavailable",
    });
    expect(redirect.sent.map((entry) => entry.url)).toEqual([
      "https://west.example/v1/chat/completions",
    ]);
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<Response>();
    const slow = vendor(() => {
      ready.resolve();
      return stalled.promise;
    });
    const pending = callHelper(
      { ...f.host, fetch: slow.fetch },
      { ...f.input, signal: controller.signal },
    );
    await ready.promise;
    controller.abort();
    expect(await pending).toEqual({ reason: "cancelled" });
    stalled.resolve(refusal());
    const { workspaceId } = f.admin;
    const profile = (await f.store.run((q) => sessionEmbeddingProfileSteps(q, workspaceId)))!;
    const row = { index: 0, embedding: vector(0) };
    const zero = Array<number>(1536).fill(0);
    const huge = vector(0);
    huge[0] = Number.MAX_VALUE;
    huge[1] = Number.MAX_VALUE;
    const dataSets = [
      [],
      [row],
      [row, { index: 2, embedding: vector(1) }],
      [row, { index: 1, embedding: zero }],
      [row, { index: 1, embedding: huge }],
      [row, { index: 1, embedding: [null, ...zero.slice(1)] }],
    ];
    for (const data of dataSets) {
      const { fetch } = vendor(() => Response.json({ data }));
      expect(
        await embedSessionText(
          { ...f.host, fetch },
          { workspaceId, profile, texts: ["one", "two"] },
        ),
      ).toBeNull();
    }
    const rows = await f.store.run((q) => q.all(q.orm.select().from(q.t.helperUsage)));
    expect(rows).toHaveLength(dataSets.length + 2);
    expect(rows.every((usage) => usage.activeUntil === null)).toBe(true);
    expect(await f.helpers()).toMatchObject({ status: "ready", used: dataSets.length * 6 });
    expect(journaled.join(" ")).not.toContain(f.input.prompt);
  } finally {
    await f.close();
  }
});

test("the default is OpenRouter only on first setup and every provider needs its own workspace API key", async () => {
  const f = await setup();
  try {
    const { fetch, sent } = vendor(({ url }) => Response.json(REPLIES[/\/v1\/.*$/.exec(url)![0]]));
    const call = () => callHelper({ ...f.host, fetch }, f.input);
    expect(await f.helpers()).toMatchObject({
      status: "no-provider",
      provider: null,
      defaultProvider: { name: "openrouter", label: "OpenRouter" },
    });
    // Security: A provider with a workspace plan login still needs its own API key.
    await f.store.run((q) =>
      q.exec(
        q.orm.insert(q.t.agentAccount).values({
          id: "west-plan",
          workspaceId: f.admin.workspaceId,
          agent: "opencode",
          label: "West plan",
          signInMethod: "west",
          auth: "subscription",
          createdAt: 1,
          updatedAt: 1,
        }),
      ),
    );
    expect(await f.change({ provider: "west", model: "small" })).toMatchObject({
      code: 400,
      error: "no-key",
    });
    await f.saveKey("west", "sk-next");
    expect(await f.change({ enabled: true, model: "small" })).toMatchObject({
      code: 400,
      error: "no-key",
    });
    await f.saveKey("openrouter", key, "provider-keys");
    expect(await f.change({ model: "small" })).toMatchObject({ code: 400, error: "no-key" });
    await f.saveKey("openrouter");
    expect(await call()).toEqual({ reason: "no-provider" });
    expect(await f.change({ limit: 9999 })).toMatchObject({ provider: null });
    expect(await call()).toEqual({ reason: "no-provider" });
    expect(sent).toHaveLength(0);
    expect(await f.change({ model: "small", enabled: true })).toMatchObject({
      status: "ready",
      provider: "openrouter",
      embeddingModel: null,
    });
    expect(await call()).toEqual({ answer: "hello" });
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/messages");
    expect(keyOf(sent[0]!).bearer).toBe("Bearer " + key);
    expect(await f.change({ embeddingModel })).toMatchObject({ code: 200 });
    expect(await f.change({ provider: "west", model: "small" })).toMatchObject({
      provider: "west",
      embeddingModel: null,
    });
    expect(await call()).toEqual({ answer: "hello" });
    expect(sent[1]?.url).toBe("https://west.example/v1/chat/completions");
    expect(keyOf(sent[1]!).bearer).toBe("Bearer sk-next");
    await f.change({ enabled: false });
    await f.account("DELETE", "workspace/provider-keys/west");
    expect(await f.change({ enabled: true })).toMatchObject({ code: 400, error: "no-key" });
    expect(await f.helpers()).toMatchObject({ provider: "west", enabled: false });
    expect(await call()).toEqual({ reason: "no-key" });
    expect(sent).toHaveLength(2);
  } finally {
    await f.close();
  }
});

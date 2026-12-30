import { afterEach, beforeEach, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";
import { createAccountManagement, recheckWorkspaceKeys } from "../src/account-management";
import {
  readSecretSteps,
  recordWorkspaceKeyFailureSteps,
  setWorkspacePluginSwitchSteps,
  workspaceProviderKeySteps,
} from "../src/db";
import { postgresDb } from "../src/db/db";
import { callHelper, manageHelpers } from "../src/helper-models";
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
  agent: TEST_INFERENCE.agent,
  providers: [
    ...[anthropic(), openai(), openrouter()].map(({ definition, label, endpoints }) => ({
      name: definition.name,
      label,
      endpoints: endpoints!,
    })),
    { name: "west", label: "West", endpoints: { "openai-chat": "https://west.example/v1" } },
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

type Sent = { url: string; headers: Headers; body: { model: string } };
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
        ? callHelper({ ...f.host, model }, { ...f.input, schema })
        : callHelper({ ...f.host, model }, f.input);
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
      ...{ name: "west", label: "West", models: ["small"], state: "ready" },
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
      await callHelper({ ...f.host, model }, { ...f.input, signal: AbortSignal.abort() }),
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
  const call = () => callHelper({ ...f.host, model }, f.input);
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
    const service = createProbeCollection({
      ...f.host,
      model,
      plugin: () => plugin,
      pawsRoot: repo,
      clientId: async () => "",
      locate: () => ({
        repository: { owner: "pmdroid", repo: "paws-app", remoteUrl: "" },
        local: { path: repo + "/.git", ref: "refs/heads/main" },
      }),
    });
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

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  loadSettings,
  readSlackAgentGate,
  resolveAgentProfiles,
  useSettingsStore,
  writeExperimentalSettings,
} from "../src/config";
import { ulid } from "../src/core";
import type { Db } from "../src/db";
import { handleSlackModelSettingsRequest } from "../src/settings";
import {
  fakeModelProvider,
  openSlackModelSettings,
  type FakeModelProvider,
  type ModelProvider,
  type SlackModelSettings,
  type SlackModelView,
} from "../src/slack-model";
import { tempHome } from "./helpers";
import { waitFor } from "./wait-for";
import { sqlRows, tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const ORIGIN = "http://127.0.0.1:8787";
const KEYS: Record<ModelProvider, string> = {
  anthropic: "sk-ant-SENTINEL-4e1f0c77",
  openai: "sk-proj-SENTINEL-91aa03d2",
  openrouter: "sk-or-SENTINEL-c0ffee11",
};
const MODELS: Record<ModelProvider, string> = {
  anthropic: "test-model-small",
  openai: "test-model-mini",
  openrouter: "vendor/test-model",
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type World = {
  db: Db;
  home: string;
  workspaceId: string;
  fake: FakeModelProvider;
  settings: SlackModelSettings;
  call(
    method: string,
    path: string,
    body?: unknown,
    role?: string,
  ): Promise<{ status: number; body: Record<string, unknown>; text: string }>;
  view(): Promise<SlackModelView>;
};

async function world(options: { slackAgent?: boolean } = {}): Promise<World> {
  const home = tempHome();
  const { db, close } = await tempStore();
  const saved = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => saved.release());
  if (options.slackAgent !== false) await writeExperimentalSettings(home, { slackAgent: true });
  const workspaceId = ulid();
  const adminId = ulid();
  await db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.workspace).values({
        id: workspaceId,
        linearOrganizationId: `org-${workspaceId}`,
        name: "Acme",
        createdAt: Date.now(),
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: adminId,
        linearUserId: `lin-${adminId}`,
        name: "Admin",
        email: "admin@acme.test",
      }),
    );
  });
  const fake = fakeModelProvider();
  const settings = openSlackModelSettings({
    db,
    secretsDir: join(home, "secrets"),
    enabled: async () => (await readSlackAgentGate(home)).enabled,
    fetch: fake.fetch,
  });
  const call: World["call"] = async (method, path, body, role = "admin") => {
    const response = (await handleSlackModelSettingsRequest(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { home, settings, workspaceId, csrfToken: "csrf", role, userId: adminId },
    ))!;
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text };
  };
  const view = async () =>
    (await call("GET", "/api/settings/slack-model")).body as unknown as SlackModelView;
  return { db, home, workspaceId, fake, settings, call, view };
}

async function configure(w: World, provider: ModelProvider, extra: object = {}) {
  const draft = await w.call("PUT", "/api/settings/slack-model", {
    expectedRevision: (await w.view()).revision,
    provider,
    model: MODELS[provider],
    privacyAcknowledged: true,
    ...extra,
  });
  expect(draft.status).toBe(200);
  const key = await w.call("PUT", "/api/settings/slack-model/key", {
    expectedRevision: (draft.body as SlackModelView).revision,
    key: KEYS[provider],
  });
  expect(key.status).toBe(200);
  return key.body as unknown as SlackModelView;
}

const check = (w: World) => w.call("POST", "/api/settings/slack-model/check", {});
const activate = async (w: World, agent: "api" | "runner") =>
  w.call("PUT", "/api/settings/slack-model/activation", {
    expectedRevision: (await w.view()).revision,
    agent,
  });

describe("Slack model settings", () => {
  test("missing setup stays on the runner and saving a draft calls no vendor", async () => {
    const w = await world();
    expect(await w.settings.route(w.workspaceId)).toEqual({ agent: "runner" });
    const empty = await w.view();
    expect(empty).toMatchObject({
      revision: 0,
      agent: "runner",
      effectiveAgent: "runner",
      provider: null,
      key: { saved: false },
      check: { state: "never" },
      canActivate: false,
    });

    const saved = await w.call("PUT", "/api/settings/slack-model", {
      expectedRevision: 0,
      provider: "anthropic",
      model: MODELS.anthropic,
      timeoutMs: 20_000,
      maxSteps: 4,
      maxInputTokens: 16_000,
      maxOutputTokens: 1_024,
      requestsPerHour: 30,
      tokensPerDay: 200_000,
      privacyAcknowledged: true,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      revision: 2,
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      limits: { timeoutMs: 20_000, maxSteps: 4, requestsPerHour: 30 },
    });
    await w.call("PUT", "/api/settings/slack-model/key", {
      expectedRevision: 2,
      key: KEYS.anthropic,
    });
    expect(w.fake.calls).toEqual([]);
    expect((await activate(w, "api")).status).toBe(409);
    expect(await w.settings.route(w.workspaceId)).toEqual({ agent: "runner" });

    const incomplete = await world();
    await incomplete.call("PUT", "/api/settings/slack-model", {
      expectedRevision: 0,
      provider: "openai",
    });
    expect((await check(incomplete)).body).toMatchObject({ ok: false, failure: "incomplete" });
    expect(incomplete.fake.calls).toEqual([]);
  });

  test("members can neither read, change nor check, and the switch hides every route", async () => {
    const w = await world();
    await configure(w, "openai");
    for (const [method, path, body] of [
      ["GET", "/api/settings/slack-model", undefined],
      ["PUT", "/api/settings/slack-model", { expectedRevision: 3, model: "other" }],
      ["PUT", "/api/settings/slack-model/key", { expectedRevision: 3, key: "sk-x-12345678" }],
      ["DELETE", "/api/settings/slack-model/key", { expectedRevision: 3 }],
      ["POST", "/api/settings/slack-model/check", {}],
      ["PUT", "/api/settings/slack-model/activation", { expectedRevision: 3, agent: "api" }],
    ] as const) {
      const response = await w.call(method, path, body, "member");
      expect(response.status).toBe(403);
      expect(response.text).not.toContain(KEYS.openai);
      expect(response.text).not.toContain(MODELS.openai);
    }
    expect(w.fake.calls).toEqual([]);
    expect((await w.view()).revision).toBe(3);

    await writeExperimentalSettings(w.home, { slackAgent: false });
    expect((await w.call("GET", "/api/settings/slack-model")).status).toBe(404);
    expect((await check(w)).status).toBe(404);
    expect(await w.settings.route(w.workspaceId)).toEqual({ agent: "runner" });
    expect(w.fake.calls).toEqual([]);
  });

  for (const provider of ["anthropic", "openai", "openrouter"] as const)
    test(`${provider} passes a synthetic tool check and then activates`, async () => {
      const w = await world();
      await configure(w, provider, provider === "openrouter" ? { zeroDataRetention: true } : {});
      expect((await activate(w, "api")).status).toBe(409);

      const passed = await check(w);
      expect(passed.body).toMatchObject({ ok: true, failure: null });
      expect(w.fake.calls).toHaveLength(1);
      const [sent] = w.fake.calls;
      expect(sent!.url).toBe((passed.body.view as SlackModelView).endpoint!);
      expect(JSON.stringify(sent!.headers)).toContain(KEYS[provider]);
      expect(sent!.body.model).toBe(MODELS[provider]);
      expect(sent!.body.messages).toEqual([
        { role: "user", content: "Call the paws_connection_check tool with ok set to true." },
      ]);
      expect(sent!.body.models).toBeUndefined();
      if (provider === "anthropic")
        expect(sent!.body.tool_choice).toEqual({ type: "tool", name: "paws_connection_check" });
      else
        expect(sent!.body.tool_choice).toEqual({
          type: "function",
          function: { name: "paws_connection_check" },
        });
      if (provider === "openai") expect(sent!.body.store).toBe(false);
      if (provider === "openrouter")
        expect(sent!.body.provider).toEqual({
          data_collection: "deny",
          allow_fallbacks: false,
          require_parameters: true,
          zdr: true,
        });
      expect(passed.text).not.toContain(KEYS[provider]);

      const on = await activate(w, "api");
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({ agent: "api", effectiveAgent: "api" });
      expect(await w.settings.route(w.workspaceId)).toMatchObject({
        agent: "api",
        provider,
        model: MODELS[provider],
      });
      expect((await activate(w, "runner")).body).toMatchObject({ effectiveAgent: "runner" });
    });

  test("failures name a safe reason and never echo the key or the vendor's message", async () => {
    const w = await world();
    await configure(w, "openrouter");
    const vendor = `upstream says key ${KEYS.openrouter} is internal-secret-text`;
    const cases = [
      [{ kind: "error", status: 401, message: vendor }, "rejected_key"],
      [{ kind: "error", status: 403, message: vendor }, "forbidden"],
      [{ kind: "error", status: 402, message: vendor }, "billing"],
      [{ kind: "error", status: 429, message: vendor }, "rate_limited"],
      [{ kind: "error", status: 400, message: `${vendor}: not a valid model ID` }, "unknown_model"],
      [
        { kind: "error", status: 404, message: "No endpoints found that support tool use" },
        "tools_unsupported",
      ],
      [{ kind: "error", status: 503, message: vendor }, "provider_error"],
      [{ kind: "text" }, "no_tool_call"],
      [{ kind: "tool_call", model: "other-vendor/fallback-model" }, "model_mismatch"],
      [{ kind: "tool_call", model: "vendor/test-model-mini" }, "model_mismatch"],
      [{ kind: "tool_call", model: "vendor/test-model:free" }, "model_mismatch"],
      [
        { kind: "error", status: 400, message: "max_tokens exceeds the model's limit" },
        "provider_error",
      ],
      [
        { kind: "error", status: 400, message: "Your credit balance is too low for this model" },
        "billing",
      ],
      [
        { kind: "error", status: 400, message: "This model does not support tools" },
        "tools_unsupported",
      ],
      [{ kind: "network" }, "unreachable"],
    ] as const;
    for (const [reply, failure] of cases) {
      w.fake.reply(reply);
      const result = await check(w);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: false, failure });
      expect(typeof result.body.message).toBe("string");
      expect(result.text).not.toContain(KEYS.openrouter);
      expect(result.text).not.toContain("internal-secret-text");
      expect((result.body.view as SlackModelView).check.state).toBe("failed");
    }
    const audits = await sqlRows<{ subject: string }>(
      w.db,
      "SELECT subject FROM workspace_access_audit WHERE action = 'slack_model.check'",
    );
    expect(audits).toHaveLength(cases.length);
    expect(JSON.stringify(audits)).not.toContain(KEYS.openrouter);
  });

  test("a dated snapshot of the requested OpenRouter model passes", async () => {
    const w = await world();
    await configure(w, "openrouter");
    w.fake.reply({ kind: "tool_call", model: `${MODELS.openrouter}-20260101` });
    expect((await check(w)).body).toMatchObject({ ok: true });
  });

  test("a second check while one is running is refused without a vendor request", async () => {
    const w = await world();
    await configure(w, "anthropic", { timeoutMs: 1_000 });
    w.fake.reply({ kind: "hang" });
    const first = check(w);
    await waitFor(() => w.fake.calls.length === 1);
    expect((await check(w)).status).toBe(409);
    expect((await first).body).toMatchObject({ ok: false, failure: "timeout" });
    expect(w.fake.calls).toHaveLength(1);
  });

  test("a provider that never answers times out at the configured timeout", async () => {
    const w = await world();
    await configure(w, "anthropic", { timeoutMs: 1_000 });
    w.fake.reply({ kind: "hang" });
    expect((await check(w)).body).toMatchObject({ ok: false, failure: "timeout" });
  });

  test("an invalid model, a router model or a foreign key is refused before any request", async () => {
    const w = await world();
    const put = (body: object) =>
      w.call("PUT", "/api/settings/slack-model", { expectedRevision: 0, ...body });
    expect((await put({ provider: "openrouter", model: "openrouter/auto" })).status).toBe(400);
    expect((await put({ provider: "openrouter", model: "no-vendor" })).status).toBe(400);
    expect((await put({ provider: "openai", model: "has spaces" })).status).toBe(400);
    expect((await put({ provider: "google", model: "x" })).status).toBe(400);
    expect((await put({ provider: "openai", endpoint: "https://evil.example" })).status).toBe(400);
    expect((await put({ provider: "openai", key: KEYS.openai })).status).toBe(400);
    expect((await put({ provider: "openai", timeoutMs: 999_999 })).status).toBe(400);
    const saved = await put({ provider: "anthropic", model: MODELS.anthropic });
    expect(saved.status).toBe(200);
    const foreign = await w.call("PUT", "/api/settings/slack-model/key", {
      expectedRevision: 2,
      key: KEYS.openrouter,
    });
    expect(foreign.status).toBe(400);
    expect(foreign.text).not.toContain(KEYS.openrouter);
    expect((await put({ model: "stale" })).status).toBe(409);
    expect(w.fake.calls).toEqual([]);
  });

  test("a saved key stays sealed and never returns to the browser", async () => {
    const w = await world();
    const view = await configure(w, "anthropic");
    expect(view.key).toMatchObject({ saved: true, revision: 1 });
    for (const path of ["/api/settings/slack-model"]) {
      const read = await w.call("GET", path);
      expect(read.text).not.toContain(KEYS.anthropic);
    }
    const stored = await sqlRows<{ ciphertext: string }>(
      w.db,
      "SELECT ciphertext FROM slack_model_key",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.ciphertext).not.toContain(KEYS.anthropic);
    const settingRows = await sqlRows(w.db, "SELECT * FROM slack_model_setting");
    expect(JSON.stringify(settingRows)).not.toContain(KEYS.anthropic);
  });

  test("rotating the key or changing the model needs a new check before activation", async () => {
    const w = await world();
    await configure(w, "anthropic");
    await check(w);
    expect((await activate(w, "api")).body).toMatchObject({ effectiveAgent: "api" });

    const rotated = "sk-ant-ROTATED-77d0e5b9";
    const replaced = await w.call("PUT", "/api/settings/slack-model/key", {
      expectedRevision: (await w.view()).revision,
      key: rotated,
    });
    expect(replaced.body).toMatchObject({
      agent: "runner",
      effectiveAgent: "runner",
      key: { saved: true, revision: 2 },
      check: { state: "outdated" },
      canActivate: false,
    });
    expect(replaced.text).not.toContain(rotated);
    expect(await w.settings.route(w.workspaceId)).toEqual({ agent: "runner" });
    expect((await activate(w, "api")).status).toBe(409);
    expect(w.fake.calls).toHaveLength(1);

    await check(w);
    expect(w.fake.calls).toHaveLength(2);
    expect(w.fake.calls[1]!.headers["x-api-key"]).toBe(rotated);
    expect((await activate(w, "api")).body).toMatchObject({ effectiveAgent: "api" });

    const changed = await w.call("PUT", "/api/settings/slack-model", {
      expectedRevision: (await w.view()).revision,
      model: "test-model-large",
    });
    expect(changed.body).toMatchObject({
      agent: "runner",
      check: { state: "outdated" },
      key: { saved: true },
    });
    expect((await activate(w, "api")).status).toBe(409);

    w.fake.reply({ kind: "error", status: 401, message: "expired" });
    expect((await check(w)).body).toMatchObject({ failure: "rejected_key" });
    expect((await activate(w, "api")).status).toBe(409);
  });

  test("switching provider discards the old key, and clearing a key is its own action", async () => {
    const w = await world();
    await configure(w, "anthropic");
    const moved = await w.call("PUT", "/api/settings/slack-model", {
      expectedRevision: (await w.view()).revision,
      provider: "openai",
    });
    expect(moved.body).toMatchObject({ provider: "openai", model: null, key: { saved: false } });
    expect(await sqlRows(w.db, "SELECT workspace_id FROM slack_model_key")).toEqual([]);

    await configure(w, "openai");
    const cleared = await w.call("DELETE", "/api/settings/slack-model/key", {
      expectedRevision: (await w.view()).revision,
    });
    expect(cleared.body).toMatchObject({ key: { saved: false }, model: MODELS.openai });
    expect((await check(w)).body).toMatchObject({ ok: false, failure: "missing_key" });
    expect(w.fake.calls).toEqual([]);
  });

  test("chat configuration leaves the implementation agent untouched", async () => {
    const w = await world();
    const before = resolveAgentProfiles(loadSettings(w.home));
    await configure(w, "openai");
    await check(w);
    await activate(w, "api");
    expect(resolveAgentProfiles(loadSettings(w.home))).toEqual(before);
  });
});

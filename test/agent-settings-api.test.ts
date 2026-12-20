import { describe, expect, test } from "bun:test";
import {
  activeRunnerReadiness,
  handleAgentSettingsRequest,
  type AgentSettingsOptions,
} from "../src/settings";
import {
  bindAgentAccount,
  createAgentAccount,
  putWorkspaceUser,
  setAgentAccountEnabled,
  syncWorkspaceMember,
} from "../src/db";
import { workspaceId } from "../src/workspace";
import {
  loadDeploymentDefaults,
  loadSettings,
  readAgentSettings,
  readMergeSettings,
  useMemorySettings,
  type AgentSettings,
} from "../src/config";
import { readConfigText } from "./saved-settings";
import { startServer } from "../src/server";
import { seed } from "./pglite-fixtures";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

function fixture() {
  const configPath = tempHome();
  useMemorySettings(configPath);
  const options: AgentSettingsOptions = {
    home: configPath,
    csrfToken: "test-token",
    repos: ["pmdroid/barkvisor"],
  };
  return { options };
}

const settings: AgentSettings = {
  defaults: {
    implementer: { agent: "claude", model: null },
    reviewer: { agent: "codex", model: null },
  },
};

const effective = {
  defaults: {
    implementer: {
      agent: "claude",
      model: null,
      source: { variable: "PAWS_DEFAULT_IMPLEMENTER_AGENT" },
      sources: {},
    },
    reviewer: {
      agent: "codex",
      model: null,
      source: { variable: "PAWS_DEFAULT_REVIEWER_AGENT" },
      sources: {},
    },
  },
};
const ciDefault = { ciFixAttempts: 3 };

function request(
  path = "/api/settings/agents",
  method = "GET",
  body?: unknown,
  headers?: Record<string, string>,
) {
  return new Request(`http://127.0.0.1:8787${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("local agent settings API", () => {
  test("GET returns the global profiles without projects", async () => {
    const { options } = fixture();
    const response = await handleAgentSettingsRequest(request(), options);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("access-control-allow-origin")).toBeNull();
    const body = await response!.json();
    expect(body).toEqual({
      failoverContext: "note",
      ...effective,
      merge: ciDefault,
      queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
      revision: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  test("admins can save failover context and invalid values are rejected", async () => {
    const { options } = fixture();
    const update = () => request(undefined, "PUT", { ...settings, failoverContext: "recent" });
    expect(
      (await handleAgentSettingsRequest(update(), { ...options, role: "member" }))?.status,
    ).toBe(403);
    const saved = await handleAgentSettingsRequest(update(), options);
    expect(saved?.status).toBe(200);
    expect(await saved!.json()).toMatchObject({ failoverContext: "recent" });
    const member = await handleAgentSettingsRequest(request(), { ...options, role: "member" });
    expect(member?.status).toBe(200);
    expect(await member!.json()).toEqual({ failoverContext: "recent" });
    const invalid = request(undefined, "PUT", { ...settings, failoverContext: "all" });
    expect((await handleAgentSettingsRequest(invalid, options))?.status).toBe(400);
    expect(await (await handleAgentSettingsRequest(request(), options))!.json()).toMatchObject({
      failoverContext: "recent",
    });
  });

  test.each([
    ["helper", "PAWS_DEFAULT_HELPER"],
    ["reviewerFallback", "PAWS_DEFAULT_REVIEWER_FALLBACK"],
  ])("rejects saved %s and names the environment variables", async (field, prefix) => {
    const { options } = fixture();
    const response = await handleAgentSettingsRequest(
      request(undefined, "PUT", { defaults: { [field]: { agent: "claude", model: null } } }),
      options,
    );
    expect(response?.status).toBe(400);
    expect(await response!.json()).toEqual({
      error: `Configure ${field} with ${prefix}_AGENT, ${prefix}_MODEL, ${prefix}_EFFORT`,
    });
  });

  test("GET shows the environment's reviewer fallback and helper with their variables", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      "",
      loadDeploymentDefaults({
        PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: "claude",
        PAWS_DEFAULT_HELPER_AGENT: "codex",
        PAWS_DEFAULT_HELPER_MODEL: "gpt-5.4",
      }),
    );
    const body = (await (await handleAgentSettingsRequest(request(), options))!.json()) as {
      defaults: Record<string, unknown>;
    };
    expect(body.defaults.reviewerFallback).toEqual({
      agent: "claude",
      model: null,
      source: { variable: "PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT" },
    });
    expect(body.defaults.helper).toEqual({
      agent: "codex",
      model: "gpt-5.4",
      source: { variable: "PAWS_DEFAULT_HELPER_AGENT" },
    });
    const saved = await handleAgentSettingsRequest(
      request(undefined, "PUT", { failoverContext: "full" }),
      options,
    );
    expect(saved?.status).toBe(200);
    expect(await saved!.json()).toMatchObject({
      failoverContext: "full",
      defaults: { helper: { agent: "codex", model: "gpt-5.4" } },
    });
  });

  test("a save from a stale revision is refused and the newer file is kept", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const loaded = (await (await handleAgentSettingsRequest(request(), options))!.json()) as {
      revision: string;
    };
    const first = await handleAgentSettingsRequest(
      request(undefined, "PUT", { ...settings, revision: loaded.revision }),
      options,
    );
    expect(first?.status).toBe(200);
    const saved = readConfigText(options.home);
    const { revision } = (await first!.json()) as { revision: string };
    expect(revision).not.toBe(loaded.revision);
    const stale = await handleAgentSettingsRequest(
      request(undefined, "PUT", {
        ...settings,
        failoverContext: "full",
        revision: loaded.revision,
      }),
      options,
    );
    expect(stale?.status).toBe(409);
    expect(await stale!.json()).toEqual({ error: expect.stringMatching(/changed/), revision });
    expect(readConfigText(options.home)).toBe(saved);
    const bad = await handleAgentSettingsRequest(
      request(undefined, "PUT", { ...settings, revision: 7 }),
      options,
    );
    expect(bad?.status).toBe(400);
  });

  test("a save with defaults.accounts is refused and the file is kept", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const saved = await handleAgentSettingsRequest(
      request(undefined, "PUT", {
        ...settings,
        defaults: { ...settings.defaults, accounts: { implementer: ["../../secrets/claude"] } },
      }),
      options,
    );
    expect(saved?.status).toBe(400);
    expect(readConfigText(options.home)).toBe('[findings]\ngrouping_time = "07:00"\n');
  });

  test("applyToWaiting is a per-save boolean and is never stored", async () => {
    const { options } = fixture();
    let calls = 0;
    options.applyToWaiting = async () => {
      calls++;
      return 3;
    };
    for (const applyToWaiting of ["true", 1, null]) {
      expect(
        (await handleAgentSettingsRequest(
          request(undefined, "PUT", { ...settings, applyToWaiting }),
          options,
        ))!.status,
      ).toBe(400);
    }
    expect(calls).toBe(0);
    const saved = await handleAgentSettingsRequest(
      request(undefined, "PUT", { ...settings, applyToWaiting: true }),
      options,
    );
    expect(await saved!.json()).toMatchObject({ waitingRuns: 0 });
    const presetSave = await handleAgentSettingsRequest(
      request(undefined, "PUT", {
        presets: { Quick: settings.defaults },
        applyToWaiting: true,
      }),
      options,
    );
    expect(await presetSave!.json()).toMatchObject({ waitingRuns: 3 });
    expect(calls).toBe(1);
    expect(readConfigText(options.home)).not.toContain("applyToWaiting");
  });

  test("PUT returns effective profiles while preserving config", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const response = await handleAgentSettingsRequest(request(undefined, "PUT", settings), options);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      ...effective,
      failoverContext: "note",
      merge: ciDefault,
      queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
      revision: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(readAgentSettings(loadSettings(options.home)).defaults.implementer).toEqual({
      agent: "claude",
      model: null,
    });
  });

  test("saves CI fix attempts the environment leaves unset and keeps the other merge keys", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    useMemorySettings(
      options.home,
      '[findings]\ngrouping_time = "07:00"\n\n[merge]\nmain_moved = "closeout"\n\n[[merge.rules]]\nlabel = "Bug"\norder = "ci-green"\n',
    );
    const put = (merge: unknown) =>
      handleAgentSettingsRequest(request(undefined, "PUT", { ...settings, merge }), options);
    for (const merge of [{ closeoutAfterUpdate: true }, { other: true }, true])
      expect((await put(merge))?.status).toBe(400);
    for (const ciFixAttempts of [0, -1, 11, 2.5, "3", null])
      expect((await put({ ciFixAttempts }))?.status).toBe(400);
    expect(readConfigText(options.home)).not.toContain("ci_fix_attempts");
    const saved = await put({ ciFixAttempts: 5 });
    expect(saved?.status).toBe(200);
    expect(((await saved!.json()) as { merge: unknown }).merge).toEqual({ ciFixAttempts: 5 });
    const text = readConfigText(options.home);
    expect(text).toContain('main_moved = "closeout"');
    expect(text).toContain("ci_fix_attempts = 5");
    expect(text).toContain("[[merge.rules]]");
    expect(readMergeSettings(loadSettings(options.home)).ciFixAttempts).toBe(5);
    await put({ ciFixAttempts: 5 });
    await put({});
    expect(audits).toEqual([["settings.merging", "CI fix attempts: 3 → 5"]]);
  });

  test("refuses CI fix attempts the environment sets and accepts the shown value", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[merge]\nmain_moved = "closeout"\n',
      loadDeploymentDefaults({ PAWS_DEFAULT_CI_FIX_ATTEMPTS: "3" }),
    );
    const before = readConfigText(options.home);
    const put = (body: Record<string, unknown>) =>
      handleAgentSettingsRequest(request(undefined, "PUT", { ...settings, ...body }), options);
    const refused = await put({ merge: { ciFixAttempts: 5 } });
    expect(refused?.status).toBe(409);
    expect(await refused!.json()).toEqual({
      error: "Set by PAWS_DEFAULT_CI_FIX_ATTEMPTS. Change it in the service environment.",
    });
    expect(readConfigText(options.home)).toBe(before);
    const resent = await put({ merge: { ciFixAttempts: 3 }, failoverContext: "recent" });
    expect(resent?.status).toBe(200);
    expect(await resent!.json()).toMatchObject({ failoverContext: "recent" });
    expect(readConfigText(options.home)).not.toContain("ci_fix_attempts");
    const read = await handleAgentSettingsRequest(request(), options);
    expect(((await read!.json()) as { merge: unknown }).merge).toEqual({
      ciFixAttempts: 3,
      source: { source: "environment", variable: "PAWS_DEFAULT_CI_FIX_ATTEMPTS" },
    });
  });

  test("refuses a changed default profile field the environment sets", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[findings]\ngrouping_time = "07:00"\n',
      loadDeploymentDefaults({
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "sonnet",
      }),
    );
    const before = readConfigText(options.home);
    const reviewer = (model: string) => ({ agent: "claude", model });
    const put = (body: unknown) =>
      handleAgentSettingsRequest(request(undefined, "PUT", body), options);
    const refused = await put({ defaults: { ...settings.defaults, reviewer: reviewer("opus") } });
    expect(refused?.status).toBe(409);
    expect(await refused!.json()).toEqual({
      error: "Set by PAWS_DEFAULT_REVIEWER_MODEL. Change it in the service environment.",
    });
    expect(readConfigText(options.home)).toBe(before);
    const resent = await put({
      defaults: { ...settings.defaults, reviewer: reviewer("sonnet") },
      failoverContext: "full",
    });
    expect(resent?.status).toBe(200);
    expect(await resent!.json()).toMatchObject({ failoverContext: "full" });
    const read = (await (await handleAgentSettingsRequest(request(), options))!.json()) as {
      defaults: Record<string, { sources: unknown }>;
    };
    expect(read.defaults.reviewer!.sources).toEqual({
      agent: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_AGENT" },
      model: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_MODEL" },
    });
    expect(read.defaults.implementer!.sources).toEqual({});
  });

  test("reads and writes the queue start timeout from 1 to 720 hours and audits each change", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    useMemorySettings(options.home, "[merge]\nci_fix_attempts = 5\n");
    const read = async () =>
      ((await (await handleAgentSettingsRequest(request(), options))!.json()) as { queue: unknown })
        .queue;
    expect(await read()).toEqual({ startTimeoutHours: 24, maxRunningPerOwner: null });

    const put = (queue: unknown) =>
      handleAgentSettingsRequest(request(undefined, "PUT", { ...settings, queue }), options);
    const saved = await put({ startTimeoutHours: 6 });
    expect(saved?.status).toBe(200);
    expect(((await saved!.json()) as { queue: unknown }).queue).toEqual({
      startTimeoutHours: 6,
      maxRunningPerOwner: null,
    });
    expect(await read()).toEqual({ startTimeoutHours: 6, maxRunningPerOwner: null });
    const text = readConfigText(options.home);
    expect(text).toContain("[queue]\nstart_timeout_hours = 6");
    expect(text).toContain("ci_fix_attempts = 5");
    // Saving profiles or merge settings without the queue keeps the stored value.
    await handleAgentSettingsRequest(
      request(undefined, "PUT", { ...settings, merge: { ciFixAttempts: 5 } }),
      options,
    );
    expect(await read()).toEqual({ startTimeoutHours: 6, maxRunningPerOwner: null });
    expect((await put({ startTimeoutHours: 720 }))?.status).toBe(200);
    await put({ startTimeoutHours: 720 });
    expect(readConfigText(options.home).match(/\[queue\]/g)).toHaveLength(1);
    expect(audits).toEqual([
      ["settings.queue-start-timeout", "Queue start timeout 24 h → 6 h"],
      ["settings.queue-start-timeout", "Queue start timeout 6 h → 720 h"],
    ]);

    for (const queue of [
      { startTimeoutHours: 0 },
      { startTimeoutHours: 721 },
      { startTimeoutHours: 1.5 },
      { startTimeoutHours: "24" },
      { other: 1 },
      24,
    ]) {
      expect((await put(queue))?.status).toBe(400);
    }
    expect(await read()).toEqual({ startTimeoutHours: 720, maxRunningPerOwner: null });
    expect(audits).toHaveLength(2);
  });

  test("reads, writes and clears the running task cap per owner and audits each change", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    const read = async () =>
      ((await (await handleAgentSettingsRequest(request(), options))!.json()) as { queue: unknown })
        .queue;
    const put = (queue: unknown) =>
      handleAgentSettingsRequest(request(undefined, "PUT", { ...settings, queue }), options);

    expect((await put({ maxRunningPerOwner: 3 }))?.status).toBe(200);
    expect(await read()).toEqual({ startTimeoutHours: 24, maxRunningPerOwner: 3 });
    expect(readConfigText(options.home)).toContain(
      "[queue]\nstart_timeout_hours = 24\nmax_running_per_owner = 3",
    );
    expect((await put({ startTimeoutHours: 6 }))?.status).toBe(200);
    expect(await read()).toEqual({ startTimeoutHours: 6, maxRunningPerOwner: 3 });
    for (const queue of [{ maxRunningPerOwner: 0 }, { maxRunningPerOwner: 2.5 }])
      expect((await put(queue))?.status).toBe(400);
    expect((await put({ maxRunningPerOwner: null }))?.status).toBe(200);
    expect(await read()).toEqual({ startTimeoutHours: 6, maxRunningPerOwner: null });
    expect(readConfigText(options.home)).not.toContain("max_running_per_owner");
    expect(audits).toEqual([
      ["settings.queue-owner-cap", "Running tasks per owner no cap → 3"],
      ["settings.queue-start-timeout", "Queue start timeout 24 h → 6 h"],
      ["settings.queue-owner-cap", "Running tasks per owner 3 → no cap"],
    ]);
  });

  test("ignores malformed legacy default profiles", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[findings]\ngrouping_time = "07:00"\n[agents.defaults.implementer]\nagent = "missing-agent"\n',
    );
    expect((await handleAgentSettingsRequest(request(), options))?.status).toBe(200);
    const saved = await handleAgentSettingsRequest(request(undefined, "PUT", settings), options);
    expect(saved?.status).toBe(200);
    expect(readAgentSettings(loadSettings(options.home)).defaults.implementer).toEqual({
      agent: "claude",
      model: null,
    });
  });

  test("rejects hostile origins, hosts, missing CSRF, and preflight without writing", async () => {
    const { options } = fixture();
    const hostileHeaders: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { origin: "http://127.0.0.1:9000" },
      { origin: "null" },
      { host: "evil.example" },
      { "sec-fetch-site": "cross-site" },
      { "x-paws-csrf": "" },
    ];
    for (const headers of hostileHeaders) {
      const response = await handleAgentSettingsRequest(
        request(undefined, "PUT", settings, headers),
        options,
      );
      expect(response?.status).toBe(403);
      expect(response?.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect((await handleAgentSettingsRequest(request(undefined, "OPTIONS"), options))?.status).toBe(
      405,
    );
    expect(
      (
        await handleAgentSettingsRequest(
          new Request("https://public.example/api/settings/agents"),
          options,
        )
      )?.status,
    ).toBe(403);
  });

  test("invalid or oversized input cannot change config or probe an agent", async () => {
    const { options } = fixture();
    expect(
      (
        await handleAgentSettingsRequest(
          request(undefined, "PUT", { ...settings, path: "/tmp/execute" }),
          options,
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await handleAgentSettingsRequest(
          request(undefined, "PUT", {
            ...settings,
            defaults: {
              implementer: settings.defaults.implementer,
              reviewerFallback: { ...settings.defaults.reviewer, invalid: true },
            },
          }),
          options,
        )
      )?.status,
    ).toBe(400);
    expect(
      await handleAgentSettingsRequest(
        request("/api/settings/agents/test", "POST", {
          profile: { agent: "grok", model: null, executable: "/tmp/execute" },
        }),
        options,
      ),
    ).toBeNull();
    expect(
      (
        await handleAgentSettingsRequest(
          request(undefined, "PUT", { payload: "a".repeat(129 * 1024) }),
          options,
        )
      )?.status,
    ).toBe(400);
    const malformed = new Request("http://127.0.0.1/api/settings/agents", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token" },
      body: "{",
    });
    expect((await handleAgentSettingsRequest(malformed, options))?.status).toBe(400);
  });

  test("live server shares the dashboard CSRF token with settings routes", async () => {
    const { options } = fixture();
    const { csrfToken: _, ...agentSettings } = options;
    const server = startServer({ hostname: "127.0.0.1", port: 0, webhooks: false, agentSettings });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const page = await (await fetch(`${base}/dashboard`)).text();
      const token = /name="paws-csrf" content="([^"]+)"/.exec(page)?.[1];
      expect(token).toBeDefined();
      const saved = await fetch(`${base}/api/settings/agents`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-paws-csrf": token!, origin: base },
        body: JSON.stringify(settings),
      });
      expect(saved.status).toBe(200);
      expect(saved.headers.get("access-control-allow-origin")).toBeNull();
      const probe = await fetch(`${base}/api/settings/agents/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": token!, origin: base },
        body: JSON.stringify({ profile: settings.defaults.implementer }),
      });
      expect(probe.status).toBe(404);
    } finally {
      server.stop(true);
    }
  });
});

describe("reviewer profile validation", () => {
  const put = (body: unknown, options: AgentSettingsOptions) =>
    handleAgentSettingsRequest(request(undefined, "PUT", body), options);

  test("refuses default profile writes that only the environment controls", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const same = {
      defaults: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "claude", model: "opus" },
      },
    };
    const response = await put(same, options);
    expect(response?.status).toBe(409);
    expect(await response!.json()).toEqual({
      error: "Comes from PAWS_DEFAULT_IMPLEMENTER_MODEL. Set it in the service environment.",
    });
    const project = await put({ ...settings, projects: [] }, options);
    expect(project?.status).toBe(400);
    expect(readConfigText(options.home)).toContain('[findings]\ngrouping_time = "07:00"\n');
  });

  test("accepts the saved profiles the GET shows and refuses a fast toggle naming every variable", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[agents.defaults.implementer]\nagent = "claude"\nmodel = "opus"\n\n[agents.defaults.reviewer]\nagent = "codex"\n',
    );
    const shown = (await (await handleAgentSettingsRequest(request(), options))!.json()) as {
      defaults: unknown;
    };
    const saved = await put(
      {
        defaults: shown.defaults,
        presets: {
          Quick: {
            implementer: { agent: "claude", model: "opus" },
            reviewer: { agent: "codex", model: null },
          },
        },
      },
      options,
    );
    expect(saved?.status).toBe(200);
    const fast = await put(
      { defaults: { implementer: { agent: "claude", model: null, fast: true } } },
      options,
    );
    expect(fast?.status).toBe(409);
    expect(await fast!.json()).toEqual({
      error:
        "Comes from PAWS_DEFAULT_IMPLEMENTER_AGENT, PAWS_DEFAULT_IMPLEMENTER_MODEL, PAWS_DEFAULT_IMPLEMENTER_EFFORT. Set them in the service environment.",
    });
  });

  test("saves a reviewer that no active runner has signed in, with a warning naming the runners", async () => {
    const { options } = fixture();
    const asked: string[] = [];
    options.runnerReadiness = (agent) => {
      asked.push(agent);
      return agent === "claude"
        ? [{ name: "studio", ready: true }]
        : [
            { name: "laptop", ready: false },
            { name: "studio", ready: false },
          ];
    };
    const response = await put(settings, options);
    expect(response?.status).toBe(200);
    expect(((await response!.json()) as { warnings: unknown }).warnings).toEqual([
      "No active runner has codex signed in and ready to review: laptop, studio.",
    ]);
    expect(asked).toEqual(["codex"]);
    expect(readAgentSettings(loadSettings(options.home)).defaults.implementer).toEqual({
      agent: "claude",
      model: null,
    });

    options.runnerReadiness = () => [];
    expect(
      ((await (await put(settings, options))!.json()) as { warnings: unknown }).warnings,
    ).toEqual(["No active runner can review with codex yet: there is no active runner."]);
  });

  test("a valid reviewer that a runner has ready saves without warnings", async () => {
    const { options } = fixture();
    options.runnerReadiness = () => [{ name: "studio", ready: true }];
    const response = await put(settings, options);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      ...effective,
      failoverContext: "note",
      merge: ciDefault,
      queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
      revision: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  test("runner readiness counts only active runners with an enabled agent account bound", async () => {
    const { db, close } = await tempStore();
    const now = Date.now();
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: "reviewer-owner",
      name: "Owner",
      email: "owner@example.invalid",
    });
    const workspace = workspaceId();
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: workspace, linearOrganizationId: workspace, name: "Review", createdAt: now }),
    );
    await syncWorkspaceMember(db, {
      workspaceId: workspace,
      userId,
      role: "admin",
      active: true,
      teamIds: [],
      now,
    });
    const runner = async (name: string, status: string) => {
      const id = workspaceId();
      await seed(db, (q) =>
        q.orm.insert(q.t.runner).values({
          id,
          workspaceId: workspace,
          ownerUserId: userId,
          name,
          status,
          createdAt: now,
        }),
      );
      return id;
    };
    const ready = await runner("ready", "active");
    const disabled = await runner("disabled", "active");
    await runner("blank", "active");
    const paused = await runner("paused", "paused");
    const bind = async (runnerId: string) => {
      const common = { workspaceId: workspace, now };
      const account = await createAgentAccount(db, {
        ...common,
        ownerUserId: userId,
        agent: "codex",
        label: runnerId,
      });
      await bindAgentAccount(db, { ...common, userId, accountId: account.id, runnerId });
      return account.id;
    };
    await bind(ready);
    await setAgentAccountEnabled(db, {
      workspaceId: workspace,
      accountId: await bind(disabled),
      enabled: false,
      now,
    });
    await bind(paused);
    expect(await activeRunnerReadiness(db, "codex")).toEqual([
      { name: "blank", ready: false },
      { name: "disabled", ready: false },
      { name: "ready", ready: true },
    ]);
    expect((await activeRunnerReadiness(db, "claude")).every((entry) => !entry.ready)).toBe(true);
    await close();
  });
});

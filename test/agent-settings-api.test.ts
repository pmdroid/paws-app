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
  loadSettings,
  readAgentSettings,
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
    implementer: { agent: "grok", model: "grok-4", effort: "high" },
    reviewer: { agent: "codex", model: null },
  },
};

const effective = {
  defaults: {
    implementer: {
      agent: "claude",
      model: null,
      source: { variable: "PAWS_DEFAULT_IMPLEMENTER_AGENT" },
    },
    reviewer: { agent: "codex", model: null, source: { variable: "PAWS_DEFAULT_REVIEWER_AGENT" } },
  },
};
const ciDefault = { ciFixAttempts: 3, source: { variable: "PAWS_DEFAULT_CI_FIX_ATTEMPTS" } };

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

  test("ignores an implementer change and saves the helper", async () => {
    const { options } = fixture();
    const fast: AgentSettings = {
      defaults: { ...settings.defaults, helper: { agent: "claude", model: null, fast: true } },
    };
    const saved = await handleAgentSettingsRequest(request(undefined, "PUT", fast), options);
    expect(saved?.status).toBe(200);
    expect(readConfigText(options.home)).toContain("fast = true");
    const body = (await (await handleAgentSettingsRequest(
      request(),
      options,
    ))!.json()) as AgentSettings;
    expect(body.defaults).toMatchObject({ ...effective.defaults, helper: fast.defaults.helper });
  });

  test("the helper round trips and uses the same agent and fleet validation", async () => {
    const { options } = fixture();
    const helper = { agent: "claude", model: "haiku", effort: "low" };
    const update = (profile: typeof helper) =>
      handleAgentSettingsRequest(
        request(undefined, "PUT", { defaults: { ...settings.defaults, helper: profile } }),
        options,
      );
    expect((await update(helper))?.status).toBe(200);
    expect(readConfigText(options.home)).toContain("[agents.defaults.helper]");
    expect((await update({ ...helper, agent: "unknown" }))?.status).toBe(400);
    options.fleet = async () => ({
      runners: [
        { name: "grok", agent: "grok", models: ["grok-4"], catalogAt: null },
        { name: "codex", agent: "codex", models: null, catalogAt: null },
        { name: "claude", agent: "claude", models: ["haiku"], catalogAt: null },
      ],
      waitingReviews: [],
    });
    const refused = await update({ ...helper, model: "missing" });
    expect(refused?.status).toBe(400);
    expect(await refused!.json()).toMatchObject({
      refusals: ["No runner offers claude missing for the helper."],
    });
    expect(await (await handleAgentSettingsRequest(request(), options))!.json()).toMatchObject({
      defaults: { helper },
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
        defaults: {
          ...settings.defaults,
          implementer: { agent: "claude", model: "claude-opus-5" },
        },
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
    const helperSave = await handleAgentSettingsRequest(
      request(undefined, "PUT", {
        defaults: { helper: { agent: "grok", model: null } },
        applyToWaiting: true,
      }),
      options,
    );
    expect(await helperSave!.json()).toMatchObject({ waitingRuns: 3 });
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

  test("agent settings ignore CI fix attempts and keep the Merging default", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[findings]\ngrouping_time = "07:00"\n\n[merge]\nmain_moved = "closeout"\n\n[[merge.rules]]\nlabel = "Bug"\norder = "ci-green"\n',
    );
    for (const merge of [{ closeoutAfterUpdate: true }, { other: true }, true]) {
      const rejected = await handleAgentSettingsRequest(
        request(undefined, "PUT", { ...settings, merge }),
        options,
      );
      expect(rejected?.status).toBe(400);
    }
    const saved = await handleAgentSettingsRequest(
      request(undefined, "PUT", { ...settings, merge: { ciFixAttempts: 4 } }),
      options,
    );
    expect(((await saved!.json()) as { merge: unknown }).merge).toEqual(ciDefault);
    const text = readConfigText(options.home);
    expect(text).toContain('[merge]\nmain_moved = "closeout"');
    expect(text).not.toContain("ci_fix_attempts");
    expect(readAgentSettings(loadSettings(options.home)).defaults.implementer).toEqual({
      agent: "claude",
      model: null,
    });
  });

  test("ignores CI fix attempt writes without auditing a change", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    useMemorySettings(options.home, '[merge]\nmain_moved = "closeout"\n');
    const read = async () =>
      ((await (await handleAgentSettingsRequest(request(), options))!.json()) as { merge: unknown })
        .merge;
    expect(await read()).toEqual(ciDefault);

    const put = (merge: unknown) =>
      handleAgentSettingsRequest(request(undefined, "PUT", { ...settings, merge }), options);
    expect((await put({ ciFixAttempts: 5 }))?.status).toBe(200);
    expect(await read()).toEqual(ciDefault);
    expect(readConfigText(options.home)).not.toContain("ci_fix_attempts");
    expect((await put({ ciFixAttempts: 0 }))?.status).toBe(200);
    expect(await read()).toEqual(ciDefault);
    // Saving the same value, or no merge settings, is not a change.
    await put({ ciFixAttempts: 0 });
    await put({});
    expect(await read()).toEqual(ciDefault);
    expect(audits).toEqual([]);

    for (const ciFixAttempts of [-1, 11, 2.5, "3", null]) {
      const rejected = await put({ ciFixAttempts });
      expect(rejected?.status).toBe(200);
    }
    expect(await read()).toEqual(ciDefault);
    expect(audits).toHaveLength(0);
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
      request(undefined, "PUT", { ...settings, merge: { ciFixAttempts: 4 } }),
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

  test("ignores conflicting legacy profile writes", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const same = {
      defaults: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "claude", model: "opus" },
      },
    };
    const response = await put(same, options);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject(effective);
    const project = await put({ ...settings, projects: [] }, options);
    expect(project?.status).toBe(400);
    expect(readConfigText(options.home)).toContain('[findings]\ngrouping_time = "07:00"\n');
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

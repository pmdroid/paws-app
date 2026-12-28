import { describe, expect, test } from "bun:test";
import { handleQueueSettingsRequest, type QueueSettingsOptions } from "../src/settings";
import {
  loadDeploymentDefaults,
  loadSettings,
  readMergeSettings,
  useMemorySettings,
} from "../src/config";
import { readConfigText } from "./saved-settings";
import { startServer } from "../src/server";
import { tempHome } from "./helpers";

function fixture() {
  const home = tempHome();
  useMemorySettings(home);
  const options: QueueSettingsOptions = {
    home,
    csrfToken: "test-token",
    repos: ["pmdroid/barkvisor"],
  };
  return { options };
}

const settings = { queue: { startTimeoutHours: 6 } };
const ciDefault = { ciFixAttempts: 3 };

function request(method = "GET", body?: unknown, headers?: Record<string, string>) {
  return new Request("http://127.0.0.1:8787/api/settings/queue", {
    method,
    headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("queue settings API", () => {
  test("GET returns the CI limit, the queue settings and a revision, and names no agents", async () => {
    const { options } = fixture();
    useMemorySettings(
      options.home,
      '[agents.defaults.implementer]\nagent = "missing-agent"\n[agents.presets.old.reviewer]\nagent = "codex"\n',
      loadDeploymentDefaults({ PAWS_DEFAULT_REVIEWER_AGENT: "claude" }),
    );
    const response = await handleQueueSettingsRequest(request(), options);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response!.json()).toEqual({
      merge: ciDefault,
      queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
      revision: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  test("only admins read and change queue settings", async () => {
    const { options } = fixture();
    const member = { ...options, role: "member" };
    expect((await handleQueueSettingsRequest(request(), member))?.status).toBe(403);
    expect((await handleQueueSettingsRequest(request("PUT", settings), member))?.status).toBe(403);
    expect((await handleQueueSettingsRequest(request("PUT", settings), options))?.status).toBe(200);
  });

  test("a save from a stale revision is refused and the newer settings are kept", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const loaded = (await (await handleQueueSettingsRequest(request(), options))!.json()) as {
      revision: string;
    };
    const first = await handleQueueSettingsRequest(
      request("PUT", { ...settings, revision: loaded.revision }),
      options,
    );
    expect(first?.status).toBe(200);
    const saved = readConfigText(options.home);
    expect(saved).toContain('grouping_time = "07:00"');
    const { revision } = (await first!.json()) as { revision: string };
    expect(revision).not.toBe(loaded.revision);
    const stale = await handleQueueSettingsRequest(
      request("PUT", { queue: { startTimeoutHours: 9 }, revision: loaded.revision }),
      options,
    );
    expect(stale?.status).toBe(409);
    expect(await stale!.json()).toEqual({ error: expect.stringMatching(/changed/), revision });
    expect(readConfigText(options.home)).toBe(saved);
    const bad = await handleQueueSettingsRequest(
      request("PUT", { ...settings, revision: 7 }),
      options,
    );
    expect(bad?.status).toBe(400);
  });

  test("refuses a merge body: CI fix attempts come from the environment, not saved settings", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    useMemorySettings(
      options.home,
      '[merge]\nmain_moved = "closeout"\n',
      loadDeploymentDefaults({ PAWS_DEFAULT_CI_FIX_ATTEMPTS: "4" }),
    );
    const before = readConfigText(options.home);
    const put = (body: Record<string, unknown>) =>
      handleQueueSettingsRequest(request("PUT", body), options);
    for (const merge of [{ ciFixAttempts: 5 }, { ciFixAttempts: 4 }, { other: true }, true]) {
      const refused = await put({ merge });
      expect(refused?.status).toBe(400);
      expect(await refused!.json()).toEqual({
        error:
          "CI fix attempts are not a saved setting. Set PAWS_DEFAULT_CI_FIX_ATTEMPTS in the service environment, or limits.ci_fix_attempts in a repository's .agents/paws.yaml.",
      });
    }
    expect(readConfigText(options.home)).toBe(before);
    const saved = await put(settings);
    expect(saved?.status).toBe(200);
    expect(await saved!.json()).toMatchObject({
      merge: {
        ciFixAttempts: 4,
        source: { source: "environment", variable: "PAWS_DEFAULT_CI_FIX_ATTEMPTS" },
      },
    });
    expect(readConfigText(options.home)).not.toContain("ci_fix_attempts");
    expect(audits).toEqual([["settings.queue-start-timeout", "Queue start timeout 24 h → 6 h"]]);
  });

  test("shows the deployment default and ignores a stored ci_fix_attempts", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[merge]\nmain_moved = "closeout"\nci_fix_attempts = 5\n');
    expect(readMergeSettings(loadSettings(options.home)).ciFixAttempts).toBe(3);
    const read = await handleQueueSettingsRequest(request(), options);
    expect(((await read!.json()) as { merge: unknown }).merge).toEqual(ciDefault);
  });

  test("reads and writes the queue start timeout from 1 to 720 hours and audits each change", async () => {
    const { options } = fixture();
    const audits: [string, string][] = [];
    options.audit = async (action, subject) => {
      audits.push([action, subject]);
    };
    useMemorySettings(options.home, "[merge]\nci_fix_attempts = 5\n");
    const read = async () =>
      ((await (await handleQueueSettingsRequest(request(), options))!.json()) as { queue: unknown })
        .queue;
    expect(await read()).toEqual({ startTimeoutHours: 24, maxRunningPerOwner: null });

    const put = (queue: unknown) => handleQueueSettingsRequest(request("PUT", { queue }), options);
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
    await handleQueueSettingsRequest(
      request("PUT", { ...settings, merge: { ciFixAttempts: 5 } }),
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
      ((await (await handleQueueSettingsRequest(request(), options))!.json()) as { queue: unknown })
        .queue;
    const put = (queue: unknown) => handleQueueSettingsRequest(request("PUT", { queue }), options);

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
      const response = await handleQueueSettingsRequest(request("PUT", settings, headers), options);
      expect(response?.status).toBe(403);
      expect(response?.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect((await handleQueueSettingsRequest(request("OPTIONS"), options))?.status).toBe(405);
    expect(
      (
        await handleQueueSettingsRequest(
          new Request("https://public.example/api/settings/queue"),
          options,
        )
      )?.status,
    ).toBe(403);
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
      const saved = await fetch(`${base}/api/settings/queue`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-paws-csrf": token!, origin: base },
        body: JSON.stringify(settings),
      });
      expect(saved.status).toBe(200);
      expect(saved.headers.get("access-control-allow-origin")).toBeNull();
      expect((await fetch(`${base}/api/settings/agents`)).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("a save with agents, presets, unknown or oversized input is refused and changes nothing", async () => {
    const { options } = fixture();
    useMemorySettings(options.home, '[findings]\ngrouping_time = "07:00"\n');
    const before = readConfigText(options.home);
    for (const body of [
      { ...settings, defaults: { implementer: { agent: "claude", model: null } } },
      { ...settings, presets: {} },
      { ...settings, path: "/tmp/execute" },
      { payload: "a".repeat(129 * 1024) },
      [],
    ])
      expect((await handleQueueSettingsRequest(request("PUT", body), options))?.status).toBe(400);
    const malformed = new Request("http://127.0.0.1/api/settings/queue", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token" },
      body: "{",
    });
    expect((await handleQueueSettingsRequest(malformed, options))?.status).toBe(400);
    expect(readConfigText(options.home)).toBe(before);
  });
});

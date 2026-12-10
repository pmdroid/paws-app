import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { AGENT_PACKAGES, createAgentCatalog, createFakeNpmRegistry } from "../src/agent-catalog";
import { createAgentUpdates } from "../src/agent-updates";
import {
  consumeWorkspaceBootstrap,
  listRunnerAgents,
  putWorkspaceUser,
  readSetting,
  saveAgentVersions,
  saveNpmPackage,
  updateSetting,
  type AgentVersionRow,
  type RunnerAgentView,
} from "../src/db";
import { createRunnerControl, createRunnerHttp } from "../src/runner-control";
import { RunnerAgentTargetSchema, type RunnerAgentTarget } from "../src/runner-protocol";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../src/workspace";
import { tempStore } from "./pglite";

const roots: string[] = [];
const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const integrity = (seed: string) => `sha512-${seed.repeat(86).slice(0, 86)}==`;
const DAY = 24 * 60 * 60 * 1000;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-agents-"));
  roots.push(root);
  const { db, close } = await tempStore();
  stores.push(close);
  let now = 1_800_000_000_000;
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-host", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-host",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal: WorkspacePrincipal = {
    workspaceId: workspace.id,
    userId,
    role: "admin",
    authenticatedAt: now,
    teamIds: [],
  };
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
    now: () => now,
    serverVersion: "2.3.4",
  });
  const pair = async (name: string) => {
    const client = await createRunnerKey(join(root, name));
    const pending = { name, csr: client.csr };
    now += 1;
    return (
      await control.enroll({
        ...pending,
        token: (await control.createEnrollment(principal, pending)).token,
      })
    ).runnerId;
  };
  const runnerId = await pair("goldbox");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const http = createRunnerWorkHttp(work, {});
  const browser = createRunnerHttp(control);
  // The catalog: Claude 2.1.0 eligible, 2.2.0 still inside its 48 hours, 1.9.0 refused.
  const row = (agent: string, version: string, status: AgentVersionRow["status"], seed: string) =>
    ({
      agent,
      version,
      publishedAt: now - 5 * DAY,
      integrity: integrity(seed),
      status,
      firstSeenAt: now - 5 * DAY,
      reason: status === "eligible" ? null : `${agent}@${version} is ${status}.`,
      nativeVersion: status === "eligible" ? `${version}-native` : null,
      checkedAt: now,
    }) satisfies AgentVersionRow;
  await saveAgentVersions(db, [
    row("claude", "2.0.0", "eligible", "A"),
    row("claude", "2.1.0", "eligible", "B"),
    row("claude", "2.2.0", "waiting", "C"),
    row("claude", "1.9.0", "refused", "D"),
    row("codex", "0.9.0", "eligible", "E"),
  ]);
  // The native build packages the catalog checked, and the platform package Claude's pins.
  const npm = async (
    name: string,
    versions: Record<string, Record<string, string>>,
    seed: string,
  ) =>
    await saveNpmPackage(
      db,
      name,
      null,
      Object.fromEntries(
        Object.entries(versions).map(([version, optionalDependencies]) => [
          version,
          {
            publishedAt: now - 5 * DAY,
            integrity: integrity(seed),
            deprecated: null,
            dependencies: {},
            optionalDependencies,
          },
        ]),
      ),
      now - 5 * DAY,
    );
  const platform = "@anthropic-ai/claude-agent-sdk-linux-x64";
  await npm(
    "@anthropic-ai/claude-agent-sdk",
    { "2.0.0-native": {}, "2.1.0-native": { [platform]: "2.1.0-native" } },
    "N",
  );
  await npm(platform, { "2.1.0-native": {} }, "P");
  await npm("@openai/codex", { "0.9.0-native": {} }, "X");
  const post = async (path: string, body?: unknown) => {
    const response = (await browser.browser(
      new Request(`https://paws.invalid${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }),
      principal,
      [],
    ))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    db,
    runnerId,
    pair,
    heartbeat: async (body: unknown, id = runnerId) => {
      const response = await http(
        new Request("https://runner.invalid/v1/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        id,
      );
      return {
        status: response!.status,
        body: (response!.status === 200 ? await response!.json() : null) as {
          agents?: unknown[];
        } | null,
      };
    },
    list: async () =>
      (await (await browser.browser(
        new Request("https://paws.invalid/api/runners"),
        principal,
        [],
      ))!.json()) as { runners: { id: string; codingAgents: RunnerAgentView[] }[] },
    update: (agent: string, version: string, id = runnerId) =>
      post(`/api/runners/${id}/coding-agents/${agent}/update`, { version }),
    updateAll: () => post("/api/runners/coding-agents/update-all"),
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

const installed = [
  { agent: "claude", version: "2.0.0", status: "current" },
  { agent: "codex", version: "0.9.0", status: "current" },
] as const;

test("a heartbeat with agents is stored and shown on the runner card", async () => {
  const runner = await fixture();
  // A runner that does not report agents gets no agent targets back.
  expect((await runner.heartbeat({}))?.body).not.toHaveProperty("agents");
  const reply = await runner.heartbeat({ agents: installed });
  expect(reply.status).toBe(200);
  expect(reply.body?.agents).toEqual([]);
  const expected: RunnerAgentView[] = [
    {
      agent: "claude",
      current: "2.0.0",
      pending: null,
      reportedAt: runner.now(),
    },
    { agent: "codex", current: "0.9.0", pending: null, reportedAt: runner.now() },
  ];
  expect(await listRunnerAgents(runner.db, runner.runnerId)).toEqual(expected);
  expect((await runner.list()).runners[0]!.codingAgents).toEqual(expected);
});

test("a malformed agent report is refused", async () => {
  const runner = await fixture();
  for (const agent of [
    { agent: "left-pad", version: "1.0.0", status: "current" },
    { agent: "claude", version: "../1", status: "current" },
    { agent: "claude", version: "1.0.0", status: "ready" },
    { agent: "claude", version: "1.0.0", status: "failed", error: "x".repeat(501) },
  ])
    expect((await runner.heartbeat({ agents: [agent] })).status).toBe(403);
  expect(await listRunnerAgents(runner.db, runner.runnerId)).toEqual([]);
});

test("Update sends the eligible version with its integrity, and the card follows the install", async () => {
  const runner = await fixture();
  await runner.heartbeat({ agents: installed });
  expect(await runner.update("claude", "2.1.0")).toEqual({
    status: 200,
    body: { ok: true, version: "2.1.0" },
  });
  const sent = (await runner.heartbeat({ agents: installed })).body!.agents as {
    id: string;
  }[];
  expect(sent as unknown).toEqual([
    {
      id: expect.any(String),
      agent: "claude",
      version: "2.1.0",
      integrity: integrity("B"),
      nativeVersion: "2.1.0-native",
      packages: [
        {
          name: "@anthropic-ai/claude-agent-sdk",
          version: "2.1.0-native",
          integrity: integrity("N"),
        },
        {
          name: "@anthropic-ai/claude-agent-sdk-linux-x64",
          version: "2.1.0-native",
          integrity: integrity("P"),
        },
      ],
    },
  ]);
  const target = sent[0]!.id;
  const pending = async () =>
    (await listRunnerAgents(runner.db, runner.runnerId)).find((entry) => entry.agent === "claude")!
      .pending;
  expect(await pending()).toMatchObject({ version: "2.1.0", status: "requested" });

  await runner.heartbeat({
    agents: [...installed, { agent: "claude", version: "2.1.0", status: "installing", target }],
  });
  expect(await pending()).toMatchObject({ status: "installing", sessions: null });

  // A running session keeps 2.0.0: the runner waits, and Paws keeps sending the target.
  const waiting = await runner.heartbeat({
    agents: [
      ...installed,
      { agent: "claude", version: "2.1.0", status: "waiting", target, sessions: 2 },
    ],
  });
  expect(waiting.body!.agents).toHaveLength(1);
  expect(await pending()).toMatchObject({ status: "waiting", sessions: 2 });

  // Once the sessions end the runner switches; the target is done and no longer sent.
  const done = await runner.heartbeat({
    agents: [
      { agent: "claude", version: "2.1.0", status: "current" },
      { agent: "codex", version: "0.9.0", status: "current" },
    ],
  });
  expect(done.body!.agents).toEqual([]);
  expect((await listRunnerAgents(runner.db, runner.runnerId))[0]).toMatchObject({
    current: "2.1.0",
    pending: null,
  });
});

test("an install the runner reports failed shows its error until someone asks again", async () => {
  const runner = await fixture();
  await runner.heartbeat({ agents: installed });
  await runner.update("claude", "2.1.0");
  const [first] = (await runner.heartbeat({ agents: installed })).body!.agents as {
    id: string;
  }[];
  const error =
    "Coding agent claude 2.1.0 was not installed: npm's integrity is not the one Paws sent";
  await runner.heartbeat({
    agents: [
      ...installed,
      { agent: "claude", version: "2.1.0", status: "failed", target: first!.id, error },
    ],
  });
  expect((await listRunnerAgents(runner.db, runner.runnerId))[0]!.pending).toMatchObject({
    status: "failed",
    error,
  });
  runner.advance(1000);
  await runner.update("claude", "2.1.0");
  const [second] = (
    await runner.heartbeat({
      agents: [
        ...installed,
        { agent: "claude", version: "2.1.0", status: "failed", target: first!.id, error },
      ],
    })
  ).body!.agents as { id: string }[];
  expect(second!.id).not.toBe(first!.id);
  expect((await listRunnerAgents(runner.db, runner.runnerId))[0]!.pending).toMatchObject({
    status: "requested",
    error: null,
  });
});

test("a version that is not eligible cannot be chosen", async () => {
  const runner = await fixture();
  await runner.heartbeat({ agents: installed });
  for (const [version, message] of [
    ["2.2.0", "Claude 2.2.0 is not an eligible version: claude@2.2.0 is waiting."],
    ["1.9.0", "Claude 1.9.0 is not an eligible version: claude@1.9.0 is refused."],
    ["3.0.0", "Claude 3.0.0 is not an eligible version."],
    ["2.0.0", "This runner already runs Claude 2.0.0."],
  ] as const)
    expect(await runner.update("claude", version)).toEqual({
      status: 400,
      body: { error: message },
    });
  expect((await runner.update("grok", "1.0.0")).body).toEqual({
    error: "This runner does not report Grok. Update the runner package first.",
  });
  expect((await runner.update("claude", "latest")).status).toBe(403);
  expect((await runner.heartbeat({ agents: installed })).body!.agents).toEqual([]);

  // A version that stops being eligible after it was chosen is no longer sent.
  await runner.update("claude", "2.1.0");
  await runner.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.agentVersion)
        .set({ status: "refused", reason: "Its integrity changed." })
        .where(eq(q.t.agentVersion.version, "2.1.0")),
    ),
  );
  expect((await runner.heartbeat({ agents: installed })).body!.agents).toEqual([]);
  expect((await listRunnerAgents(runner.db, runner.runnerId))[0]!.pending).toMatchObject({
    status: "failed",
    error: "Paws no longer offers Claude 2.1.0: Its integrity changed.",
  });
});

test("a target always carries the agent's sha512 and the packages the catalog checked", async () => {
  const runner = await fixture();
  await runner.heartbeat({ agents: installed });
  await runner.update("claude", "2.1.0");
  const [sent] = (await runner.heartbeat({ agents: installed })).body!
    .agents as RunnerAgentTarget[];
  expect(RunnerAgentTargetSchema.safeParse(sent).success).toBe(true);
  expect(RunnerAgentTargetSchema.safeParse({ ...sent, integrity: null }).success).toBe(false);
  expect(RunnerAgentTargetSchema.safeParse({ ...sent, packages: [] }).success).toBe(false);
});

test("Update all runners sends every runner the newest eligible version it lacks", async () => {
  const runner = await fixture();
  const second = await runner.pair("silverbox");
  await runner.heartbeat({ agents: installed });
  await runner.heartbeat(
    {
      agents: [
        { agent: "claude", version: "2.1.0", status: "current" },
        { agent: "codex", version: "0.8.0", status: "current" },
      ],
    },
    second,
  );
  expect(await runner.updateAll()).toEqual({ status: 200, body: { requested: 2 } });
  const versions = async (id: string) =>
    (
      (await runner.heartbeat({ agents: [] }, id)).body!.agents as {
        agent: string;
        version: string;
      }[]
    ).map((target) => `${target.agent}@${target.version}`);
  expect(await versions(runner.runnerId)).toEqual(["claude@2.1.0"]);
  expect(await versions(second)).toEqual(["codex@0.9.0"]);
  // Asking again does not replace a request already on its way.
  expect((await runner.updateAll()).body).toEqual({ requested: 0 });
});

test("Update all runners never moves a runner back, and asks again after a failed update", async () => {
  const runner = await fixture();
  const ahead = await runner.pair("silverbox");
  // silverbox already runs 2.2.0, newer than the newest eligible 2.1.0 (it is inside its 48 hours).
  const aheadAgents = [{ agent: "claude", version: "2.2.0", status: "current" }] as const;
  await runner.heartbeat({ agents: aheadAgents }, ahead);
  await runner.heartbeat({ agents: installed });
  expect((await runner.updateAll()).body).toEqual({ requested: 1 });
  expect((await runner.heartbeat({ agents: aheadAgents }, ahead)).body!.agents).toEqual([]);

  const [first] = (await runner.heartbeat({ agents: installed })).body!.agents as {
    id: string;
  }[];
  // While the request is on its way, Update all leaves it alone.
  expect((await runner.updateAll()).body).toEqual({ requested: 0 });
  const failed = [
    ...installed,
    {
      agent: "claude",
      version: "2.1.0",
      status: "failed",
      target: first!.id,
      error: "Coding agent claude 2.1.0 was not installed: bun install timed out",
    },
  ];
  await runner.heartbeat({ agents: failed });
  runner.advance(1000);
  // After it failed, Update all asks again under a new id, which the installer treats as new.
  expect((await runner.updateAll()).body).toEqual({ requested: 1 });
  const [second] = (await runner.heartbeat({ agents: failed })).body!.agents as {
    id: string;
    version: string;
  }[];
  expect(second!.version).toBe("2.1.0");
  expect(second!.id).not.toBe(first!.id);
  expect((await listRunnerAgents(runner.db, runner.runnerId))[0]!.pending).toMatchObject({
    status: "requested",
  });
});

test("a version whose native package changed integrity on npm is not sent", async () => {
  const runner = await fixture();
  await runner.heartbeat({ agents: installed });
  await runner.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.npmPackageVersion)
        .set({ changedIntegrity: integrity("Z") })
        .where(
          and(
            eq(q.t.npmPackageVersion.package, "@anthropic-ai/claude-agent-sdk-linux-x64"),
            eq(q.t.npmPackageVersion.version, "2.1.0-native"),
          ),
        ),
    ),
  );
  expect(await runner.update("claude", "2.1.0")).toEqual({
    status: 400,
    body: {
      error:
        "Paws has no unchanged integrity for @anthropic-ai/claude-agent-sdk-linux-x64@2.1.0-native, so it cannot send this version.",
    },
  });
});

async function automaticFixture(elapsed = 0) {
  const runner = await fixture();
  const npm = createFakeNpmRegistry();
  const { package: adapter, native } = AGENT_PACKAGES.codex!;
  const publishedAt = runner.now() + elapsed - 3 * DAY;
  for (const [version, age] of [
    ["2.12.1", publishedAt],
    ["2.13.0", runner.now() + elapsed - DAY],
  ] as const) {
    npm.publish(adapter, version, {
      publishedAt: age,
      integrity: integrity("X"),
      dependencies: { [native]: "1.0.0" },
    });
  }
  npm.publish(native, "1.0.0", {
    publishedAt,
    integrity: integrity("Y"),
    optionalDependencies: { "codex-linux-x64": `npm:${native}@1.0.0-linux-x64` },
  });
  npm.publish(native, "1.0.0-linux-x64", { publishedAt, integrity: integrity("Z") });

  const journal: string[] = [];
  const create = () =>
    createAgentUpdates({
      store: runner.db,
      catalog: createAgentCatalog({
        store: runner.db,
        registry: npm.registry,
        agents: { codex: AGENT_PACKAGES.codex! },
        now: runner.now,
      }),
      journal: (line) => journal.push(line),
      now: runner.now,
    });
  const settings = (
    newRunners: boolean,
    daily: boolean,
    hourUtc = new Date(runner.now()).getUTCHours(),
  ) =>
    updateSetting(runner.db, "settings.agent-updates", () =>
      JSON.stringify({ newRunners, daily, hourUtc, agents: { claude: false } }),
    );
  const report = async (id: string, version = "2.1.1") =>
    (
      await runner.heartbeat(
        {
          agents: [installed[0], { agent: "codex", status: "current", version }],
        },
        id,
      )
    ).body?.agents;
  return { ...runner, create, journal, settings, report };
}

test("automatic updates select recent runners and enabled agents using the eligible offer", async () => {
  const f = await automaticFixture(2 * DAY);
  f.advance(2 * DAY);
  const recent = await f.pair("recent");
  const newer = await f.pair("newer");
  f.advance(60 * 60 * 1000);
  for (const id of [f.runnerId, recent, newer])
    expect(await f.report(id, id === newer ? "3.0.0" : undefined)).toEqual([]);

  const updates = f.create();
  await f.settings(false, false);
  await updates.tick();
  expect(await f.report(recent)).toEqual([]);

  await f.settings(true, false);
  await updates.tick();
  expect(await f.report(recent)).toEqual([
    expect.objectContaining({ agent: "codex", version: "2.12.1" }),
  ]);
  expect(await f.report(f.runnerId)).toEqual([]);
  expect(await f.report(newer, "3.0.0")).toEqual([]);
  expect(f.journal).toEqual(["agent updates: requested 1 coding agent update (new runners)"]);
  expect(await f.db.run((q) => q.one(q.orm.select().from(q.t.runnerAgentTarget)))).toMatchObject({
    requestedBy: null,
  });
  expect(
    await f.db.run((q) =>
      q.one(
        q.orm
          .select()
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.action, "runner.agent_update")),
      ),
    ),
  ).toMatchObject({ userId: null, subject: `paws:auto-update ${recent}:codex@2.12.1` });
});

test("daily updates run once at the configured UTC hour, including across restart", async () => {
  const f = await automaticFixture();
  const second = await f.pair("second");
  const updates = f.create();
  const hour = new Date(f.now()).getUTCHours();
  await f.settings(false, true, (hour + 1) % 24);
  for (const id of [f.runnerId, second]) expect(await f.report(id)).toEqual([]);
  await updates.tick();
  expect(await f.report(second)).toEqual([]);

  await f.settings(false, true, hour);
  await updates.tick();
  for (const id of [f.runnerId, second]) {
    expect(await f.report(id)).toEqual([
      expect.objectContaining({ agent: "codex", version: "2.12.1" }),
    ]);
    expect(await f.report(id, "2.12.1")).toEqual([]);
    expect(await f.report(id)).toEqual([]);
  }
  expect(await readSetting(f.db, "agent-updates.last-daily")).toBe(
    new Date(f.now()).toISOString().slice(0, 10),
  );
  await updates.tick();
  await f.create().tick();
  for (const id of [f.runnerId, second]) expect(await f.report(id)).toEqual([]);
  expect(f.journal).toEqual(["agent updates: requested 2 coding agent updates (daily)"]);
});

test("a newly offered version is requested for every runner, except agents with updates off", async () => {
  const f = await automaticFixture(DAY);
  f.advance(DAY + 60 * 60 * 1000);
  const updates = f.create();
  await f.settings(true, false, (new Date(f.now()).getUTCHours() + 1) % 24);
  expect(await f.report(f.runnerId)).toEqual([]);
  await updates.tick();
  expect(await f.report(f.runnerId)).toEqual([]);

  f.advance(DAY);
  await saveAgentVersions(f.db, [
    {
      agent: "claude",
      version: "2.1.5",
      publishedAt: f.now() - 5 * DAY,
      integrity: integrity("Q"),
      status: "eligible",
      firstSeenAt: f.now() - 5 * DAY,
      reason: null,
      nativeVersion: "2.1.0-native",
      checkedAt: f.now(),
    },
  ]);
  await updates.tick();
  expect(await f.report(f.runnerId)).toEqual([
    expect.objectContaining({ agent: "codex", version: "2.13.0" }),
  ]);
  await updates.tick();
  expect(f.journal).toEqual(["agent updates: requested 1 coding agent update (new version)"]);
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROK_AGENT_ARGS, GROK_LOGIN_MESSAGE } from "../src/acp";
import type { FakeResult } from "../src/acp/testing/script";
import { emptyConfigFile, useSettingsStore } from "../src/config";
import { saveSecret, useDatabaseSecrets } from "../src/credentials";
import {
  appEventsFact,
  doctorChecks,
  formatDoctor,
  GITHUB_APP_EVENTS,
  realProbe,
  type DoctorProbe,
  type GitHubDoctorFacts,
  type ProbeFacts,
  vmProviderKeyFacts,
} from "../src/doctor";
import {
  LINEAR_WEBHOOK_FIX,
  consumeWorkspaceBootstrap,
  insertMemberVmSteps,
  putWorkspaceUser,
  type Db,
} from "../src/db";
import { grokLoginStatus } from "../src/install";
import { slackCapabilities } from "../src/slack";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { sectionSettings, seedSettings } from "./saved-settings";

async function seedWorkspace(store: Db): Promise<void> {
  await store.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.syncCursor).values([
        { name: "linear:webhook", cursorMs: 1000 },
        { name: "linear:webhook-missed", cursorMs: 2000 },
      ]),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspace).values({
        id: "workspace",
        linearOrganizationId: "org",
        name: "Workspace",
        createdAt: 1000,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values([
        { workspaceId: "workspace", repository: "acme/widgets", teamId: "team_a" },
        { workspaceId: "workspace", repository: "acme/widgets", teamId: "team_b" },
        { workspaceId: "workspace", repository: "acme/api", teamId: "team_a" },
      ]),
    );
  });
}

const NAMES = [
  "git",
  "bun",
  "home",
  "linear",
  "linear-workspace",
  "linear-team",
  "github-app",
  "github-app-installation",
  "github-app-push",
  "github-rate",
  "github-app-events",
  "claude-acp",
  "codex-acp",
  "claude",
  "codex",
  "closeout",
  "repository",
];

test("doctor reports the local prerequisites and skips webhook checks", () => {
  const checks = doctorChecks(probe(true));
  expect(checks.map((item) => item.name)).toEqual(NAMES);
  expect(checks.every((item) => item.ok)).toBe(true);
  const text = formatDoctor(checks);
  expect(text.startsWith("paws doctor\n")).toBe(true);
  expect(text).toContain("ok claude:");
  expect(text).toContain("ok github-app: app 99 configured");
  expect(text).toContain("ok github-app-installation: installation 22 on pmdroid/paws-demo");
  expect(text).toContain("ok github-app-push: push access to pmdroid/paws-demo");
  expect(text).not.toContain("token-store");
  expect(text).not.toContain("github-auth");
  expect(text).not.toContain("ngrok");
  expect(text).not.toContain("linear-webhook");
  expect(text).not.toContain("public-url");
  expect(text).not.toContain("BEGIN OPENSSH");
  expect(text).not.toContain("\n  fix:");
});

test("doctor reports where secrets are read from and fails when the key does not decrypt them", () => {
  const ready = probe(true);
  ready.facts.secrets = { where: "the database secret table", count: 3, failed: [], stored: [] };
  expect(doctorChecks(ready).find((item) => item.name === "secrets")).toMatchObject({
    ok: true,
    detail: expect.stringContaining("3 read from the database secret table"),
  });
  ready.facts.secrets.failed = ["github-app.pem"];
  expect(doctorChecks(ready).find((item) => item.name === "secrets")).toMatchObject({
    ok: false,
    detail: expect.stringContaining("does not decrypt github-app.pem"),
    fix: "Set PAWS_SECRET_KEY to the base64 of the .envelope-key these secrets were written with.",
  });
  ready.facts.secrets.failed = ["linear-oauth.json.pre-reset-x", "github-app.pem"];
  expect(doctorChecks(ready).find((item) => item.name === "secrets")).not.toHaveProperty("note");
  ready.facts.secrets.failed = ["linear-oauth.json.pre-reset-x"];
  const stray = doctorChecks(ready).find((item) => item.name === "secrets");
  expect(stray).toEqual({
    name: "secrets",
    ok: false,
    note: true,
    detail:
      "linear-oauth.json.pre-reset-x in the database secret table aren't Paws secrets and can't be decrypted with the current key",
    fix: "Remove them: they aren't used.",
  });
  expect(formatDoctor([stray!])).toContain("note secrets:");
});

test("doctor warns about secret files still on disk and names the retired copies", () => {
  const ready = probe(true);
  ready.facts.secrets = { where: "the database secret table", count: 3, failed: [], stored: [] };
  expect(doctorChecks(ready).some((item) => item.name.startsWith("secret-files"))).toBe(false);
  ready.facts.secrets.files = { kept: 2, retired: [".retired-20261128T101500Z"] };
  const checks = doctorChecks(ready);
  expect(checks.find((item) => item.name === "secret-files")).toMatchObject({
    ok: false,
    detail: "2 secret files still on disk besides the table",
  });
  expect(checks.find((item) => item.name === "secret-files-retired")).toMatchObject({
    note: true,
    detail: expect.stringContaining("retired copies in .retired-20261128T101500Z are still usable"),
  });
});

test("doctor has no settings-overrides check", () => {
  for (const ready of [probe(true), probe(false)])
    expect(doctorChecks(ready).find((item) => item.name === "settings-overrides")).toBeUndefined();
});

test("doctor checks each Slack connection's thread scopes and treats the rest as optional", () => {
  const ready = probe(true);
  ready.facts.slack = [
    {
      teamId: "T0ONE",
      capabilities: slackCapabilities(
        "app_mentions:read,channels:history,channels:read,chat:write",
      ),
    },
    { teamId: "T0TWO", capabilities: slackCapabilities("chat:write") },
  ];
  const slack = doctorChecks(ready).filter((item) => item.name.startsWith("slack"));
  expect(slack.map((item) => [item.name, item.ok, item.note ?? false])).toEqual([
    ["slack T0ONE", true, false],
    ["slack T0ONE optional", true, true],
    ["slack T0ONE reactions", true, true],
    ["slack T0TWO", false, false],
    ["slack T0TWO optional", true, true],
    ["slack T0TWO reactions", true, true],
  ]);
  expect(slack[1]!.detail).toContain("app messages would need im:history, im:write");
  expect(slack[1]!.detail).toContain("Slack Code is not available yet");
  expect(slack[3]!.detail).toBe(
    "channel threads need app_mentions:read, channels:history, channels:read",
  );
  expect(slack[3]!.fix).toContain("Reconnect Slack");
});

test("doctor notes a Slack connection without reactions:write and still passes", () => {
  const ready = probe(true);
  const threads = "app_mentions:read,channels:history,channels:read,chat:write";
  ready.facts.slack = [{ teamId: "T0OLD", capabilities: slackCapabilities(threads) }];
  const checks = doctorChecks(ready);
  expect(checks.every((item) => item.ok)).toBe(true);
  expect(checks.find((item) => item.name === "slack T0OLD reactions")).toEqual({
    name: "slack T0OLD reactions",
    ok: true,
    note: true,
    detail:
      "Slack T0OLD: reactions are off. Add reactions:write to the Slack app and reconnect Slack to show 🐾 on messages Paws takes up. Reconnecting resets the channel setup and member links.",
  });
  ready.facts.slack = [
    { teamId: "T0NEW", capabilities: slackCapabilities(`${threads},reactions:write`) },
  ];
  expect(doctorChecks(ready).some((item) => item.name.endsWith("reactions"))).toBe(false);
});

test("doctor reports whether the exe.dev token is present and readable", () => {
  const exeDev = (status: ProbeFacts["exeDevToken"]) => {
    const ready = probe(true);
    if (status !== undefined) ready.facts.exeDevToken = status;
    return doctorChecks(ready).find((item) => item.name === "exe-dev");
  };
  expect(exeDev(undefined)).toBeUndefined();
  expect(exeDev("readable")).toEqual({
    name: "exe-dev",
    ok: true,
    detail: "token present and readable",
  });
  expect(exeDev("absent")).toMatchObject({ ok: true, note: true });
  for (const status of ["empty", "unreadable"] as const) {
    const item = exeDev(status);
    expect(item?.ok).toBe(false);
    expect(item?.fix).toContain("Settings › Runner VMs");
  }
});

test("doctor checks a VM provider's key only when the setting or a VM names it", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-doctor-vm-"));
  const { db, close } = await tempStore();
  try {
    const names = async (settings?: { provider?: "exe-dev" | "boat" | "instabox" }) => {
      const ready = probe(true);
      Object.assign(ready.facts, await vmProviderKeyFacts(home, settings, db));
      return doctorChecks(ready)
        .map((item) => item.name)
        .filter((name) => ["exe-dev", "boat", "instabox"].includes(name));
    };
    expect(await names()).toEqual(["exe-dev"]);
    expect(await names({ provider: "boat" })).toEqual(["boat"]);
    await putWorkspaceUser(db, { id: "me", linearUserId: "me", name: "me", email: "me@x.invalid" });
    await consumeWorkspaceBootstrap(db, {
      id: "ws",
      organizationId: "org",
      name: "Test",
      userId: "me",
      tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", 1)),
      now: 1,
    });
    await db.run((q) =>
      insertMemberVmSteps(q, {
        id: "vm",
        workspaceId: "ws",
        userId: "me",
        vmName: "me-paws",
        pool: null,
        provider: "instabox",
        now: 1,
      }),
    );
    expect(await names()).toEqual(["exe-dev", "instabox"]);
    const boat = (await vmProviderKeyFacts(home, { provider: "boat" }, null)).boatToken;
    expect(boat).toBe("absent");
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("doctor reports the Tailscale auth key like the exe.dev token", () => {
  const tailscale = (status: ProbeFacts["tailscaleAuthKey"], publicUrl?: string) => {
    const ready = probe(true);
    if (status !== undefined) ready.facts.tailscaleAuthKey = status;
    if (publicUrl !== undefined) ready.facts.publicUrl = publicUrl;
    return doctorChecks(ready).find((item) => item.name === "tailscale-authkey");
  };
  expect(tailscale(undefined)).toBeUndefined();
  expect(tailscale("readable")).toEqual({
    name: "tailscale-authkey",
    ok: true,
    detail: "auth key present and readable",
  });
  expect(tailscale("absent", "https://paws.example.com")).toMatchObject({ ok: true, note: true });
  const tailnet = tailscale("absent", "https://agentbox.taile07e4.ts.net:8787");
  expect(tailnet?.ok).toBe(false);
  expect(tailnet?.fix).toContain("Settings › Runner VMs");
  for (const status of ["empty", "unreadable"] as const) {
    const item = tailscale(status);
    expect(item?.ok).toBe(false);
    expect(item?.fix).toContain("tag:paws-runner");
  }
});

test("doctor fails without a Linear workspace and says how to configure one", () => {
  const unconfigured = probe(true);
  delete unconfigured.env.PAWS_PUBLIC_DASHBOARD;
  const checks = doctorChecks(unconfigured);
  const workspace = checks.find((item) => item.name === "linear-workspace");
  expect(workspace?.ok).toBe(false);
  expect(workspace?.fix).toContain("PAWS_PUBLIC_DASHBOARD=1");
  expect(workspace?.fix).toContain("docs/workspace-access.md");
  expect(formatDoctor(checks)).toContain("missing linear-workspace:");
});

test("doctor fails while no Linear workspace admin has signed in", () => {
  const pending = probe(true);
  pending.facts.workspace = null;
  const workspace = doctorChecks(pending).find((item) => item.name === "linear-workspace");
  expect(workspace?.ok).toBe(false);
  expect(workspace?.detail).toContain("signed in");
});

test("doctor passes linear-team for every team unless one team is set", () => {
  const unset = probe(true);
  unset.facts = { ...unset.facts, team: null, teamId: null };
  unset.facts.linear = { ...unset.facts.linear, teamFound: false };
  const all = doctorChecks(unset).find((item) => item.name === "linear-team");
  expect(all).toEqual({ name: "linear-team", ok: true, detail: "all teams Paws is delegated in" });

  const found = doctorChecks(probe(true)).find((item) => item.name === "linear-team");
  expect(found).toEqual({ name: "linear-team", ok: true, detail: "ENG" });

  const unknown = probe(true);
  unknown.facts.linear = { ...unknown.facts.linear, teamFound: false };
  const missing = doctorChecks(unknown).find((item) => item.name === "linear-team");
  expect(missing?.ok).toBe(false);
  expect(missing?.detail).toBe("team was not found");
  expect(missing?.fix).toBe(
    "Check LINEAR_TEAM or LINEAR_TEAM_ID, or unset them to poll every team.",
  );
});

test("doctor names what is missing and does not print secret values", () => {
  const checks = doctorChecks(
    probe(
      false,
      {
        LINEAR_WEBHOOK_SECRET: "whsec_do_not_print",
        GITHUB_APP_PRIVATE_KEY_PATH: "/tmp/missing.pem",
      },
      { webhooks: true },
    ),
  );
  expect(checks.every((item) => item.ok)).toBe(false);
  const text = formatDoctor(checks);
  expect(text).toContain("missing linear:");
  expect(text).toContain("missing github-app:");
  expect(text).toContain("ok linear-webhook:");
  expect(text).not.toContain("ngrok");
  expect(text).not.toContain("linear-mode");
  expect(text).toContain("missing public-url:");
  expect(text).toContain(".agents/closeout.yaml: invalid YAML");
  expect(checks.filter((item) => !item.ok).every((item) => item.fix !== undefined)).toBe(true);
  expect(text).not.toContain("whsec_do_not_print");
});

test("doctor warns when Linear may have disabled the webhook and says how to re-enable it", () => {
  const ready = probe(true);
  ready.facts.webhooks = true;
  ready.facts.linearWebhook = null;
  expect(doctorChecks(ready).find((item) => item.name === "linear-webhook-delivery")?.ok).toBe(
    true,
  );
  ready.facts.linearWebhook = { reason: "missed", lastVerifiedMs: 1000, missedMs: 2000 };
  const text = formatDoctor(doctorChecks(ready));
  expect(text).toContain(
    "missing linear-webhook-delivery: Linear session webhooks aren't arriving; Paws is polling every minute",
  );
  expect(text).toContain(`  fix: ${LINEAR_WEBHOOK_FIX}`);
  ready.facts.webhooks = false;
  expect(formatDoctor(doctorChecks(ready))).not.toContain("linear-webhook-delivery");
});

test("doctor reads the GitHub App key and webhook secret the resolver picks", () => {
  const saved = probe(true);
  saved.facts.githubDoctor = { ...githubReady(), privateKeyPath: null, privateKeyReadable: true };
  saved.facts.githubWebhookSecret = true;
  const checks = doctorChecks(saved);
  expect(checks.find((item) => item.name === "github-app")).toMatchObject({
    ok: true,
    detail: "app 99 configured (key saved in Settings)",
  });
  expect(checks.map((item) => item.name)).toContain("github-webhook");
  const unusable = probe(true);
  unusable.facts.githubDoctor = { ...githubReady(), privateKeyReadable: false };
  expect(doctorChecks(unusable).find((item) => item.name === "github-app")).toMatchObject({
    ok: false,
    detail: "GitHub App private key is not a usable key",
  });
  saved.facts.githubDoctor = { ...githubReady(), privateKeyPath: null, privateKeyReadable: false };
  expect(doctorChecks(saved).find((item) => item.name === "github-app")?.ok).toBe(false);
});

test("doctor shows whether GitHub webhook deliveries arrive", () => {
  const waiting = probe(true);
  waiting.env.GITHUB_WEBHOOK_SECRET = "github-secret";
  const missing = doctorChecks(waiting).find((item) => item.name === "github-webhook");
  expect(missing).toMatchObject({
    ok: false,
    detail: "no signed GitHub webhook delivery has arrived",
  });
  expect(missing?.fix).toContain("Merge groups");
  waiting.facts.githubDelivery = { event: "check_suite", receivedAt: Date.UTC(2026, 9, 23, 9) };
  expect(doctorChecks(waiting).find((item) => item.name === "github-webhook")).toMatchObject({
    ok: true,
    detail: "last check_suite delivery at 2026-10-23T09:00:00.000Z",
  });
  expect(doctorChecks(probe(true)).map((item) => item.name)).not.toContain("github-webhook");
});

test("doctor passes Closeout without a checkout and loads configured local policies", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-doctor-policy-"));
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  try {
    await seedWorkspace(db);
    const env = { HOME: home, PAWS_HOME: home, PATH: process.env.PATH ?? "" };
    const ready = await realProbe(env, db);
    expect(ready.facts.linearWebhook).toEqual({
      reason: "missed",
      lastVerifiedMs: 1000,
      missedMs: 2000,
    });
    expect(ready.facts.repos).toEqual(["acme/api", "acme/widgets"]);
    expect(ready.facts.workspace).toBe("Workspace");
    expect(ready.facts.closeout).toEqual({
      ok: true,
      detail: "policy loads from each repository's origin/main on the runner",
      fix: null,
    });

    const localRoot = join(home, "policies");
    mkdirSync(join(localRoot, ".agents"), { recursive: true });
    writeFileSync(join(localRoot, ".agents/closeout.yaml"), 'specVersion: "0.1"\nitems: []\n');
    await seedSettings(db, '[closeout.projects."acme/widgets"]\npolicy_root = "policies"\n');
    await settings.refresh();
    expect((await realProbe(env, db)).facts.closeout).toEqual({
      ok: true,
      detail: "local policy loads for acme/widgets",
      fix: null,
    });
    writeFileSync(join(localRoot, ".agents/closeout.yaml"), "invalid");
    const broken = await realProbe(env, db);
    expect(broken.facts.closeout).toMatchObject({
      ok: false,
      detail: "configured local Closeout policy for acme/widgets is invalid",
    });
    expect(broken.facts.closeout.fix?.includes("\n")).toBe(false);
    const lines = formatDoctor(doctorChecks(broken)).split("\n");
    const index = lines.findIndex((line) => line.startsWith("missing closeout:"));
    expect(lines[index]).toBe(
      "missing closeout: configured local Closeout policy for acme/widgets is invalid",
    );
    expect(lines[index + 1]).toBe(`  fix: ${broken.facts.closeout.fix}`);
  } finally {
    settings.release();
    await close();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test("doctor names the chosen repositories and fails when none is chosen", () => {
  const ready = probe(true);
  ready.facts.repos = ["acme/api", "acme/widgets"];
  expect(doctorChecks(ready).find((item) => item.name === "repository")).toMatchObject({
    ok: true,
    detail: "acme/api, acme/widgets",
  });
  ready.facts.repos = [];
  expect(doctorChecks(ready).find((item) => item.name === "repository")).toMatchObject({
    ok: false,
    detail: "no repository is chosen",
  });
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

test("doctor is green with no claude when the implementer is grok", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-doctor-grok-"));
  const scriptPath = join(root, "script.json");
  const resultPath = join(root, "result.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({ authMethods: [{ id: "cached_token", name: "Cached login" }], steps: [] }),
  );
  const status = await grokLoginStatus({
    command: process.execPath,
    args: [fakeAgent, resultPath, scriptPath, ...GROK_AGENT_ARGS],
    env: {
      ...process.env,
    },
  });
  expect(status.loggedIn).toBe(true);
  expect(status.detail).toBe("cached_token");
  expect(status.args).toEqual([fakeAgent, resultPath, scriptPath, ...GROK_AGENT_ARGS]);
  expect(status.args.join(" ")).not.toContain("yolo");
  expect(status.args.join(" ")).not.toContain("always-approve");
  const trace = JSON.parse(await Bun.file(resultPath).text()) as FakeResult;
  expect(trace.methods).toEqual(["initialize"]);
  expect(trace.argv).toEqual([...GROK_AGENT_ARGS]);
  const ready = probe(true);
  const checks = doctorChecks(
    {
      ...ready,
      facts: {
        ...ready.facts,
        claudeAdapter: { ok: false, detail: "claude-agent-acp is not installed" },
        claudeLogin: { ok: false, detail: "claude is not installed" },
      },
    },
    { config: { agents: { implementer: "grok" } }, grok: status },
  );
  expect(checks.every((item) => item.ok)).toBe(true);
  const text = formatDoctor(checks);
  expect(text).toContain("ok grok: cached_token");
  expect(text).toContain("note claude: not required by configured agent profiles");
  expect(text).toContain("note claude-acp: not required by configured agent profiles");
  expect(text).toContain("ok codex:");
  expect(text).not.toContain("missing");
});

test("doctor requires providers used by either default role", () => {
  const config = emptyConfigFile();
  const defaults = {
    implementer: { agent: "claude", model: "model-a" },
    reviewer: { agent: "claude", model: "model-b" },
  } as const;
  config.agentSettings = { defaults };
  const ready = probe(true);
  ready.facts.codexAdapter = { ok: false, detail: "Codex adapter absent" };
  ready.facts.codexLogin = { ok: false, detail: "Codex login absent" };
  const claudeOnly = doctorChecks(ready, { config });
  expect(claudeOnly.every((item) => item.ok)).toBe(true);
  expect(claudeOnly.find((item) => item.name === "codex")?.note).toBe(true);
  config.agentSettings = { defaults: { ...defaults, reviewer: { agent: "grok", model: null } } };
  const missingGrok = doctorChecks(ready, { config });
  expect(missingGrok.find((item) => item.name === "grok")?.ok).toBe(false);
  expect(missingGrok.find((item) => item.name === "codex")?.note).toBe(true);
  config.agentSettings = {
    defaults: {
      implementer: { agent: "codex", model: null },
      reviewer: { agent: "grok", model: null },
    },
  };
  const missingBoth = doctorChecks(ready, { config });
  expect(missingBoth.filter((item) => !item.ok).map((item) => item.name)).toEqual([
    "codex-acp",
    "grok",
    "codex",
  ]);
});

test("doctor uses role profiles and Grok status carried by the real probe", () => {
  const ready = probe(true);
  ready.facts.agentProfiles = [
    { implementer: { agent: "grok", model: null }, reviewer: { agent: "claude", model: null } },
  ];
  ready.facts.grokLogin = {
    installed: true,
    loggedIn: true,
    authMethods: ["cached_token"],
    detail: "cached_token",
    args: [],
  };
  ready.facts.codexAdapter = { ok: false, detail: "unused" };
  ready.facts.codexLogin = { ok: false, detail: "unused" };
  const checks = doctorChecks(ready);
  expect(checks.every((item) => item.ok)).toBe(true);
  expect(checks.find((item) => item.name === "grok")?.detail).toBe("cached_token");
  expect(checks.find((item) => item.name === "codex")?.note).toBe(true);
});

test("doctor requires Linear credentials alongside the GitHub App checks", () => {
  const ready = probe(true);
  ready.facts = {
    ...ready.facts,
    team: null,
    teamId: null,
    linear: {
      attempted: false,
      reachable: false,
      viewerId: null,
      viewerMatches: false,
      teamFound: false,
      error: null,
    },
  };
  const checks = doctorChecks(ready);
  expect(checks.find((item) => item.name === "linear")?.ok).toBe(false);
  const names = checks.map((item) => item.name);
  for (const name of ["github-app", "github-app-installation", "github-app-push", "linear"])
    expect(names).toContain(name);
  for (const name of ["github-auth", "github-token-store", "gh-login", "gh-push"])
    expect(names).not.toContain(name);
  expect(formatDoctor(checks)).not.toContain("ghs_");
});

test("missing App credentials are one actionable line that names the GitHub App doc", () => {
  const ready = probe(true);
  ready.facts = { ...ready.facts, githubDoctor: { ...githubReady(), appId: null } };
  const checks = doctorChecks(ready);
  const text = formatDoctor(checks);
  const missing = text.split("\n").filter((line) => line.startsWith("missing"));
  expect(missing).toEqual(["missing github-app: GitHub App id is required"]);
  expect(text).toContain("docs/github-app.md");
  expect(checks.map((item) => item.name)).not.toContain("github-app-installation");
  expect(text).not.toContain("login github");
});

test("a missing installation or push access fails with the App fix", () => {
  const notInstalled = probe(true);
  notInstalled.facts = {
    ...notInstalled.facts,
    githubDoctor: {
      ...githubReady(),
      installation: { ok: false, detail: "the GitHub App is not installed on pmdroid/paws-demo" },
      push: { ok: false, detail: "GitHub App installation was not checked" },
    },
  };
  const installation = doctorChecks(notInstalled).find(
    (item) => item.name === "github-app-installation",
  );
  expect(installation?.ok).toBe(false);
  expect(installation?.fix).toContain("Settings > Integrations");

  const readOnly = probe(true);
  readOnly.facts = {
    ...readOnly.facts,
    githubDoctor: {
      ...githubReady(),
      push: { ok: false, detail: "no push access to pmdroid/paws-demo" },
    },
  };
  const push = doctorChecks(readOnly).find((item) => item.name === "github-app-push");
  expect(push?.ok).toBe(false);
  expect(push?.fix).toContain("Contents, Pull requests and Issues write");
});

test("a GitHub App without the comment and review events is reported", () => {
  const facts = appEventsFact(200, {
    events: ["check_run", "check_suite", "status", "pull_request", "merge_group", "push"],
  });
  expect(facts).toEqual({
    ok: false,
    detail:
      "not subscribed to pull_request_review, pull_request_review_comment, issue_comment, release",
  });
  expect(appEventsFact(200, { events: [...GITHUB_APP_EVENTS] }).ok).toBe(true);
  expect(appEventsFact(401, {}).ok).toBe(false);

  const missing = probe(true);
  missing.facts = { ...missing.facts, githubDoctor: { ...githubReady(), events: facts } };
  const events = doctorChecks(missing).find((item) => item.name === "github-app-events");
  expect(events?.ok).toBe(false);
  expect(events?.fix).toContain("Pull request review comment, Issue comment");
});

test("doctor fails with one actionable line when grok has no auth method", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-doctor-nologin-"));
  const scriptPath = join(root, "script.json");
  const resultPath = join(root, "result.json");
  writeFileSync(scriptPath, JSON.stringify({ authMethods: [], steps: [{ type: "hang" }] }));
  const status = await grokLoginStatus({
    command: process.execPath,
    args: [fakeAgent, resultPath, scriptPath, ...GROK_AGENT_ARGS],
    env: {
      ...process.env,
    },
    timeoutMs: 5_000,
  });
  expect(status.loggedIn).toBe(false);
  expect(status.detail).toBe(GROK_LOGIN_MESSAGE);
  const checks = doctorChecks(probe(true), {
    config: { agents: { implementer: "grok" } },
    grok: status,
  });
  const missing = formatDoctor(checks)
    .split("\n")
    .filter((line) => line.startsWith("missing"));
  expect(missing).toEqual([`missing grok: ${GROK_LOGIN_MESSAGE}`]);
});

test("doctor notes when deploy lag can't be checked", () => {
  const detail = "deploy lag can't be checked: the running checkout has no GitHub origin remote";
  const unavailable = "the running checkout has no GitHub origin remote";
  expect(
    doctorChecks(probe(true), { deployLagUnavailable: unavailable }).filter(
      (check) => check.name === "deploy-lag",
    ),
  ).toEqual([{ name: "deploy-lag", ok: true, detail, note: true }]);
  expect(doctorChecks(probe(true)).some((check) => check.name === "deploy-lag")).toBe(false);
});

function probe(
  ok: boolean,
  env: Record<string, string> = {},
  facts: Partial<ProbeFacts> = {},
): DoctorProbe {
  const ready = ok
    ? {
        PAWS_PUBLIC_DASHBOARD: "1",
      }
    : env;
  return {
    env: { HOME: "/tmp/paws-home", ...ready },
    bunVersion: ok ? "1.4.2" : null,
    facts: ok ? greenFacts() : redFacts(facts),
    which(bin) {
      return ok ? `/usr/bin/${bin}` : null;
    },
    stat() {
      return ok ? { mode: 0o100600 } : null;
    },
    canWrite() {
      return ok;
    },
  };
}

function githubReady(): GitHubDoctorFacts {
  return {
    appId: "99",
    installationId: "22",
    privateKeyPath: "/tmp/paws-home/.paws/secrets/github-app.pem",
    installation: { ok: true, detail: "installation 22 on pmdroid/paws-demo" },
    push: { ok: true, detail: "push access to pmdroid/paws-demo" },
    rate: { ok: true, detail: "4800 remaining" },
    events: { ok: true, detail: "subscribed to 8 events Paws uses" },
  };
}

function greenFacts(): ProbeFacts {
  return {
    configError: null,
    githubDoctor: githubReady(),
    webhooks: false,
    workspace: "Paws Demo",
    publicUrl: null,
    repos: ["pmdroid/paws-demo"],
    team: "ENG",
    teamId: "team_eng",
    claudeAdapter: { ok: true, detail: "claude-agent-acp 0.88.0" },
    codexAdapter: { ok: true, detail: "codex-acp 2.1.1" },
    claudeLogin: { ok: true, detail: "claude.ai" },
    codexLogin: { ok: true, detail: "logged in" },
    closeout: { ok: true, detail: "policy loads on origin/main", fix: null },
    linear: {
      attempted: true,
      reachable: true,
      viewerId: "viewer_1",
      viewerMatches: true,
      teamFound: true,
      error: null,
    },
  };
}

function redFacts(override: Partial<ProbeFacts>): ProbeFacts {
  return {
    configError: null,
    githubDoctor: {
      appId: null,
      installationId: null,
      privateKeyPath: "/tmp/missing.pem",
      installation: { ok: false, detail: "GitHub App credentials are missing" },
      push: { ok: false, detail: "GitHub App installation was not checked" },
      rate: { ok: false, detail: "rate limit was not read" },
      events: { ok: false, detail: "GitHub App events were not read" },
    },
    webhooks: false,
    publicUrl: null,
    repos: [],
    team: null,
    teamId: null,
    claudeAdapter: { ok: false, detail: "claude-agent-acp is not installed" },
    codexAdapter: { ok: false, detail: "codex-acp is not installed" },
    claudeLogin: { ok: false, detail: "claude auth login" },
    codexLogin: { ok: false, detail: "codex login" },
    closeout: {
      ok: false,
      detail: "policy on origin/main is malformed",
      fix: ".agents/closeout.yaml: invalid YAML",
    },
    linear: {
      attempted: false,
      reachable: false,
      viewerId: null,
      viewerMatches: false,
      teamFound: false,
      error: null,
    },
    ...override,
  };
}

test("doctor reports the Linear client from the same source Paws resolves", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-doctor-linear-client-"));
  const { db, close } = await tempStore();
  const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
  try {
    const env = { HOME: home, PAWS_HOME: home, PATH: process.env.PATH ?? "" };
    const clientCheck = async (extra: Record<string, string>) =>
      doctorChecks(await realProbe({ ...env, ...extra }, db)).find(
        (item) => item.name === "linear-client",
      );
    expect(await clientCheck({})).toMatchObject({ ok: false, detail: "no Linear OAuth client" });
    await saveSecret(
      join(home, "secrets/linear-browser-client.json"),
      JSON.stringify({ clientId: "settings-id", clientSecret: "settings-marker" }),
    );
    expect(await clientCheck({})).toMatchObject({ ok: true, detail: "OAuth client from settings" });
    expect(
      await clientCheck({ LINEAR_CLIENT_ID: "env-id", LINEAR_CLIENT_SECRET: "env-marker" }),
    ).toMatchObject({ ok: true, detail: "OAuth client from environment" });
    const mismatched = await clientCheck({ LINEAR_CLIENT_SECRET: "env-marker" });
    expect(mismatched?.ok).toBe(false);
    expect(mismatched?.detail).toContain(
      "LINEAR_CLIENT_SECRET is set in the environment, but the client id comes from Settings",
    );
    expect(mismatched?.detail).not.toContain("marker");
  } finally {
    await secrets.close();
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});

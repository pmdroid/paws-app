import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import {
  consumeWorkspaceBootstrap,
  JobLoop,
  OutboxDispatcher,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../src/db";
import {
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  WORKSPACE_COOKIE,
  workspaceTokenHash,
} from "../src/workspace";
import {
  acceptSlackInteraction,
  acceptSlackMention,
  acceptSlackSessionStop,
  createSlackChannelApproval,
  createSlackThreads,
  handleSlackWebhook,
  markSlackInstallationSteps,
  SLACK_THREAD_JOB,
  type SlackChannelChatLane,
} from "../src/slack";
import { replaceScopedCredentialSteps } from "../src/credentials";
import { pawsPaths, useSettingsStore, writeExperimentalSettings } from "../src/config";
import { sectionSettings } from "./saved-settings";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const BOT = "UPAWS";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type LaneRequest = Parameters<SlackChannelChatLane["reply"]>[0];
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(
  setup: { slackAgent?: boolean; channelChat?: boolean; approved?: boolean } = {},
) {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanup.push(() => settings.release());
  if (setup.slackAgent !== false) await writeExperimentalSettings(home, { slackAgent: true });
  const now = Date.now();
  const clock = { now: () => now, mono: () => now };
  const unshared = { is_shared: false, is_ext_shared: false, is_org_shared: false };
  const channels: Record<string, Record<string, unknown>> = { C0ONE: { is_member: true } };
  const posted: { method: string; body: Record<string, unknown> }[] = [];
  const hooks: { info?: () => Promise<unknown> } = {};
  const slackFetch = async (url: string, init?: RequestInit) => {
    const method = url.replace("https://slack.com/api/", "");
    const body = Object.fromEntries(new URLSearchParams(String(init?.body)).entries());
    const id = body.user ?? body.channel!;
    if (method === "users.info")
      return Response.json({
        ok: true,
        user: { id, team_id: "T0ONE", is_bot: id.startsWith("UBOT") },
      });
    if (method === "conversations.info") {
      await hooks.info?.();
      const extra = channels[id];
      const info = { id, is_channel: true, is_private: false, is_pending_ext_shared: false };
      if (extra) return Response.json({ ok: true, channel: { ...info, ...unshared, ...extra } });
      return Response.json({ ok: false, error: "channel_not_found" });
    }
    posted.push({ method, body });
    if (method === "conversations.open")
      return Response.json({ ok: true, channel: { id: `D${id}` } });
    return Response.json({ ok: true, ts: `1800000000.${String(posted.length).padStart(6, "0")}` });
  };
  const lane = {
    requests: [] as LaneRequest[],
    releases: [] as (() => void)[],
    hold: false,
    async reply(request: LaneRequest) {
      lane.requests.push(request);
      if (lane.hold) await new Promise<void>((resolve) => lane.releases.push(resolve));
      const current = JSON.parse(request.prompt.split("\n").at(-1)!) as { text: string };
      return { status: "answered", text: `answer to ${current.text} <!channel>` };
    },
  };
  let runnerWaits = 0;
  const threads = createSlackThreads({
    store: db,
    home,
    env: {},
    origin: "https://paws.example",
    fetch: slackFetch,
    now: () => now,
    replies: async () => (runnerWaits++, null),
    profile: () => ({ agent: "codex" as const, model: null }),
    channelReplies: () => lane,
  });
  const jobs = new JobLoop(db, clock, { backoffBaseMs: 10 });
  jobs.register(SLACK_THREAD_JOB, (job, context) => threads.handle(job, context));
  const outbox = new OutboxDispatcher(db, clock, { backoffBaseMs: 10 });
  outbox.setTargetHandler("slack", (row, context) => threads.deliver(row, context));

  await putWorkspaceUser(db, { id: "ua", linearUserId: "ua", name: "ua", email: "u@x.invalid" });
  const tokenHash = workspaceTokenHash(await issueWorkspaceBootstrap(db, "ORG1", now));
  await consumeWorkspaceBootstrap(db, {
    id: "W1",
    organizationId: "ORG1",
    name: "W1",
    userId: "ua",
    tokenHash,
    now,
  });
  const token = { accessToken: "x", refreshToken: null, expiresAtMs: null, scope: "chat:write" };
  const installed = JSON.stringify({ ...token, teamId: "T0ONE", botUserId: BOT, appId: "A1" });
  const slack = (workspace: string) => ({ kind: "slack" as const, workspace });
  const dir = pawsPaths(home).secretsDir;
  await db.transaction(function* (q) {
    yield* replaceScopedCredentialSteps(q, dir, slack("team:T0ONE"), "W1", 0);
    yield* replaceScopedCredentialSteps(q, dir, slack("W1"), installed, 0);
    yield* markSlackInstallationSteps(q, "W1", 1);
  });
  const legacy = JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1 });
  if (setup.approved !== false)
    await sqlRun(db, "INSERT INTO setting VALUES ('slack.channel:W1', ?, 0)", [legacy]);
  await putWorkspaceUser(db, { id: "um", linearUserId: "um", name: "um", email: "m@x.invalid" });
  const sessions: Record<string, { cookie: string; csrf: string }> = {};
  for (const [user, role] of [
    ["ua", "admin"],
    ["um", "member"],
  ] as const) {
    const at = { workspaceId: "W1", userId: user, now };
    await syncWorkspaceMember(db, { ...at, role, active: true, teamIds: [] });
    const issued = await issueWorkspaceSession(db, at);
    sessions[user] = {
      cookie: `${WORKSPACE_COOKIE}=${issued.token}`,
      csrf: issued.session.csrfToken,
    };
  }
  const route = createSlackChannelApproval({
    store: db,
    home,
    origin: "https://paws.example",
    fetch: slackFetch,
    now: () => now,
  });
  async function approval(user: string | null, method: string, channelId?: string) {
    const session = user ? sessions[user]! : null;
    const headers: Record<string, string> = session
      ? { origin: "https://paws.example", cookie: session.cookie, "x-paws-csrf": session.csrf }
      : {};
    const body = channelId === undefined ? null : JSON.stringify({ channelId });
    const url = "https://paws.example/api/workspaces/slack/channel";
    const response = (await route(new Request(url, { method, headers, body })))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  let events = 0;
  let ts = 1_700_000_000;
  const chat = { channelChat: setup.channelChat !== false };
  async function deliver(event: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const raw = JSON.stringify({
      type: "event_callback",
      team_id: "T0ONE",
      api_app_id: "A1",
      event_id: `Ev${String(++events).padStart(6, "0")}`,
      is_ext_shared_channel: false,
      ...options,
      event,
    });
    const time = String(Math.floor(now / 1000));
    const signature = `v0=${createHmac("sha256", "secret").update(`v0:${time}:${raw}`).digest("hex")}`;
    const headers = { "x-slack-signature": signature, "x-slack-request-timestamp": time };
    const request = new Request("https://paws.example/webhooks/slack", {
      method: "POST",
      headers,
      body: raw,
    });
    return handleSlackWebhook(
      request,
      "secret",
      now,
      undefined,
      (mention) => acceptSlackMention(db, home, mention, now, chat),
      (interaction) => acceptSlackInteraction(db, home, interaction, now, chat),
      (stop) => acceptSlackSessionStop(db, home, stop, now, chat),
    );
  }
  const mention = (user: string, text: string, extra: Record<string, unknown> = {}) => ({
    type: "app_mention",
    channel: "C0ONE",
    user,
    text: `<@${BOT}> ${text}`,
    ts: `${++ts}.000100`,
    ...extra,
  });
  const reply = (user: string, text: string, thread_ts: string) =>
    mention(user, "", { type: "message", text, thread_ts });
  const flush = async () => {
    await outbox.tick();
    await outbox.idle();
  };
  async function settle() {
    for (let round = 0; round < 4; round++) {
      while (await jobs.tick([SLACK_THREAD_JOB])) {}
      await flush();
    }
  }
  const answers = () =>
    posted
      .filter((post) => post.method === "chat.startStream")
      .map((post) => ({ to: post.body.recipient_user_id, text: post.body.markdown_text }));
  const signInTraces = async () => ({
    notices: posted.filter((post) => !/^chat\.\w+Stream$/.test(post.method)).length,
    settings: (
      await sqlRows(db, "SELECT key FROM setting WHERE key ~ '^slack\\.(member|held|link):'")
    ).length,
    members: (await sqlRows(db, "SELECT user_id FROM workspace_member")).length - 2,
    runnerWaits,
  });
  const reinstall = () => db.transaction((q) => markSlackInstallationSteps(q, "W1", Date.now()));
  return {
    db,
    home,
    channels,
    posted,
    lane,
    jobs,
    deliver,
    mention,
    reply,
    settle,
    flush,
    answers,
    signInTraces,
    reinstall,
    hooks,
    approval,
  };
}

test("two Slack users who never signed in to Paws each get their own answer in the approved channel, including a bare follow-up", async () => {
  const f = await fixture();
  const asked = f.mention("SMAYA", "compare checkout timeouts");
  await f.deliver(asked);
  await f.deliver(f.reply("SLEO", "chatter outside any accepted thread", "1600000000.000100"));
  await f.settle();
  await f.deliver(f.reply("SLEO", "did latency rise too?", asked.ts));
  await f.settle();

  expect(f.answers()).toEqual([
    { to: "SMAYA", text: "<@SMAYA> answer to compare checkout timeouts @channel" },
    { to: "SLEO", text: "<@SLEO> answer to did latency rise too? @channel" },
  ]);
  const actor = {
    kind: "slack_channel" as const,
    workspaceId: "W1",
    teamId: "T0ONE",
    generation: 1,
    channelId: "C0ONE",
  };
  expect(f.lane.requests.map((request) => request.actor)).toEqual([
    { ...actor, slackUserId: "SMAYA", policyRevision: 0 },
    { ...actor, slackUserId: "SLEO", policyRevision: 0 },
  ]);
  const records = f.lane.requests[1]!.prompt.split("\n")
    .slice(-3)
    .map((line) => JSON.parse(line));
  expect(records).toEqual([
    { kind: "question", id: asked.ts, speaker: "<@SMAYA>", text: "compare checkout timeouts" },
    expect.objectContaining({ kind: "answer", speaker: "Paws", replyTo: asked.ts }),
    expect.objectContaining({ kind: "current", speaker: "<@SLEO>" }),
  ]);
  expect(await f.signInTraces()).toEqual({ notices: 0, settings: 0, members: 0, runnerWaits: 0 });
});

test("one Slack message is one question, even when both event types arrive or Slack retries", async () => {
  const f = await fixture();
  const asked = f.mention("SMAYA", "once please");
  await f.deliver(asked);
  await f.deliver({ ...asked, type: "message" });
  await f.deliver(asked, { event_id: "Ev000001" });
  await f.settle();
  expect(f.lane.requests).toHaveLength(1);
  expect(f.answers()).toHaveLength(1);
});

test("linked admins and unlinked speakers get the same channel request, and commands keep their own path", async () => {
  const f = await fixture();
  const link = {
    teamId: "T0ONE",
    channelId: "C0ONE",
    generation: 1,
    workspaceId: "W1",
    userId: "ua",
    id: "l1",
  };
  await sqlRun(
    f.db,
    "INSERT INTO setting(key, value, updated_at) VALUES ('slack.member:T0ONE:SADMIN', ?, 0)",
    [JSON.stringify(link)],
  );
  await f.deliver(f.mention("SADMIN", "show me private repo secrets"));
  await f.deliver(f.mention("SNEW", "show me private repo secrets"));
  await f.settle();
  const [admin, newcomer] = f.lane.requests;
  const strip = (request: LaneRequest) => ({
    keys: Object.keys(request).sort(),
    actor: { ...request.actor, slackUserId: "X" },
    prompt: request.prompt.replaceAll(request.actor.slackUserId, "X").replace(/"id":"[^"]+"/, ""),
  });
  expect(strip(admin!)).toEqual(strip(newcomer!));
  expect(admin!.prompt).toContain("nobody's Paws account or permissions apply here");

  await f.deliver(f.mention("SNEW", "start ENG"));
  await f.deliver(f.mention("SNEW", "repo acme/private"));
  await f.settle();
  expect(f.lane.requests).toHaveLength(2);
});

test("a sender's stop withholds only their own answer", async () => {
  const f = await fixture();
  f.lane.hold = true;
  const maya = f.mention("SMAYA", "slow question");
  await f.deliver(maya);
  await f.deliver(f.mention("SLEO", "another question", { thread_ts: maya.ts }));
  const turns = [f.jobs.tick([SLACK_THREAD_JOB]), f.jobs.tick([SLACK_THREAD_JOB])];
  await waitFor(() => f.lane.requests.length === 2);
  await f.deliver(f.mention("SMAYA", "stop", { thread_ts: maya.ts }));
  for (const release of f.lane.releases) release();
  await Promise.all(turns);
  await f.settle();
  expect(f.answers()).toEqual([
    { to: "SLEO", text: "<@SLEO> answer to another question @channel" },
  ]);
});

test("Slack Connect, other teams, forged apps, bots, a removed bot and archived or private channels get no answer", async () => {
  const f = await fixture();
  await f.deliver(f.mention("SMAYA", "shared"), { is_ext_shared_channel: true });
  await f.deliver(f.mention("SMAYA", "other team"), { team_id: "T0TWO" });
  await f.deliver(f.mention("SMAYA", "forged"), { api_app_id: "A9" });
  await f.deliver(f.mention("SMAYA", "bot", { bot_id: "B1" }));
  await f.deliver(f.mention("UBOTOTHER", "another app's bot user"));
  await f.deliver(f.mention(BOT, "myself"));
  await f.deliver(f.mention("SMAYA", "other channel", { channel: "C0TWO" }));
  const changes = [
    { is_member: false },
    { is_archived: true },
    { is_private: true },
    { is_shared: true, is_ext_shared: true },
  ];
  for (const flags of changes) {
    f.channels.C0ONE = { is_member: true, ...flags };
    await f.deliver(f.mention("SMAYA", JSON.stringify(flags)));
    await f.settle();
  }
  expect(f.answers()).toEqual([]);
  expect(f.lane.requests.map((request) => request.actor.slackUserId)).not.toContain("UBOTOTHER");
});

test("each sender is limited per window in one bounded row per channel", async () => {
  const f = await fixture();
  for (let index = 0; index < 11; index++) await f.deliver(f.mention("SMAYA", `q${index}`));
  await f.deliver(f.mention("SLEO", "mine"));
  await f.settle();
  const by = (user: string) => f.lane.requests.filter((r) => r.actor.slackUserId === user).length;
  expect([by("SMAYA"), by("SLEO")]).toEqual([10, 1]);
  expect(
    await sqlRows(f.db, "SELECT key FROM setting WHERE key LIKE 'slack.chat-rate:%'"),
  ).toHaveLength(1);
});

test("a removed approval, a reinstall or the switch turning off withholds an answer before it posts", async () => {
  const changes = [
    (g: Fixture) => sqlRun(g.db, "DELETE FROM setting WHERE key = 'slack.channel:W1'"),
    (g: Fixture) => g.reinstall(),
    (g: Fixture) => writeExperimentalSettings(g.home, { slackAgent: false }),
  ];
  for (const change of changes) {
    const g = await fixture();
    await g.deliver(g.mention("SMAYA", "changed before delivery"));
    while (await g.jobs.tick([SLACK_THREAD_JOB])) {}
    await change(g);
    await g.flush();
    expect(g.lane.requests).toHaveLength(1);
    expect(g.answers()).toEqual([]);
  }
});

test("without the switch or a channel chat lane, an unlinked speaker gets the sign-in guide, and unlinked DMs stay gated", async () => {
  for (const setup of [{ slackAgent: false }, { channelChat: false }]) {
    const f = await fixture(setup);
    await f.deliver(f.mention("SMAYA", "hello"));
    await f.settle();
    expect(f.lane.requests).toEqual([]);
    expect(f.posted.map((post) => post.method)).toContain("conversations.open");
  }
  const f = await fixture();
  await f.deliver({
    ...f.mention("SMAYA", "hi"),
    type: "message",
    channel_type: "im",
    channel: "DSMAYA",
  });
  await f.settle();
  expect(f.lane.requests).toEqual([]);
});

test("a linked member's unmentioned reply in a Paws thread that channel chat never accepted keeps its existing path", async () => {
  const f = await fixture();
  const link = {
    teamId: "T0ONE",
    channelId: "C0ONE",
    generation: 1,
    workspaceId: "W1",
    userId: "ua",
    id: "l1",
  };
  await sqlRun(
    f.db,
    "INSERT INTO setting(key, value, updated_at) VALUES ('slack.member:T0ONE:SADMIN', ?, 0)",
    [JSON.stringify(link)],
  );
  await writeExperimentalSettings(f.home, { slackAgent: false });
  const asked = f.mention("SADMIN", "a question before channel chat");
  await f.deliver(asked);
  await f.settle();
  const before = (await f.signInTraces()).runnerWaits;
  expect(before).toBe(1);

  await writeExperimentalSettings(f.home, { slackAgent: true });
  await f.deliver(f.reply("SADMIN", "and a follow-up", asked.ts));
  await f.settle();
  expect(f.lane.requests).toEqual([]);
  expect((await f.signInTraces()).runnerWaits).toBe(before + 1);
});

const audited = (f: Fixture, action: string) =>
  sqlRows<{ user_id: string; subject: string }>(
    f.db,
    "SELECT user_id, subject FROM workspace_access_audit WHERE action = ? ORDER BY id",
    [action],
  );

test("an admin approves a public channel with the bot in Settings, and channel chat answers under policy revision 1", async () => {
  const f = await fixture({ approved: false });
  expect((await f.approval("ua", "GET")).body).toEqual({
    installed: { teamId: "T0ONE" },
    channel: null,
  });
  const approved = await f.approval("ua", "PUT", "C0ONE");
  const channel = { teamId: "T0ONE", channelId: "C0ONE", revision: 1, current: true };
  expect(approved).toEqual({ status: 200, body: { installed: { teamId: "T0ONE" }, channel } });
  expect((await f.approval("ua", "GET")).body.channel).toEqual(channel);
  expect(await audited(f, "slack.channel_admitted")).toEqual([
    { user_id: "ua", subject: "slack:T0ONE:C0ONE" },
  ]);
  await f.deliver(f.mention("SMAYA", "hello"));
  await f.settle();
  expect(f.lane.requests.map((request) => request.actor.policyRevision)).toEqual([1]);
  expect(f.answers()).toEqual([{ to: "SMAYA", text: "<@SMAYA> answer to hello @channel" }]);
  expect((await f.signInTraces()).settings).toBe(0);
});

test("members, signed-out requests, a channel without the bot, a second channel and a reinstall mid-check are refused", async () => {
  const f = await fixture({ approved: false });
  f.channels.C0TWO = { is_member: false };
  f.channels.C0PRIV = { is_member: true, is_private: true };
  f.channels.C0THREE = { is_member: true };
  expect((await f.approval(null, "GET")).status).toBe(401);
  expect((await f.approval("um", "GET")).status).toBe(403);
  expect((await f.approval("um", "PUT", "C0ONE")).status).toBe(403);
  expect((await f.approval("ua", "PUT", "C0TWO")).status).toBe(422);
  expect((await f.approval("ua", "PUT", "C0PRIV")).status).toBe(422);
  f.hooks.info = () => f.reinstall();
  expect((await f.approval("ua", "PUT", "C0ONE")).status).toBe(409);
  expect((await f.approval("ua", "GET")).body.channel).toBeNull();
  delete f.hooks.info;
  expect((await f.approval("ua", "PUT", "C0ONE")).status).toBe(200);
  expect((await f.approval("ua", "PUT", "C0THREE")).status).toBe(409);
  expect((await f.approval("ua", "GET")).body.channel).toMatchObject({ channelId: "C0ONE" });
  expect(await audited(f, "slack.channel_admitted")).toHaveLength(1);
  await writeExperimentalSettings(f.home, { slackAgent: false });
  expect((await f.approval(null, "GET")).status).toBe(401);
  expect((await f.approval("ua", "GET")).status).toBe(404);
  expect((await f.approval("ua", "DELETE")).status).toBe(404);
});

test("revoking the approved channel withholds a pending answer, and a later approval takes a new revision", async () => {
  const f = await fixture({ approved: false });
  expect((await f.approval("ua", "PUT", "C0ONE")).status).toBe(200);
  await f.deliver(f.mention("SMAYA", "answered after revoke?"));
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect(f.lane.requests).toHaveLength(1);
  expect(await f.approval("ua", "DELETE")).toEqual({ status: 200, body: { removed: true } });
  await f.flush();
  expect(f.answers()).toEqual([]);
  expect(await audited(f, "slack.channel_revoked")).toEqual([
    { user_id: "ua", subject: "slack:T0ONE:C0ONE" },
  ]);
  expect((await f.approval("ua", "GET")).body.channel).toBeNull();
  expect((await f.approval("ua", "PUT", "C0ONE")).body.channel).toMatchObject({ revision: 3 });
  await f.flush();
  expect(f.answers()).toEqual([]);
});

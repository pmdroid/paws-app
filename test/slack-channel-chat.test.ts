import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import {
  type Db,
  type SlackMessage,
  consumeWorkspaceBootstrap,
  JobLoop,
  OutboxDispatcher,
  putWorkspaceUser,
  slackNotesSteps,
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
  acceptSlackMessageChange,
  acceptSlackSessionStop,
  createSlackChannelApproval,
  createSlackThreads,
  handleSlackWebhook,
  markSlackInstallationSteps,
  SLACK_THREAD_JOB,
  slackChatLane,
  type SlackChannelChat,
  type SlackChannelChatLane,
} from "../src/slack";
import { slackChatRecords } from "../src/slack/chat";
import {
  fakeChatTransport,
  fakeModelProvider,
  openSlackChat,
  openSlackModelSettings,
  slackChatModelMessages,
  type FakeChatCall,
  type FakeChatReply,
} from "../src/slack-model";
import { replaceScopedCredentialSteps } from "../src/credentials";
import {
  pawsPaths,
  readSlackAgentGate,
  useSettingsStore,
  writeExperimentalSettings,
} from "../src/config";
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
  setup: { slackAgent?: boolean; channelChat?: boolean; approved?: boolean; api?: boolean } = {},
) {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanup.push(() => settings.release());
  if (setup.slackAgent !== false) await writeExperimentalSettings(home, { slackAgent: true });
  let now = Date.now();
  const clock = { now: () => now, mono: () => now };
  const unshared = { is_shared: false, is_ext_shared: false, is_org_shared: false };
  const channels: Record<string, Record<string, unknown>> = { C0ONE: { is_member: true } };
  const posted: { method: string; body: Record<string, unknown> }[] = [];
  let ts = 1_700_000_000;
  const hooks: { info?: () => Promise<unknown> } = {};
  const limited: string[] = [];
  const lost: string[] = [];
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
    const throttled = limited.indexOf(method);
    if (throttled >= 0) {
      limited.splice(throttled, 1);
      return new Response("", { status: 429, headers: { "retry-after": "1" } });
    }
    posted.push({ method, body });
    const dropped = lost.indexOf(method);
    if (dropped >= 0) {
      lost.splice(dropped, 1);
      throw new Error("socket hang up");
    }
    if (method === "conversations.open")
      return Response.json({ ok: true, channel: { id: `D${id}` } });
    return Response.json({ ok: true, ts: `${++ts}.${String(posted.length).padStart(6, "0")}` });
  };
  const lane = {
    requests: [] as LaneRequest[],
    releases: [] as (() => void)[],
    hold: false,
    outcomes: [] as { status: string; text?: string; sources?: string[]; notes?: unknown[] }[],
    publishable: true,
    checked: [] as readonly string[][],
    async current(request: { sources: readonly string[] }) {
      lane.checked = [...lane.checked, [...request.sources]];
      return lane.publishable;
    },
    async reply(request: LaneRequest) {
      lane.requests.push(request);
      if (lane.hold) await new Promise<void>((resolve) => lane.releases.push(resolve));
      const scripted = lane.outcomes.shift();
      if (scripted) return scripted;
      const current = JSON.parse(request.prompt.split("\n").at(-1)!) as { text: string };
      return { status: "answered", text: `answer to ${current.text} <!channel>` };
    },
  };
  let runnerWaits = 0;
  let apiLane: SlackChannelChatLane | null = null;
  const start = () =>
    createSlackThreads({
      store: db,
      home,
      env: {},
      origin: "https://paws.example",
      fetch: slackFetch,
      now: () => now,
      replies: async () => (runnerWaits++, null),
      profile: () => ({ agent: "codex" as const, model: null }),
      channelReplies: () => apiLane ?? lane,
    });
  let threads = start();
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

  const model = setup.api ? await apiModel(db, home) : null;
  if (model) apiLane = slackChatLane({ chat: model.chat, settings: model.settings });
  let events = 0;
  const chat: SlackChannelChat = model
    ? { channelChat: async (id: string) => (await model.settings.route(id)).agent === "api" }
    : { channelChat: setup.channelChat !== false };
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
      (change) => acceptSlackMessageChange(db, home, change, now),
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
  const messages = () =>
    sqlRows<Record<string, string | null>>(
      db,
      "SELECT * FROM slack_message ORDER BY conversation_id, seq",
    );
  // Simulates a chat job queued by a build that recorded no slack_message rows.
  const dropMessages = () => sqlRows(db, "DELETE FROM slack_message");
  const reinstall = () => db.transaction((q) => markSlackInstallationSteps(q, "W1", Date.now()));
  return {
    db,
    home,
    model,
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
    messages,
    dropMessages,
    limited,
    lost,
    chat,
    advance: (ms: number) => (now += ms),
    restart: () => void (threads = start()),
  };
}

function currentText(call: FakeChatCall): string {
  const messages = call.body.messages as { role: string; content: unknown }[];
  const content = messages.filter((message) => message.role === "user").at(-1)!.content;
  const text =
    typeof content === "string"
      ? content
      : (content as { text?: string }[]).map((part) => part.text ?? "").join("\n");
  return (JSON.parse(text.split("\n").at(-1)!) as { text: string }).text;
}

async function apiModel(db: Db, home: string) {
  const secretsDir = pawsPaths(home).secretsDir;
  const settings = openSlackModelSettings({
    db,
    secretsDir,
    enabled: async () => (await readSlackAgentGate(home)).enabled,
    fetch: fakeModelProvider().fetch,
  });
  const draft = { provider: "anthropic" as const, model: "test-model-small" };
  const saved = await settings.save("W1", 0, { ...draft, privacyAcknowledged: true }, null);
  const keyed = await settings.replaceKey("W1", saved.revision, "sk-ant-SENTINEL-chat", null);
  expect((await settings.check("W1", null)).ok).toBe(true);
  await settings.activate("W1", keyed.revision, "api", null);
  const replies: ((call: FakeChatCall) => FakeChatReply | Promise<FakeChatReply>)[] = [];
  const transport = fakeChatTransport(
    (call) => replies.shift()?.(call) ?? { kind: "text", text: `api: ${currentText(call)}` },
  );
  const chat = openSlackChat({ db, secretsDir, settings, fetch: transport.fetch });
  return { settings, chat, transport, replies };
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
    .map((line) => JSON.parse(line) as Record<string, string>);
  expect(records.map((record) => record.at)).toEqual(
    records.map(() => expect.stringMatching(/^2023-11-14T\d\d:\d\d:\d\d\.000Z$/)),
  );
  expect(records.map(({ at: _at, ...record }) => record)).toEqual([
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
    prompt: request.prompt
      .replaceAll(request.actor.slackUserId, "X")
      .replace(/"id":"[^"]+"/, "")
      .replace(/"at":"[^"]+"/, ""),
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
  const states = (await f.messages()).map((row) => [row.slack_user_id, row.kind, row.state]);
  expect(states).toContainEqual(["SMAYA", "question", "unanswered"]);
  expect(states).not.toContainEqual(["SMAYA", "answer", "confirmed"]);
  expect(states).toContainEqual(["SLEO", "answer", "confirmed"]);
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

const records = (request: LaneRequest) =>
  request.prompt
    .split("Thread records:\n")[1]!
    .split("\n")
    .map((line) => {
      const { at: _at, ...record } = JSON.parse(line) as Record<string, string>;
      return record;
    });
// bigint columns read back as numbers on PGlite and as strings on Postgres.
const tombstoned = (row: Record<string, string | number | null>) =>
  row.text === "" && Number(row.deleted_at) > 0;
const requestOf = (f: Fixture, user: string, nth = 0) =>
  f.lane.requests.filter((request) => request.actor.slackUserId === user)[nth]!;

test("a queued answer leaves its question pending with no generated text until Slack confirms it", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "compare checkout timeouts");
  await f.deliver(maya);
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "pending"],
    ["answer", "delivering"],
  ]);
  await f.deliver(f.reply("SLEO", "did latency rise too?", maya.ts));
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect(records(requestOf(f, "SLEO"))).toEqual([
    { kind: "pending", id: maya.ts, speaker: "<@SMAYA>", text: "compare checkout timeouts" },
    expect.objectContaining({ kind: "current", speaker: "<@SLEO>" }),
  ]);
  expect(requestOf(f, "SLEO").prompt).not.toContain("answer to");
  // The provider serializes the lane's typed snapshot as built: Maya's question once, still
  // pending and with its Slack time, in the one user message a merged turn can't blur.
  const { history, question } = requestOf(f, "SLEO").snapshot;
  const messages = slackChatModelMessages(history, question);
  expect(messages.map((message) => message.role)).toEqual(["user"]);
  const lines = (messages[0]!.content as string).split("\n").map((l) => JSON.parse(l) as object);
  const at = expect.stringMatching(/^2023-11-14T/);
  expect(lines).toEqual([
    { kind: "pending", id: maya.ts, at, speaker: "<@SMAYA>", text: "compare checkout timeouts" },
    { kind: "current", id: expect.any(String), at, speaker: "<@SLEO>", text: expect.any(String) },
  ]);

  await f.flush();
  const stored = await f.messages();
  expect(stored.map((row) => [row.kind, row.actor_kind, row.slack_user_id, row.state])).toEqual([
    ["question", "slack_channel", "SMAYA", "answered"],
    ["answer", "paws", "SMAYA", "confirmed"],
    ["question", "slack_channel", "SLEO", "answered"],
    ["answer", "paws", "SLEO", "confirmed"],
  ]);
  expect(stored.every((row) => /^\d+\.\d{6}$/.test(row.ts!))).toBe(true);
});

test("answers sort by Slack post time and keep their question id when the later question finishes first", async () => {
  const f = await fixture();
  f.lane.hold = true;
  const maya = f.mention("SMAYA", "checkout timeouts?");
  const leo = f.mention("SLEO", "latency?", { thread_ts: maya.ts });
  await f.deliver(maya);
  await f.deliver(leo);
  const turns = [f.jobs.tick([SLACK_THREAD_JOB]), f.jobs.tick([SLACK_THREAD_JOB])];
  await waitFor(() => f.lane.requests.length === 2);
  const release = (user: string) => f.lane.releases[f.lane.requests.indexOf(requestOf(f, user))]!();
  release("SLEO");
  const answered = async () => (await f.messages()).filter((row) => row.kind === "answer").length;
  await waitFor(async () => (await answered()) === 1);
  await f.flush();
  release("SMAYA");
  await Promise.all(turns);
  await f.flush();
  f.lane.hold = false;
  await f.deliver(f.reply("SJESS", "compare both results", maya.ts));
  await f.settle();
  expect(records(requestOf(f, "SJESS"))).toEqual([
    { kind: "question", id: maya.ts, speaker: "<@SMAYA>", text: "checkout timeouts?" },
    { kind: "question", id: leo.ts, speaker: "<@SLEO>", text: "latency?" },
    expect.objectContaining({
      kind: "answer",
      replyTo: leo.ts,
      text: expect.stringMatching(/^<@SLEO>/),
    }),
    expect.objectContaining({
      kind: "answer",
      replyTo: maya.ts,
      text: expect.stringMatching(/^<@SMAYA>/),
    }),
    expect.objectContaining({ kind: "current", speaker: "<@SJESS>" }),
  ]);
});

test("a replayed mention, a delayed older event, a 429 across a restart and a stream retry leave one reply per question", async () => {
  const f = await fixture();
  const leo = f.mention("SLEO", "first written, delivered late");
  const maya = f.mention("SMAYA", "second written", { thread_ts: leo.ts });
  await f.deliver(f.mention("SLEO", "open the thread", { ts: leo.ts }));
  await f.deliver(maya);
  await f.deliver(maya);
  await f.deliver({ ...maya, type: "message" });
  await f.deliver(maya, { event_id: "Ev000002" });
  const older = f.reply("SLEO", "an older follow-up that arrives last", leo.ts);
  older.ts = `${Number(maya.ts.split(".")[0]) - 1}.000500`;
  await f.deliver(older);
  f.limited.push("chat.stopStream", "chat.startStream");
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  await f.flush();
  f.restart();
  f.advance(2_000);
  await f.flush();
  f.advance(2_000);
  await f.flush();
  await f.settle();
  expect(f.limited).toEqual([]);
  const stored = await f.messages();
  const questions = stored.filter((row) => row.kind === "question");
  const answers = stored.filter((row) => row.kind === "answer");
  expect(questions).toHaveLength(3);
  expect(questions.every((row) => row.state === "answered")).toBe(true);
  expect(answers.map((row) => row.reply_to).sort()).toEqual(questions.map((row) => row.id).sort());
  expect(answers.every((row) => row.state === "confirmed")).toBe(true);
  const starts = f.posted.filter((post) => post.method === "chat.startStream");
  expect(starts).toHaveLength(3);
  expect(new Set(answers.map((row) => row.ts)).size).toBe(3);
  expect(f.lane.requests).toHaveLength(3);
});

test("editing or deleting a tracked message corrects the thread without a reply, and nothing crosses into another thread, channel or DM", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  const leo = f.mention("SLEO", "an unrelated thread");
  await f.deliver(maya);
  await f.deliver(leo);
  await f.settle();
  const before = await f.messages();
  const asked = f.lane.requests.length;
  const changed = (text: string, user: string, at: number) => ({
    type: "message",
    subtype: "message_changed",
    channel: "C0ONE",
    message: { user, text, ts: maya.ts, edited: { user, ts: `${at}.000000` } },
  });
  const deleted = (ts: string, channel = "C0ONE") => ({
    type: "message",
    subtype: "message_deleted",
    channel,
    deleted_ts: ts,
    previous_message: { ts },
  });
  const later = Number(maya.ts.split(".")[0]);
  await f.deliver(changed(`<@${BOT}> checkout timeouts in the EU?`, "SMAYA", later + 50));
  await f.deliver(changed(`<@${BOT}> an older edit`, "SMAYA", later + 10));
  await f.deliver(changed("a stranger rewriting it", "SLEO", later + 90));
  await f.deliver(deleted(leo.ts, "C0TWO"));
  await f.deliver(deleted(leo.ts, "DSLEO"));
  await f.settle();
  expect(f.lane.requests).toHaveLength(asked);
  const thread = (rows: typeof before, ts: string) =>
    rows.filter(
      (row) => row.conversation_id === rows.find((other) => other.ts === ts)!.conversation_id,
    );
  const after = await f.messages();
  expect(thread(after, maya.ts).map((row) => [row.text, row.invalidated_at !== null])).toEqual([
    ["checkout timeouts in the EU?", false],
    [thread(before, maya.ts)[1]!.text, true],
  ]);
  expect(thread(after, leo.ts)).toEqual(thread(before, leo.ts));

  await f.deliver(deleted(maya.ts));
  await f.deliver(f.reply("SJESS", "what did Maya ask?", maya.ts));
  await f.settle();
  expect(tombstoned(thread(await f.messages(), maya.ts)[0]!)).toBe(true);
  expect(records(requestOf(f, "SJESS"))).toEqual([
    expect.objectContaining({ kind: "current", speaker: "<@SJESS>" }),
  ]);
  expect(f.lane.requests).toHaveLength(asked + 1);

  // A delete seen while the switch is off still tombstones the tracked message: Slack does
  // not redeliver it, and its text must not reach history once the switch is back on.
  await writeExperimentalSettings(f.home, { slackAgent: false });
  await f.deliver(deleted(leo.ts));
  expect(tombstoned(thread(await f.messages(), leo.ts)[0]!)).toBe(true);
  expect(f.lane.requests).toHaveLength(asked + 1);
});

test("an edit while the answer is generated withholds the stale answer and keeps it out of later history", async () => {
  const f = await fixture();
  f.lane.hold = true;
  const maya = f.mention("SMAYA", "what is X?");
  await f.deliver(maya);
  const turn = f.jobs.tick([SLACK_THREAD_JOB]);
  await waitFor(() => f.lane.requests.length === 1);
  const edited = { user: "SMAYA", ts: `${maya.ts.split(".")[0]}.500000` };
  const message = { user: "SMAYA", text: `<@${BOT}> what is Y?`, ts: maya.ts, edited };
  await f.deliver({ type: "message", subtype: "message_changed", channel: "C0ONE", message });
  f.lane.releases[0]!();
  await turn;
  await f.flush();
  const [question, answer] = await f.messages();
  expect([question!.text, question!.state, answer!.state, answer!.invalidated_at !== null]).toEqual(
    ["what is Y?", "unanswered", "withheld", true],
  );
  expect(f.answers()).toEqual([]);
  f.lane.hold = false;
  await f.deliver(f.reply("SLEO", "and?", maya.ts));
  await f.settle();
  expect(records(requestOf(f, "SLEO")).map((record) => record.kind)).toEqual([
    "question",
    "current",
  ]);
});

test("a timed-out answer keeps its question pending for the retry, and a refusal closes it", async () => {
  const f = await fixture();
  f.lane.outcomes.push({ status: "timed_out" });
  const maya = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(maya);
  await f.settle();
  expect(f.lane.requests).toHaveLength(1);
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "pending"],
  ]);
  f.advance(60_000);
  await f.settle();
  expect(f.lane.requests).toHaveLength(2);
  expect(f.answers()).toEqual([
    { to: "SMAYA", text: "<@SMAYA> answer to checkout timeouts? @channel" },
  ]);
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "answered"],
    ["answer", "confirmed"],
  ]);

  f.lane.outcomes.push({ status: "refused" });
  await f.deliver(f.reply("SLEO", "and latency?", maya.ts));
  await f.settle();
  f.advance(60_000);
  await f.settle();
  expect(f.lane.requests).toHaveLength(3);
  expect((await f.messages()).at(-1)).toMatchObject({ kind: "question", state: "unanswered" });
});

test("a question deleted after its answer is queued never gets the reply", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(maya);
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect((await f.messages()).map((row) => row.state)).toEqual(["pending", "delivering"]);
  await f.deliver({
    type: "message",
    subtype: "message_deleted",
    channel: "C0ONE",
    deleted_ts: maya.ts,
    previous_message: { ts: maya.ts },
  });
  await f.settle();
  expect(f.answers()).toEqual([]);
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "pending"],
    ["answer", "withheld"],
  ]);
});

test("deleting Paws's answer leaves its question unanswered in later history", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(maya);
  await f.settle();
  const [, answer] = await f.messages();
  expect(answer).toMatchObject({ kind: "answer", state: "confirmed" });
  await f.deliver({
    type: "message",
    subtype: "message_deleted",
    channel: "C0ONE",
    deleted_ts: answer!.ts,
    previous_message: { ts: answer!.ts, thread_ts: maya.ts },
  });
  await f.deliver(f.reply("SLEO", "what did Paws say?", maya.ts));
  await f.settle();
  const [question] = await f.messages();
  expect(question).toMatchObject({ state: "unanswered" });
  expect(records(requestOf(f, "SLEO")).map((record) => record.kind)).toEqual([
    "question",
    "current",
  ]);
  expect(requestOf(f, "SLEO").prompt).not.toContain("answer to");
});

test("an edit after the answer is queued withholds it instead of posting it under the new question", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "what is X?");
  await f.deliver(maya);
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect((await f.messages()).map((row) => row.state)).toEqual(["pending", "delivering"]);
  const edited = { user: "SMAYA", ts: `${Number(maya.ts.split(".")[0]) + 5}.000000` };
  const message = { user: "SMAYA", text: `<@${BOT}> what is Y?`, ts: maya.ts, edited };
  await f.deliver({ type: "message", subtype: "message_changed", channel: "C0ONE", message });
  await f.settle();
  expect(f.answers()).toEqual([]);
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "unanswered"],
    ["answer", "withheld"],
  ]);
});

test("a chat job queued before question records existed still answers and records its question", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(maya);
  await f.dropMessages();
  expect(await f.messages()).toEqual([]);
  await f.settle();
  expect(f.answers()).toEqual([
    { to: "SMAYA", text: "<@SMAYA> answer to checkout timeouts? @channel" },
  ]);
  expect((await f.messages()).map((row) => [row.kind, row.state, row.text])).toEqual([
    ["question", "answered", "checkout timeouts?"],
    ["answer", "confirmed", expect.any(String)],
  ]);
});

test("each turn reads the thread as it stood at its own message: B sees A pending once, A never sees B", async () => {
  const f = await fixture();
  const a = f.mention("SALEX", "first question");
  const b = f.mention("SALEX2", "second question", { thread_ts: a.ts });
  f.lane.hold = true;
  await f.deliver(a);
  await f.deliver(b);
  const turns = [f.jobs.tick([SLACK_THREAD_JOB]), f.jobs.tick([SLACK_THREAD_JOB])];
  await waitFor(() => f.lane.requests.length === 2);
  f.lane.hold = false;
  for (const release of f.lane.releases) release();
  await Promise.all(turns);
  await f.settle();
  expect(
    f
      .answers()
      .map((answer) => answer.to)
      .toSorted(),
  ).toEqual(["SALEX", "SALEX2"]);
  expect(records(requestOf(f, "SALEX2"))).toEqual([
    { kind: "pending", id: a.ts, speaker: "<@SALEX>", text: "first question" },
    { kind: "current", id: b.ts, speaker: "<@SALEX2>", text: "second question" },
  ]);
  expect(requestOf(f, "SALEX").prompt).not.toContain("second question");

  // An earlier message whose event arrives late still sees nothing posted after it.
  const c = f.mention("SALEX", "third, delivered late", { thread_ts: a.ts });
  const d = f.mention("SALEX2", "fourth, delivered first", { thread_ts: a.ts });
  await f.deliver(d);
  await f.settle();
  await f.deliver(c);
  await f.settle();
  const late = f.lane.requests.at(-1)!;
  expect(late.actor.slackUserId).toBe("SALEX");
  expect(late.prompt).not.toContain("fourth, delivered first");
  expect(records(late).at(-1)).toMatchObject({ kind: "current", text: "third, delivered late" });
});

test("a delayed message reads an earlier question by its own state, without the answer posted after it", async () => {
  const f = await fixture();
  const a = f.mention("SALEX", "first question");
  const b = f.mention("SALEX2", "second, webhook delayed", { thread_ts: a.ts });
  await f.deliver(a);
  await f.settle();
  expect(f.answers().map((answer) => answer.to)).toEqual(["SALEX"]);
  f.advance(1_000);
  await f.deliver(b);
  await f.settle();
  expect(records(requestOf(f, "SALEX2"))).toEqual([
    { kind: "question", id: a.ts, speaker: "<@SALEX>", text: "first question" },
    { kind: "current", id: b.ts, speaker: "<@SALEX2>", text: "second, webhook delayed" },
  ]);
});

test("an answer with source dependencies is never reused, while its question and other answers are", async () => {
  const f = await fixture();
  const a = f.mention("SALEX", "what changed in checkout?");
  f.lane.outcomes.push({ status: "answered", text: "from the repo", sources: ["acme/app@abc"] });
  await f.deliver(a);
  await f.settle();
  const b = f.mention("SALEX2", "and in billing?", { thread_ts: a.ts });
  await f.deliver(b);
  await f.settle();
  await f.deliver(f.mention("SJESS", "compare both", { thread_ts: a.ts }));
  await f.settle();
  expect(f.answers().map((answer) => answer.to)).toEqual(["SALEX", "SALEX2", "SJESS"]);
  const thread = records(requestOf(f, "SJESS"));
  expect(thread.map((record) => record.kind)).toEqual([
    "question",
    "question",
    "answer",
    "current",
  ]);
  expect(JSON.stringify(thread)).not.toContain("from the repo");
  expect(thread[2]).toMatchObject({
    replyTo: b.ts,
    text: "<@SALEX2> answer to and in billing? @channel",
  });
});

test("a long Slack message reaches channel chat whole", async () => {
  const f = await fixture();
  const long = `${"ünïcödé 字 ".repeat(1_500)}END`;
  const a = f.mention("SALEX", long);
  await f.deliver(a);
  await f.settle();
  expect(records(requestOf(f, "SALEX")).at(-1)).toMatchObject({ kind: "current", text: long });
});

test("a long multilingual thread drops whole older exchanges and keeps the current request whole", () => {
  let seq = 0;
  const row = (kind: string, over: Partial<SlackMessage>): SlackMessage =>
    ({
      ...{ id: `M${++seq}`, seq, kind, actorKind: kind === "question" ? "slack_channel" : "paws" },
      ...{ state: "confirmed", invalidatedAt: null, editedTs: null, createdAt: 0, updatedAt: 0 },
      sources: [],
      ...over,
    }) as SlackMessage;
  const rows: SlackMessage[] = [];
  for (let i = 0; i < 6; i++) {
    const text = `${i} ${"日本語 🚀 ".repeat(300)}#${i}`;
    const asked = row("question", { ts: `170000000${i}.000100`, slackUserId: `U${i}`, text });
    const answer = { ts: `170000000${i}.000200`, replyTo: asked.id, text: `Ответ ${i}` };
    rows.push(asked, row("answer", answer));
  }
  const text = `${"中文 ".repeat(3_000)}end`;
  const current = row("question", { ts: "1700000009.000100", text, createdAt: 1 });
  const thread = slackChatRecords(rows, current, "UZ", [], 20_000);
  expect(thread.question).toMatchObject({ speaker: { slackUserId: "UZ" }, text });
  const kept = thread.history;
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(12);
  expect(kept[0]!.kind).toBe("question");
  for (const record of kept) expect(record.text).toMatch(/(#\d|Ответ \d)$/);
  for (const record of kept)
    if (record.kind === "answer")
      expect(kept.some((r) => "id" in r && r.id === record.replyTo)).toBe(true);
});

test("with the API agent active and runners never ready, two unlinked speakers each get one named answer from the provider", async () => {
  const f = await fixture({ api: true });
  const asked = f.mention("SMAYA", "compare checkout timeouts");
  await f.deliver(asked);
  await f.deliver(f.mention("SLEO", "did latency rise too?", { thread_ts: asked.ts }));
  await f.settle();
  expect(f.answers()).toEqual([
    { to: "SMAYA", text: "<@SMAYA> api: compare checkout timeouts" },
    { to: "SLEO", text: "<@SLEO> api: did latency rise too?" },
  ]);
  expect(f.model!.transport.calls).toHaveLength(2);
  expect(f.lane.requests).toEqual([]);
  expect(await f.signInTraces()).toEqual({ notices: 0, settings: 0, members: 0, runnerWaits: 0 });
  const usage = await sqlRows<{ slack_user_id: string; attempt: number; status: string }>(
    f.db,
    "SELECT slack_user_id, attempt, status FROM slack_model_usage ORDER BY slack_user_id",
  );
  expect(usage).toEqual([
    { slack_user_id: "SLEO", attempt: 1, status: "answered" },
    { slack_user_id: "SMAYA", attempt: 1, status: "answered" },
  ]);
});

test("a workspace whose Slack agent stays on the runner keeps the existing lane for channel messages", async () => {
  const f = await fixture({ api: true });
  const view = await f.model!.settings.read("W1");
  await f.model!.settings.activate("W1", view.revision, "runner", null);
  await f.deliver(f.mention("SMAYA", "hello"));
  await f.settle();
  expect(f.model!.transport.calls).toEqual([]);
  expect(f.posted.map((post) => post.method)).toContain("conversations.open");
});

test("a provider error closes the question without replaying it on a runner, and a transient one retries the same request", async () => {
  const f = await fixture({ api: true });
  f.model!.replies.push(() => ({ kind: "error", status: 400 }));
  const maya = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(maya);
  await f.settle();
  expect(f.answers()).toEqual([]);
  expect((await f.messages()).map((row) => [row.kind, row.state])).toEqual([
    ["question", "unanswered"],
  ]);

  f.model!.replies.push(() => ({ kind: "error", status: 503 }));
  await f.deliver(f.reply("SLEO", "and latency?", maya.ts));
  await f.settle();
  f.advance(60_000);
  await f.settle();
  expect(f.answers()).toEqual([{ to: "SLEO", text: "<@SLEO> api: and latency?" }]);
  const attempts = await sqlRows<{ attempt: number; status: string }>(
    f.db,
    "SELECT attempt, status FROM slack_model_usage WHERE slack_user_id = 'SLEO' ORDER BY attempt",
  );
  expect(attempts.map((row) => row.status)).toEqual(["failed", "answered"]);
  expect(new Set(attempts.map((row) => row.attempt)).size).toBe(2);
  expect((await f.signInTraces()).runnerWaits).toBe(0);
  expect(f.lane.requests).toEqual([]);
});

test("turning the switch off while the provider answers publishes nothing, and the next message takes the existing lane", async () => {
  const f = await fixture({ api: true });
  f.model!.replies.push(async () => {
    await writeExperimentalSettings(f.home, { slackAgent: false });
    return { kind: "text", text: "too late" };
  });
  await f.deliver(f.mention("SMAYA", "checkout timeouts?"));
  await f.settle();
  expect(f.answers()).toEqual([]);

  await f.deliver(f.mention("SLEO", "hello"));
  await f.settle();
  expect(f.model!.transport.calls).toHaveLength(1);
  expect(f.lane.requests).toEqual([]);
  expect(f.posted.map((post) => post.method)).toContain("conversations.open");
});

test("an answer's tool sources are rechecked on every delivery attempt, so a grant revoked before a retry withholds it", async () => {
  const f = await fixture();
  const source = "tool:G1:K1:sentry.issues:proj:1";
  f.lane.outcomes.push({ status: "answered", text: "3 timeouts", sources: [source] });
  f.limited.push("chat.startStream");
  await f.deliver(f.mention("SMAYA", "checkout timeouts?"));
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  await f.flush();
  expect(f.answers()).toEqual([]);
  expect(f.lane.checked.length).toBeGreaterThan(0);
  f.lane.publishable = false;
  f.advance(2_000);
  await f.settle();
  expect(f.limited).toEqual([]);
  expect(f.answers()).toEqual([]);
  expect(
    (await f.messages()).filter((row) => row.kind === "answer").map((row) => row.state),
  ).toEqual(["withheld"]);

  f.lane.publishable = true;
  f.lane.outcomes.push({ status: "answered", text: "latency is flat", sources: [source] });
  await f.deliver(f.mention("SLEO", "and latency?"));
  await f.settle();
  expect(f.answers()).toEqual([{ to: "SLEO", text: "<@SLEO> latency is flat" }]);
  expect(f.lane.checked.every((sources) => sources.join() === source)).toBe(true);
});

test("a message API chat admitted is a duplicate for the existing lane after a switch back, with or without the Slack agent", async () => {
  const f = await fixture();
  const asked = f.mention("SMAYA", "checkout timeouts?");
  await f.deliver(asked, { event_id: "EvSWITCH" });
  await f.settle();
  expect(f.answers()).toHaveLength(1);
  f.chat.channelChat = false;
  await f.deliver(asked, { event_id: "EvSWITCH" });
  await f.settle();
  await writeExperimentalSettings(f.home, { slackAgent: false });
  await f.deliver(asked, { event_id: "EvSWITCH" });
  await f.settle();
  expect(f.answers()).toHaveLength(1);
  expect(await f.signInTraces()).toEqual({ notices: 0, settings: 0, members: 0, runnerWaits: 0 });
});

test("a chat answer's Stop button names its question even when Slack's chat.stopStream response is lost", async () => {
  const f = await fixture();
  f.lost.push("chat.stopStream");
  await f.deliver(f.mention("SMAYA", "checkout timeouts?"));
  await f.settle();
  const closed = f.posted.filter((post) => post.method === "chat.stopStream");
  expect(closed).toHaveLength(1);
  const [answer] = (await f.messages()).filter((row) => row.kind === "answer");
  expect(answer!.ts).toBeNull();
  const question = (await f.messages()).find((row) => row.id === answer!.reply_to)!;
  expect(JSON.parse(String(closed[0]!.body.blocks))[0].elements[0].value).toBe(
    `chat:${question.request_id}`,
  );
});

test("a channel that turns Slack Connect mid-stream gets no more answer text, and the stream closes empty", async () => {
  const f = await fixture();
  f.lane.outcomes.push({ status: "answered", text: "x".repeat(3_500) });
  f.hooks.info = async () => {
    if (f.posted.some((post) => post.method === "chat.startStream"))
      f.channels.C0ONE = { is_member: true, is_ext_shared: true };
  };
  await f.deliver(f.mention("SMAYA", "checkout timeouts?"));
  await f.settle();
  const writes = f.posted.filter((post) => /^chat\.\w+Stream$/.test(post.method));
  expect(writes.map((post) => post.method)).toEqual(["chat.startStream", "chat.stopStream"]);
  expect(writes[1]!.body.markdown_text).toBeUndefined();
  expect(
    (await f.messages()).filter((row) => row.kind === "answer").map((row) => row.state),
  ).toEqual(["withheld"]);
});

const noted = (text: string, kind = "decision") => ({ kind, text });
const notesOf = (request: LaneRequest) => request.snapshot.notes.map((note) => note.text);

test("a chat answer's notes reach later turns only after Slack confirms it; stopped, failed and uncertain sends leave none", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  f.lane.outcomes.push({ status: "answered", text: "3", notes: [noted("retry budget is 3")] });
  await f.deliver(maya);
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  // Queued but not yet confirmed: the note stays hidden.
  await f.deliver(f.reply("SLEO", "while it posts?", maya.ts));
  while (await f.jobs.tick([SLACK_THREAD_JOB])) {}
  expect(notesOf(requestOf(f, "SLEO"))).toEqual([]);
  await f.settle();

  f.lane.outcomes.push({ status: "stopped", notes: [noted("stopped note")] });
  await f.deliver(f.reply("SKAI", "stop me", maya.ts));
  await f.settle();
  f.lane.outcomes.push({ status: "refused", notes: [noted("failed note")] });
  await f.deliver(f.reply("SKAI", "fail me", maya.ts));
  await f.settle();
  f.lane.outcomes.push({ status: "answered", text: "lost", notes: [noted("uncertain note")] });
  f.lost.push("chat.startStream");
  await f.deliver(f.reply("SKAI", "lose me", maya.ts));
  await f.settle();
  expect((await f.messages()).filter((row) => row.kind === "answer").at(-1)?.state).not.toBe(
    "confirmed",
  );

  await f.deliver(f.reply("SJESS", "what did we decide?", maya.ts));
  await f.settle();
  expect(notesOf(requestOf(f, "SJESS"))).toEqual(["retry budget is 3"]);
  expect(records(requestOf(f, "SJESS"))[0]).toEqual({
    kind: "note",
    note: "decision",
    text: "retry budget is 3",
  });
  const { history, question, notes } = requestOf(f, "SJESS").snapshot;
  const [message] = slackChatModelMessages(history, question, notes);
  expect(JSON.parse((message!.content as string).split("\n")[0]!)).toEqual({
    kind: "note",
    note: "decision",
    text: "retry budget is 3",
  });
  // Channel notes keep their Slack author, never a member, and stay out of the member and
  // runner lanes' notes, which read only member-authored rows.
  const rows = await sqlRows<Record<string, string | null>>(
    f.db,
    "SELECT * FROM slack_thread_note",
  );
  expect(rows.map((row) => [row.text, row.author_user_id, row.author_slack_user_id])).toEqual([
    ["retry budget is 3", null, "SMAYA"],
    ["uncertain note", null, "SKAI"],
  ]);
  const conversation = rows[0]!.conversation_id!;
  expect(await f.db.run((q) => slackNotesSteps(q, conversation))).toEqual([]);
});

test("a sourced note leaves later turns when its grant is revoked, and an edit drops only that exchange's notes", async () => {
  const f = await fixture();
  const source = "tool:G1:K1:sentry.issues:proj:1";
  const maya = f.mention("SMAYA", "checkout timeouts?");
  f.lane.outcomes.push({ status: "answered", text: "3", sources: [source], notes: [noted("A")] });
  await f.deliver(maya);
  await f.settle();
  const leo = f.reply("SLEO", "latency?", maya.ts);
  f.lane.outcomes.push({ status: "answered", text: "flat", notes: [noted("B", "observation")] });
  await f.deliver(leo);
  await f.settle();
  f.lane.outcomes.push({ status: "answered", text: "x", notes: [noted("C", "guess")] });
  await f.deliver(f.reply("SKAI", "errors?", maya.ts));
  await f.settle();
  expect(f.answers()).toHaveLength(3);

  f.lane.publishable = false;
  f.lane.checked = [];
  await f.deliver(f.reply("SJESS", "summary?", maya.ts));
  await f.settle();
  expect(notesOf(requestOf(f, "SJESS"))).toEqual(["B", "C"]);
  expect(f.lane.checked).toEqual([[source]]);

  f.lane.publishable = true;
  const edited = { user: "SLEO", ts: `${leo.ts.split(".")[0]}.500000` };
  const message = { ...leo, text: "latency today?", edited };
  await f.deliver({ type: "message", subtype: "message_changed", channel: "C0ONE", message });
  await f.deliver(f.reply("SJESS", "summary again?", maya.ts));
  await f.settle();
  expect(notesOf(requestOf(f, "SJESS", 1))).toEqual(["A", "C"]);
});

test("with the Slack agent off, channel notes reach no prompt", async () => {
  const f = await fixture();
  const maya = f.mention("SMAYA", "checkout timeouts?");
  f.lane.outcomes.push({ status: "answered", text: "3", notes: [noted("kept private")] });
  await f.deliver(maya);
  await f.settle();
  await writeExperimentalSettings(f.home, { slackAgent: false });
  await f.deliver(f.reply("SLEO", "and now?", maya.ts));
  await f.settle();
  expect(f.lane.requests).toHaveLength(1);
  expect(JSON.stringify(f.posted)).not.toContain("kept private");
});

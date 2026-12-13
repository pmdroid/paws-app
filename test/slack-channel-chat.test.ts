import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { consumeWorkspaceBootstrap, JobLoop, OutboxDispatcher, putWorkspaceUser } from "../src/db";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import {
  acceptSlackInteraction,
  acceptSlackMention,
  acceptSlackSessionStop,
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

async function fixture(setup: { slackAgent?: boolean; channelChat?: boolean } = {}) {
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
  const approval = JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1 });
  await sqlRun(db, "INSERT INTO setting VALUES ('slack.channel:W1', ?, 0)", [approval]);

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
    members: (await sqlRows(db, "SELECT user_id FROM workspace_member")).length,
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
  expect(await f.signInTraces()).toEqual({ notices: 0, settings: 0, members: 1, runnerWaits: 0 });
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

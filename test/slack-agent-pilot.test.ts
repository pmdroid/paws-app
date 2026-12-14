import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { consumeWorkspaceBootstrap, JobLoop, OutboxDispatcher, putWorkspaceUser } from "../src/db";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import {
  acceptSlackInteraction,
  acceptSlackMention,
  acceptSlackMessageChange,
  acceptSlackSessionStop,
  createSlackThreads,
  handleSlackWebhook,
  markSlackInstallationSteps,
  SLACK_THREAD_JOB,
  slackChatLane,
} from "../src/slack";
import {
  fakeChatTransport,
  fakeModelProvider,
  openSlackChat,
  openSlackModelSettings,
  type FakeChatCall,
  type FakeChatReply,
} from "../src/slack-model";
import { openConnections } from "../src/connections";
import { openToolGrants } from "../src/tool-grants";
import { openToolRegistry, type RegistryTool } from "../src/tool-registry";
import { replaceScopedCredentialSteps } from "../src/credentials";
import { pawsPaths, readSlackAgentGate, writeExperimentalSettings } from "../src/config";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const BOT = "UPAWS";
const LINKS = "SELECT key FROM setting WHERE key ~ '^slack\\.(member|held|link):'";
const SHARED_KEY = "sk-SENTINEL-shared-sentry";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type Reply = (call: FakeChatCall) => FakeChatReply | Promise<FakeChatReply>;

function recordsOf(call: FakeChatCall): Record<string, string>[] {
  const messages = call.body.messages as { role: string; content: unknown }[];
  const content = messages.find((message) => message.role === "user")!.content;
  const text =
    typeof content === "string"
      ? content
      : (content as { text?: string }[]).map((part) => part.text ?? "").join("\n");
  return text.split("\n").map((line) => JSON.parse(line) as Record<string, string>);
}
const currentText = (call: FakeChatCall) => recordsOf(call).at(-1)!.text!;
const prompt = (call: FakeChatCall) => JSON.stringify(call.body.messages);
const toolNames = (call: FakeChatCall) =>
  ((call.body.tools ?? []) as { name: string }[]).map((tool) => tool.name).toSorted();

async function pilot(setup: { slackAgent?: boolean } = {}) {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  if (setup.slackAgent !== false) await writeExperimentalSettings(home, { slackAgent: true });
  let now = Date.now();
  const clock = { now: () => now, mono: () => now };
  const unshared = { is_shared: false, is_ext_shared: false, is_org_shared: false };
  const channels: Record<string, Record<string, unknown>> = { C0ONE: { is_member: true } };
  const posted: { method: string; body: Record<string, unknown> }[] = [];
  let ts = 1_700_000_000;
  const slackFetch = async (url: string, init?: RequestInit) => {
    const method = url.replace("https://slack.com/api/", "");
    const body = Object.fromEntries(new URLSearchParams(String(init?.body)).entries());
    const id = body.user ?? body.channel!;
    if (method === "users.info")
      return Response.json({ ok: true, user: { id, team_id: "T0ONE", is_bot: false } });
    if (method === "conversations.info") {
      const extra = channels[id];
      const info = { id, is_channel: true, is_private: false, is_pending_ext_shared: false };
      if (extra) return Response.json({ ok: true, channel: { ...info, ...unshared, ...extra } });
      return Response.json({ ok: false, error: "channel_not_found" });
    }
    posted.push({ method, body });
    if (method === "conversations.open")
      return Response.json({ ok: true, channel: { id: `D${id}` } });
    return Response.json({ ok: true, ts: `${++ts}.${String(posted.length).padStart(6, "0")}` });
  };

  await putWorkspaceUser(db, { id: "ua", linearUserId: "ua", name: "ua", email: "u@x.invalid" });
  const tokenHash = workspaceTokenHash(await issueWorkspaceBootstrap(db, "ORG1", now));
  await consumeWorkspaceBootstrap(db, {
    ...{ id: "W1", organizationId: "ORG1", name: "W1", userId: "ua", tokenHash, now },
  });
  const token = { accessToken: "x", refreshToken: null, expiresAtMs: null, scope: "chat:write" };
  const installed = JSON.stringify({ ...token, teamId: "T0ONE", botUserId: BOT, appId: "A1" });
  const slack = (workspace: string) => ({ kind: "slack" as const, workspace });
  const secretsDir = pawsPaths(home).secretsDir;
  await db.transaction(function* (q) {
    yield* replaceScopedCredentialSteps(q, secretsDir, slack("team:T0ONE"), "W1", 0);
    yield* replaceScopedCredentialSteps(q, secretsDir, slack("W1"), installed, 0);
    yield* markSlackInstallationSteps(q, "W1", 1);
  });
  const binding = JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1 });
  await sqlRun(db, "INSERT INTO setting VALUES ('slack.channel:W1', ?, 0)", [binding]);
  const memberRows = async () => (await sqlRows(db, "SELECT user_id FROM workspace_member")).length;
  const membersBefore = await memberRows();

  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const { fetch } = fakeModelProvider();
  const settings = openSlackModelSettings({ db, secretsDir, enabled, fetch });
  const replies: Reply[] = [];
  const transport = fakeChatTransport(
    (call) => replies.shift()?.(call) ?? { kind: "text", text: `api: ${currentText(call)}` },
  );
  const chat = openSlackChat({ db, secretsDir, settings, fetch: transport.fetch });

  const connections = openConnections({ db, secretsDir, enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const reads: string[] = [];
  const sentry: RegistryTool = {
    operation: "sentry.get_issue",
    description: "Reads one Sentry issue.",
    inputSchema: { type: "object", properties: { issue: { type: "string" } }, required: ["issue"] },
    resource: (args) => (typeof args.issue === "string" ? args.issue : null),
    origin: "https://sentry.example",
    fields: ["id", "title"],
    async invoke({ args, credential }) {
      reads.push(credential.kind === "secret" ? credential.accessToken : credential.kind);
      return { id: args.issue, title: `3 checkout timeouts in ${String(args.issue)}` };
    },
  };
  const registry = openToolRegistry({
    grants,
    connections,
    enabled,
    sources: [{ id: "sentry-native", tools: () => [sentry] }],
  });
  const sentryConnection = (memberId: string | null, accessToken: string) =>
    connections.connect(
      { workspaceId: "W1", memberId },
      {
        ...{ provider: "sentry", endpoint: "https://sentry.example/api", actorId: null },
        identityKind: memberId === null ? "provider_key" : "personal_grant",
        secret: { accessToken, refreshToken: null, expiresAt: null },
      },
    );
  const lane = slackChatLane({ chat, settings, tools: { grants, registry } });

  const runner: string[] = [];
  const start = () =>
    createSlackThreads({
      store: db,
      home,
      env: {},
      origin: "https://paws.example",
      fetch: slackFetch,
      now: () => now,
      replies: () => (runner.push("lane"), new Promise<never>(() => {})),
      profile: () => ({ agent: "codex" as const, model: null }),
      channelReplies: () => lane,
    });
  let threads = start();
  const jobs = new JobLoop(db, clock, { backoffBaseMs: 10 });
  jobs.register(SLACK_THREAD_JOB, (job, context) => threads.handle(job, context));
  const outbox = new OutboxDispatcher(db, clock, { backoffBaseMs: 10 });
  outbox.setTargetHandler("slack", (row, context) => threads.deliver(row, context));

  const routed = { channelChat: async (id: string) => (await settings.route(id)).agent === "api" };
  let events = 0;
  async function deliver(event: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const raw = JSON.stringify({
      ...{ type: "event_callback", team_id: "T0ONE", api_app_id: "A1" },
      ...{ event_id: `Ev${String(++events).padStart(6, "0")}`, is_ext_shared_channel: false },
      ...options,
      event,
    });
    const time = String(Math.floor(now / 1000));
    const signature = `v0=${createHmac("sha256", "secret").update(`v0:${time}:${raw}`).digest("hex")}`;
    const headers = { "x-slack-signature": signature, "x-slack-request-timestamp": time };
    const url = "https://paws.example/webhooks/slack";
    return handleSlackWebhook(
      new Request(url, { method: "POST", headers, body: raw }),
      "secret",
      now,
      undefined,
      (mention) => acceptSlackMention(db, home, mention, now, routed),
      (interaction) => acceptSlackInteraction(db, home, interaction, now, routed),
      (stop) => acceptSlackSessionStop(db, home, stop, now, routed),
      (change) => acceptSlackMessageChange(db, home, change, now),
    );
  }
  const mention = (user: string, text: string, extra: Record<string, unknown> = {}) => ({
    ...{ type: "app_mention", channel: "C0ONE", user, text: `<@${BOT}> ${text}` },
    ts: `${++ts}.000100`,
    ...extra,
  });
  const reply = (user: string, text: string, thread_ts: string) =>
    mention(user, "", { type: "message", text, thread_ts });
  const flush = () => outbox.tick().then(() => outbox.idle());
  const turns = async () => {
    while (await jobs.tick([SLACK_THREAD_JOB])) {}
  };
  async function settle() {
    for (let round = 0; round < 4; round++) await turns().then(flush);
  }
  const answers = () =>
    posted
      .filter((post) => post.method === "chat.startStream")
      .map((post) => ({
        to: post.body.recipient_user_id,
        root: post.body.thread_ts,
        text: post.body.markdown_text,
      }));
  const ordered = "SELECT * FROM slack_message ORDER BY conversation_id, seq";
  const messages = () => sqlRows<Record<string, string | null>>(db, ordered);

  async function wrongActors() {
    const mismatched = await sqlRows(
      db,
      `SELECT u.request_id FROM slack_model_usage u LEFT JOIN slack_message m
         ON m.request_id = u.request_id AND m.kind = 'question'
       WHERE m.slack_user_id IS DISTINCT FROM u.slack_user_id
       UNION ALL SELECT a.request_id FROM tool_grant_audit a LEFT JOIN slack_message m
         ON m.request_id = a.request_id AND m.kind = 'question'
       WHERE 'slack:T0ONE:' || m.slack_user_id IS DISTINCT FROM a.actor
       UNION ALL SELECT a.id FROM slack_message a JOIN slack_message q ON q.id = a.reply_to
       WHERE a.kind = 'answer' AND a.slack_user_id IS DISTINCT FROM q.slack_user_id`,
    );
    const posts = answers().filter(({ to, text }) => !String(text).startsWith(`<@${String(to)}>`));
    return [...mismatched, ...posts];
  }
  const signInTraces = async () => ({
    notices: posted.filter((post) => !/^chat\.\w+Stream$/.test(post.method)).length,
    links: (await sqlRows(db, LINKS)).length,
    members: (await memberRows()) - membersBefore,
    runner: runner.length,
  });

  async function activate() {
    const draft = { provider: "anthropic" as const, model: "test-model-small" };
    const saved = await settings.save("W1", 0, { ...draft, privacyAcknowledged: true }, null);
    const keyed = await settings.replaceKey("W1", saved.revision, "sk-ant-SENTINEL-chat", null);
    expect((await settings.check("W1", null)).ok).toBe(true);
    await settings.activate("W1", keyed.revision, "api", null);
  }
  async function grantSentry(resource = "PAWS-1") {
    const connection = await sentryConnection(null, SHARED_KEY);
    const grant = await grants.grant("W1", {
      ...{ connectionId: connection.id, destination: "slack_channel" as const },
      ...{ teamId: "T0ONE", channelId: "C0ONE", operation: "sentry.get_issue", resource },
      modelProvider: "anthropic",
    });
    return { connection, grant };
  }
  const readsIssue =
    (issue: string, text: string): Reply =>
    (call) => {
      replies.unshift(() => ({ kind: "text", text }));
      return {
        kind: "tools",
        calls: [{ id: `call-${issue}`, name: toolNames(call)[0]!, args: { issue } }],
      };
    };
  const held = new Map<string, () => void>();
  const hold: Reply = async (call) => {
    await new Promise<void>((resolve) => held.set(currentText(call), resolve));
    return { kind: "text", text: `api: ${currentText(call)}` };
  };

  return {
    ...{ db, home, channels, posted, transport, replies, settings, grants, reads, runner, held },
    ...{ deliver, mention, reply, flush, turns, settle, answers, messages, wrongActors },
    ...{ signInTraces, activate, grantSentry, sentryConnection, readsIssue, hold },
    advance: (ms: number) => (now += ms),
    restart: () => void (threads = start()),
  };
}
type Pilot = Awaited<ReturnType<typeof pilot>>;
const callFor = (p: Pilot, text: string) => p.transport.calls.find((c) => currentText(c) === text)!;

for (const order of [
  ["SLEO", "SMAYA"],
  ["SMAYA", "SLEO"],
] as const)
  test(`two Slack users with no Paws account chat at once with no runner, ${order[0]} finishing first, then a third compares`, async () => {
    const p = await pilot();
    await p.activate();
    const asked = { SMAYA: "checkout timeouts?", SLEO: "did latency rise too?" };
    p.replies.push(p.hold, p.hold);
    const maya = p.mention("SMAYA", asked.SMAYA);
    await p.deliver(maya);
    const leo = p.mention("SLEO", asked.SLEO, { thread_ts: maya.ts });
    await p.deliver(leo);
    const running = [p.turns(), p.turns()];
    await waitFor(() => p.held.size === 2);
    for (const user of order) {
      p.held.get(asked[user])!();
      await waitFor(async () =>
        (await p.messages()).some((row) => row.kind === "answer" && row.slack_user_id === user),
      );
      await p.flush();
    }
    await Promise.all(running);
    await p.settle();
    await p.deliver(p.reply("SJESS", "compare both", maya.ts));
    await p.settle();
    await p.deliver(p.reply("SJESS", "and per region?", maya.ts));
    await p.settle();

    expect(p.answers().map(({ to, root }) => [to, root])).toEqual([
      ...order.map((user) => [user, maya.ts]),
      ["SJESS", maya.ts],
      ["SJESS", maya.ts],
    ]);
    expect(p.answers().map((a) => a.text)).toContain("<@SLEO> api: did latency rise too?");
    const jess = recordsOf(callFor(p, "compare both"));
    expect(jess.map((r) => [r.kind, r.kind === "answer" ? r.replyTo : r.speaker])).toEqual([
      ["question", "<@SMAYA>"],
      ["question", "<@SLEO>"],
      ...order.map((user) => ["answer", user === "SMAYA" ? maya.ts : leo.ts]),
      ["current", "<@SJESS>"],
    ]);
    expect(prompt(callFor(p, asked.SMAYA))).not.toContain(asked.SLEO);
    expect(p.transport.calls).toHaveLength(4);
    expect(await p.wrongActors()).toEqual([]);
    expect(await p.signInTraces()).toEqual({ notices: 0, links: 0, members: 0, runner: 0 });
  });

test("replayed, doubled and out-of-order Slack events, a restart and a delayed acknowledgement leave one model call and one reply per question", async () => {
  const p = await pilot();
  await p.activate();
  const leo = p.mention("SLEO", "open the thread");
  const maya = p.mention("SMAYA", "second written", { thread_ts: leo.ts });
  await p.deliver(leo);
  await p.deliver(maya);
  await p.deliver(maya);
  await p.deliver({ ...maya, type: "message" });
  await p.deliver(maya, { event_id: "Ev000002" });
  const older = p.reply("SLEO", "written earlier, delivered last", leo.ts);
  older.ts = `${Number(maya.ts.split(".")[0]) - 1}.000500`;
  await p.deliver(older);
  await p.turns();
  p.restart();
  await p.deliver(maya, { event_id: "Ev000002" });
  p.advance(2_000);
  await p.settle();
  expect(p.transport.calls).toHaveLength(3);
  expect(p.answers()).toHaveLength(3);
  expect(prompt(callFor(p, "written earlier, delivered last"))).not.toContain("second written");
  expect(await p.wrongActors()).toEqual([]);
});

test("a sender's Stop withholds only their own answer", async () => {
  const p = await pilot();
  await p.activate();
  p.replies.push(p.hold, p.hold);
  const maya = p.mention("SMAYA", "slow question");
  await p.deliver(maya);
  await p.deliver(p.mention("SLEO", "another question", { thread_ts: maya.ts }));
  const running = [p.turns(), p.turns()];
  await waitFor(() => p.held.size === 2);
  await p.deliver(p.mention("SMAYA", "stop", { thread_ts: maya.ts }));
  for (const release of p.held.values()) release();
  await Promise.all(running);
  await p.settle();
  expect(p.answers().map((a) => a.to)).toEqual(["SLEO"]);
  expect(await p.wrongActors()).toEqual([]);
});

test("turning the experiment off mid-call sends nothing, new messages take the existing path, and turning it back on resumes the API agent", async () => {
  const p = await pilot();
  await p.activate();
  p.replies.push(async () => {
    await writeExperimentalSettings(p.home, { slackAgent: false });
    return { kind: "text", text: "too late" };
  });
  await p.deliver(p.mention("SMAYA", "checkout timeouts?"));
  await p.settle();
  expect(p.answers()).toEqual([]);

  await p.deliver(p.mention("SLEO", "hello"));
  await p.settle();
  expect(p.transport.calls).toHaveLength(1);
  expect(p.posted.map((post) => post.method)).toContain("conversations.open");

  await writeExperimentalSettings(p.home, { slackAgent: true });
  expect((await p.settings.route("W1")).agent).toBe("api");
  await p.deliver(p.mention("SJESS", "back on?"));
  await p.settle();
  expect(p.answers().map((a) => a.text)).toEqual(["<@SJESS> api: back on?"]);
  expect(p.runner).toEqual([]);
});

test("a bot removed from the channel between generation and delivery gets no reply, then or after it returns", async () => {
  const p = await pilot();
  await p.activate();
  await p.deliver(p.mention("SMAYA", "checkout timeouts?"));
  await p.turns();
  p.channels.C0ONE = { is_member: false };
  await p.flush();
  p.channels.C0ONE = { is_member: true };
  p.advance(60_000);
  await p.settle();
  expect(p.answers()).toEqual([]);
  await p.deliver(p.mention("SMAYA", "checkout timeouts?", { channel: "C0TWO" }));
  await p.settle();
  expect(p.answers()).toEqual([]);
  expect(p.transport.calls).toHaveLength(1);
});

test("a channel grant revoked before delivery withholds the answer that read it, and a sourced answer or note never reaches a later prompt", async () => {
  const p = await pilot();
  await p.activate();
  const { grant } = await p.grantSentry();
  const notes = '\n\n```paws-notes\n[{"kind":"fact","text":"PAWS-1 has 3 timeouts"}]\n```';
  p.replies.push(p.readsIssue("PAWS-1", `3 timeouts${notes}`));
  const maya = p.mention("SMAYA", "checkout timeouts?");
  await p.deliver(maya);
  await p.settle();
  expect(p.answers().map((a) => a.text)).toEqual(["<@SMAYA> 3 timeouts"]);
  expect(p.reads).toEqual([SHARED_KEY]);

  p.replies.push(p.readsIssue("PAWS-1", "still 3 timeouts"));
  await p.deliver(p.reply("SLEO", "still?", maya.ts));
  await p.turns();
  await p.grants.revoke("W1", grant.id);
  await p.settle();
  expect(p.reads).toEqual([SHARED_KEY, SHARED_KEY]);
  expect(p.answers()).toHaveLength(1);
  const states = (await p.messages()).map((row) => [row.slack_user_id, row.kind, row.state]);
  expect(states).toContainEqual(["SLEO", "answer", "withheld"]);

  await p.deliver(p.reply("SJESS", "summarize the thread", maya.ts));
  await p.settle();
  const jess = callFor(p, "summarize the thread");
  expect(prompt(jess)).not.toContain("3 timeouts");
  expect(prompt(jess)).not.toContain("PAWS-1");
  expect(toolNames(jess)).toEqual([]);
  expect(await sqlRows(p.db, "SELECT id FROM slack_thread_note")).toEqual([]);
  expect(await p.wrongActors()).toEqual([]);
});

test("a linked admin gets the same channel tools as a newcomer, never their own grants or personal connection", async () => {
  const p = await pilot();
  await p.activate();
  const { connection } = await p.grantSentry();
  await p.sentryConnection("ua", "sk-SENTINEL-personal-sentry");
  await p.grants.grant("W1", {
    ...{ connectionId: connection.id, destination: "planning", operation: "sentry.get_issue" },
    ...{ resource: "PAWS-SECRET", modelProvider: "runner" },
  });
  const link = JSON.stringify({
    ...{ teamId: "T0ONE", channelId: "C0ONE", generation: 1 },
    ...{ workspaceId: "W1", userId: "ua", id: "l1" },
  });
  await sqlRun(p.db, "INSERT INTO setting VALUES ('slack.member:T0ONE:SADMIN', ?, 0)", [link]);
  p.replies.push(p.readsIssue("PAWS-SECRET", "admin"), p.readsIssue("PAWS-SECRET", "newcomer"));
  await p.deliver(p.mention("SADMIN", "read PAWS-SECRET"));
  await p.settle();
  await p.deliver(p.mention("SNEW", "read PAWS-SECRET"));
  await p.settle();
  const [admin, , newcomer] = p.transport.calls;
  expect(toolNames(admin!)).toEqual(toolNames(newcomer!));
  expect(p.reads).toEqual([]);
  expect(JSON.stringify(p.transport.calls)).not.toContain("SENTINEL-personal");
  expect(JSON.stringify(p.transport.calls)).not.toContain("SENTINEL-shared");
  const denied = await sqlRows<{ actor: string; reason: string }>(
    p.db,
    "SELECT actor, reason FROM tool_grant_audit WHERE surface = 'tool' ORDER BY created_at, id",
  );
  expect(denied).toEqual([
    { actor: "slack:T0ONE:SADMIN", reason: "no_grant" },
    { actor: "slack:T0ONE:SNEW", reason: "no_grant" },
  ]);
  expect(p.answers().map((a) => a.text)).toEqual(["<@SADMIN> admin", "<@SNEW> newcomer"]);
  expect(await p.wrongActors()).toEqual([]);
});

test("a DM without a link stays unanswered until it is linked, and can't use the channel model or grants", async () => {
  const p = await pilot();
  await p.activate();
  await p.grantSentry();
  const dm = { type: "message", channel_type: "im", channel: "DSMAYA" };
  await p.deliver(p.mention("SMAYA", "hi", dm));
  await p.settle();
  expect(p.transport.calls).toEqual([]);
  expect(await sqlRows(p.db, "SELECT id FROM tool_grant_audit")).toEqual([]);
  expect(p.posted).toEqual([]);
  expect(p.runner).toEqual([]);
});

test("by default the experiment is off: no new credential, the runner route stays, and an unlinked speaker gets the existing sign-in guide", async () => {
  const p = await pilot({ slackAgent: false });
  expect((await readSlackAgentGate(p.home)).enabled).toBe(false);
  expect(await p.settings.route("W1")).toEqual({ agent: "runner" });
  await p.deliver(p.mention("SMAYA", "hello"));
  await p.settle();
  expect(p.transport.calls).toEqual([]);
  expect(p.posted.map((post) => post.method)).toContain("conversations.open");
  expect(await sqlRows(p.db, "SELECT workspace_id FROM slack_model_key")).toEqual([]);
});

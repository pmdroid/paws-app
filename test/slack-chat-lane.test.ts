import { expect, test } from "bun:test";
import { slackChatLane, type SlackChannelChatLane } from "../src/slack";
import type { SlackChat, SlackChatOutcome, SlackChatRequest } from "../src/slack-model";
import type { ToolContext, ToolDependency } from "../src/tool-grants";
import type { BoundTools } from "../src/tool-registry";

const actor = {
  kind: "slack_channel" as const,
  workspaceId: "W1",
  teamId: "T1",
  generation: 3,
  channelId: "C1",
  slackUserId: "UMAYA",
  policyRevision: 7,
};
const question = { id: "1700000000.000100", at: "2023-11-14T22:13:20.000Z" };
const snapshot = {
  history: [],
  notes: [],
  question: { ...question, speaker: { slackUserId: "UMAYA" }, text: "checkout timeouts?" },
};
const READ: ToolDependency = {
  grantId: "G1",
  connectionId: "K1",
  operation: "sentry.issues",
  resource: "proj:1",
};
const route = {
  agent: "api" as const,
  provider: "anthropic" as const,
  model: "m",
  endpoint: "https://api.example",
  revision: 1,
  keyRevision: 1,
  zeroDataRetention: false,
  limits: {},
};

function world(answer: (request: SlackChatRequest) => Promise<SlackChatOutcome>) {
  const log = {
    binds: [] as ToolContext[],
    calls: [] as unknown[],
    rechecks: [] as unknown[],
    publishable: true,
    route: route as Record<string, unknown>,
  };
  const bound: BoundTools = {
    definitions: [{ name: "sentry_issues", description: "d", inputSchema: { type: "object" } }],
    async call(name, args, options) {
      log.calls.push({ name, args, callId: options?.callId });
      return { text: "3 timeouts" };
    },
    dependencies: () => (log.calls.length ? [{ ...READ, provider: "sentry", audience: "a" }] : []),
  };
  const chat: SlackChat = { answer };
  const lane = slackChatLane({
    chat,
    settings: { route: async () => log.route as never },
    tools: {
      registry: {
        bind: async (context) => (log.binds.push(context), bound),
      },
      grants: {
        recheck: async (context, dependencies, surface) => {
          log.rechecks.push({ requestId: context.requestId, dependencies, surface });
          return log.publishable;
        },
      },
    },
  });
  const ask = () =>
    lane.reply({
      workspaceId: "W1",
      actor,
      requestId: "R1",
      attempt: 2,
      prompt: "",
      snapshot,
      signal: new AbortController().signal,
    } as Parameters<SlackChannelChatLane["reply"]>[0]);
  return { log, ask, lane };
}

const answered = (text: string): SlackChatOutcome =>
  ({
    status: "answered",
    requestId: "R1",
    attempt: 2,
    text: `${text}\n\n\`\`\`paws-notes\n[]\n\`\`\``,
    answer: text,
    notes: [{ kind: "decision", text: "n" }],
    sources: [],
  }) as never;
const failed = (failure: string, retryable: boolean): SlackChatOutcome =>
  ({ status: "failed", requestId: "R1", attempt: 2, failure, retryable, usage: null }) as never;

test("the lane binds the channel's grants for the verified sender, and an answer carries its reads as sources", async () => {
  const requests: SlackChatRequest[] = [];
  const w = world(async (request) => {
    requests.push(request);
    const signal = new AbortController().signal;
    await request.tools!.call("sentry_issues", { project: "proj:1" }, { toolCallId: "c1", signal });
    return answered("3 timeouts");
  });
  expect(await w.ask()).toEqual({
    status: "answered",
    text: "3 timeouts",
    sources: ["tool:G1:K1:sentry.issues:proj:1"],
    notes: [{ kind: "decision", text: "n" }],
  });
  expect(w.log.binds).toEqual([
    {
      workspaceId: "W1",
      actor: { kind: "slack_channel", teamId: "T1", slackUserId: "UMAYA" },
      destination: {
        kind: "slack_channel",
        teamId: "T1",
        channelId: "C1",
        external: false,
        generation: 3,
        revision: 7,
      },
      modelProvider: "anthropic",
      requestId: "R1",
    },
  ]);
  expect(requests[0]).toMatchObject({ attempt: 2, question: snapshot.question, history: [] });
  expect(requests[0]!.notes).toEqual([]);
  expect(requests[0]!.instructions).toContain("paws-notes");
  expect(w.log.calls).toEqual([
    { name: "sentry_issues", args: { project: "proj:1" }, callId: "c1" },
  ]);
  expect(w.log.rechecks).toEqual([
    { requestId: "R1", dependencies: [READ], surface: "publication" },
  ]);
});

test("a grant revoked before publication refuses the answer", async () => {
  const w = world(async (request) => {
    const signal = new AbortController().signal;
    await request.tools!.call("sentry_issues", {}, { toolCallId: "c1", signal });
    return answered("3 timeouts");
  });
  w.log.publishable = false;
  expect(await w.ask()).toEqual({ status: "refused" });
});

test("failures map to stopped, a retry or a refusal, never to another backend", async () => {
  const cases: [string, boolean, string][] = [
    ["cancelled", false, "stopped"],
    ["provider_error", true, "failed"],
    ["rate_limited", true, "failed"],
    ["provider_error", false, "refused"],
    ["revoked", false, "refused"],
    ["duplicate", false, "refused"],
    ["not_routed", false, "refused"],
  ];
  for (const [failure, retryable, status] of cases) {
    const w = world(async () => failed(failure, retryable));
    expect({ failure, ...(await w.ask()) }).toEqual({ failure, status });
  }
});

test("each delivery attempt rechecks the answer's sources, and a revoked grant or unparsable source stops it", async () => {
  const w = world(async () => answered("ok"));
  const request = { workspaceId: "W1", actor, requestId: "R1" };
  const sources = ["tool:G1:K1:sentry.issues:proj:1"];
  expect(await w.lane.current!({ ...request, sources })).toBe(true);
  expect(w.log.rechecks).toEqual([
    { requestId: "R1", dependencies: [READ], surface: "publication" },
  ]);
  w.log.publishable = false;
  expect(await w.lane.current!({ ...request, sources })).toBe(false);
  w.log.publishable = true;
  expect(await w.lane.current!({ ...request, sources: ["repo:x"] })).toBe(false);
  w.log.route = { agent: "runner" };
  expect(await w.lane.current!({ ...request, sources })).toBe(false);
});

test("a provider switch during the answer blocks further tool reads and refuses the answer", async () => {
  let thrown: unknown = null;
  const w = world(async (request) => {
    w.log.route = { ...route, provider: "openai" };
    const signal = new AbortController().signal;
    await request.tools!.call("sentry_issues", {}, { toolCallId: "c1", signal }).catch((error) => {
      thrown = error;
    });
    return answered("3 timeouts");
  });
  expect(await w.ask()).toEqual({ status: "refused" });
  expect(thrown).toBeInstanceOf(Error);
  expect(w.log.calls).toEqual([]);
});

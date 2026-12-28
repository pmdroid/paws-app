import { expect, test } from "bun:test";
import {
  createLinearClient,
  createLinearTracker,
  type LinearClient,
} from "../packages/plugin-linear/src/linear";

const ACTIVITY_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const reply = { id: ACTIVITY_ID, sessionId: "session", kind: "response" as const, body: "Answer" };

function remote() {
  const activities = new Map<string, Record<string, unknown>>();
  const created: Record<string, unknown>[] = [];
  let loseResponse = true;
  let lookup: (() => Promise<unknown>) | undefined;
  const client: LinearClient = {
    async query(query, variables, options) {
      options?.signal?.throwIfAborted();
      if (query.includes("AgentActivityByCallerId")) {
        expect(query).toContain("$id: ID!");
        expect(query).toContain("includeArchived: true");
        if (lookup) return lookup();
        const activity = activities.get(String(variables?.["id"]));
        return {
          agentActivities: {
            nodes: activity ? [activity] : [],
            pageInfo: { hasNextPage: false },
          },
        };
      }
      if (!query.includes("AgentActivityCreate")) throw new Error("Unexpected query");
      const input = variables?.["input"] as Record<string, unknown>;
      const id = String(input["id"]);
      if (activities.has(id)) throw new Error("Duplicate UUIDs are rejected by this server");
      created.push(input);
      activities.set(id, {
        id,
        agentSession: { id: input["agentSessionId"] },
        content: input["content"],
        ephemeral: input["ephemeral"] ?? false,
        signal: input["signal"] ?? null,
        signalMetadata:
          input["signalMetadata"] === undefined ? null : JSON.stringify(input["signalMetadata"]),
      });
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Lost the response after remote acceptance");
      }
      return { agentActivityCreate: { success: true, agentActivity: { id } } };
    },
  };
  const tracker = createLinearTracker(client);
  return {
    tracker,
    activities,
    created,
    setLookup: (read: typeof lookup) => {
      lookup = read;
    },
  };
}

test.each(["response", "select", "auth"])(
  "a %s whose answer got lost is found by its UUID and not sent again",
  async (kind) => {
    const api = remote();
    const body = "Full useful response. ".repeat(1_000);
    const question = { id: ACTIVITY_ID, sessionId: "session", body };
    const auth = {
      url: "https://github.com/login/device",
      userId: "human",
      providerName: "GitHub",
    };
    const send = (reconcile: boolean) =>
      kind === "response"
        ? api.tracker.postProgress({ ...reply, body }, { reconcile })
        : api.tracker.askQuestion(
            { ...question, ...(kind === "select" ? { options: ["yes", "no"] } : { auth }) },
            { reconcile },
          );
    await expect(send(false)).rejects.toThrow("Lost the response after remote acceptance");
    expect(api.created).toHaveLength(1);
    expect(api.created[0]?.["id"]).toBe(ACTIVITY_ID);
    await send(true);
    expect(api.created).toHaveLength(1);
    expect(api.activities.get(ACTIVITY_ID)?.["content"]).toMatchObject({ body });
  },
);

test.each([
  ["mismatch", "does not match this delivery"],
  ["incomplete", "incomplete activity reconciliation data"],
  ["unavailable", "Linear temporarily unavailable"],
  ["malformed metadata", "JSON"],
  ["nonobject metadata", "invalid activity signal metadata"],
])("a %s reconciliation neither sends again nor confirms the reply", async (failure, message) => {
  const api = remote();
  const update = { ...reply, kind: "error" as const, body: "Execution halted" };
  await expect(api.tracker.postProgress(update)).rejects.toThrow("Lost the response");
  const stored = api.activities.get(ACTIVITY_ID)!;
  if (failure === "mismatch") stored["content"] = { type: "error", body: "Another message" };
  else if (failure.endsWith("metadata"))
    stored["signalMetadata"] = failure === "malformed metadata" ? "invalid" : "[]";
  else
    api.setLookup(async () => {
      if (failure === "unavailable") throw new Error("Linear temporarily unavailable");
      return { agentActivities: { nodes: [] } };
    });
  await expect(api.tracker.postProgress(update, { reconcile: true })).rejects.toThrow(message);
  expect(api.created).toHaveLength(1);
});

test("an activity Linear doesn't know is sent once under the same UUID", async () => {
  const api = remote();
  await expect(api.tracker.postProgress(reply)).rejects.toThrow("Lost the response");
  api.activities.clear();
  await api.tracker.postProgress(reply, { reconcile: true });
  expect(api.created.map((input) => input["id"])).toEqual([ACTIVITY_ID, ACTIVITY_ID]);
});

test.each([
  ["credentials", "stopped"],
  ["reconciliation", "stopped"],
  ["credentials", "superseded"],
  ["reconciliation", "superseded"],
])("during %s, work that is %s publishes nothing", async (boundary, change) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const queries: string[] = [];
  let current = true;
  const tracker = createLinearTracker(
    createLinearClient({
      auth: {
        hasToken: async () => true,
        async ensureFresh() {
          if (boundary === "credentials") {
            started.resolve();
            await release.promise;
          }
          return "fixture-token";
        },
        forceRefresh: async () => "fixture-token",
      },
      async fetch(_url, request) {
        const { query } = JSON.parse(String(request?.body)) as { query: string };
        queries.push(query);
        if (!query.includes("AgentActivityByCallerId"))
          throw new Error("Superseded activity reached transport");
        started.resolve();
        await release.promise;
        return Response.json({
          data: { agentActivities: { nodes: [], pageInfo: { hasNextPage: false } } },
        });
      },
    }),
  );
  const pending = tracker.postProgress(reply, {
    reconcile: true,
    signal: controller.signal,
    isCurrent: async () => current,
  });
  await started.promise;
  if (change === "stopped") controller.abort(new Error("stopped"));
  else current = false;
  release.resolve();
  await expect(pending).rejects.toThrow(change);
  expect(queries.some((query) => query.includes("mutation"))).toBe(false);
});

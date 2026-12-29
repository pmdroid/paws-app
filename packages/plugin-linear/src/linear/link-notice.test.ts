import { expect, test } from "bun:test";
import { linearNoticeSource } from "../../../../test/proofs/fixtures/linear-notice";
import { createFakeTracker } from "./fake";
import { createLinearIssueProvider } from "./issue-provider";
import { createLinearSessionMirror, createMemoryLinearMirrorState } from "./session-mirror";

const KEY = "link-account:issue-1";
const LINK = {
  url: "https://paws.example.test/dashboard/settings/connections",
  title: "Paws could not start work. Link your tracker in Settings › Connections.",
};
const DELEGATED = { linearSessionId: "session-1", issueId: "issue-1", createdAtMs: null };

function fixture() {
  const tracker = createFakeTracker();
  const state = createMemoryLinearMirrorState();
  const logs: string[] = [];
  const mirror = createLinearSessionMirror({
    instance: "linear",
    sessions: tracker,
    state,
    settings: async () => ({ mirror: true, detail: "standard" }),
  });
  const provider = createLinearIssueProvider({
    tracker,
    mirror,
    state,
    log: (line) => logs.push(line),
    webhookSecret: async () => null,
    connection: async () => ({ connected: true }),
  });
  const errors = () => tracker.progress.filter(({ kind }) => kind === "error");
  return { tracker, state, mirror, provider, logs, errors };
}

test("a repeated refusal posts one error in the delegated session and one attachment", async () => {
  const { tracker, state, mirror, provider, errors } = fixture();
  await mirror.delegated(DELEGATED);
  await provider.postSessionLink("issue-1", LINK);
  await provider.postSessionLink("issue-1", LINK);
  expect(errors()).toMatchObject([
    {
      sessionId: "session-1",
      body: `Paws could not start work because your Linear account isn't linked to Paws. [Link it in Settings › Connections](${LINK.url}), then delegate the issue again.`,
    },
  ]);
  expect(tracker.attachments).toMatchObject([LINK]);
  expect(await state.get(KEY)).toBe(tracker.attachments[0]!.id);
});

test("without a stored session only the attachment is added", async () => {
  const { tracker, provider } = fixture();
  await provider.postSessionLink("issue-1", LINK);
  expect(tracker.progress).toEqual([]);
  expect(tracker.attachments).toHaveLength(1);
});

test("the link to started work posts no error and is not a link notice", async () => {
  const { tracker, state, mirror, provider, errors } = fixture();
  await mirror.delegated(DELEGATED);
  const url = "https://paws.example.test/dashboard/issues/item-1";
  await provider.postSessionLink("issue-1", { url, title: "Paws session" });
  expect(errors()).toEqual([]);
  expect(tracker.attachments).toHaveLength(1);
  expect(await state.get(KEY)).toBeNull();
});

test("a failed activity is logged and the attachment is still added", async () => {
  const { tracker, mirror, provider, logs } = fixture();
  await mirror.delegated(DELEGATED);
  mirror.postLinkAccount = async () => {
    throw new Error("Linear is down");
  };
  await provider.postSessionLink("issue-1", LINK);
  expect(logs).toEqual(["Linear could not post the account link in the session."]);
  expect(tracker.attachments).toHaveLength(1);
});

test("a refused older delegation is answered in its own session, an assignment in none", async () => {
  const { tracker, context, provider } = await linearNoticeSource();
  const refuse = async (eventId: string, occurredAtMs: number) => {
    const event = { eventId, occurredAtMs, finalAttempt: false };
    expect(await provider.startAllowed!("issue-1", event)).toBe(true);
    await provider.postSessionLink("issue-1", LINK);
  };
  await refuse("session:newer:created", 2);
  await refuse("session:older:created", 1);
  const answered = () =>
    tracker.progress.filter(({ kind }) => kind === "error").map(({ sessionId }) => sessionId);
  expect(answered()).toEqual(["newer", "older"]);
  expect(await context.state.get("delegated:issue-1")).toMatchObject({ linearSessionId: "newer" });
  await refuse("assignment:issue-1:3", 3);
  expect(answered()).toEqual(["newer", "older"]);
});

test("a notice whose create response was lost is still removed by the next start", async () => {
  const { tracker, failures, provider } = await linearNoticeSource();
  failures.create = true;
  await expect(provider.postSessionLink("issue-1", LINK)).rejects.toThrow();
  expect(tracker.attachments).toHaveLength(1);
  expect(await provider.prepareStart!("issue-1", "session:session-2:created", 1)).toBe(true);
  expect(tracker.attachments).toEqual([]);
});

test("the next start removes the notice once, and a failed delete never blocks it", async () => {
  const { tracker, failures, context, provider } = await linearNoticeSource();
  const prepare = () => provider.prepareStart!("issue-1", "session:session-2:created", 1);
  await provider.postSessionLink("issue-1", LINK);
  failures.delete = true;
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toHaveLength(1);
  expect(await context.state.get(KEY)).toBe(tracker.attachments[0]!.id);
  failures.delete = false;
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toEqual([]);
  expect(await context.state.get(KEY)).toBeNull();
  await provider.postSessionLink("issue-1", { ...LINK, url: LINK.url.replace("settings/", "x/") });
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toHaveLength(1);
});

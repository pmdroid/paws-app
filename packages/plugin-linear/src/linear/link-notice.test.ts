import { expect, test } from "bun:test";
import { linearNoticeSource } from "../../../../test/proofs/fixtures/linear-notice";

const KEY = "link-account:issue-1";
const LINK = {
  url: "https://paws.example.test/dashboard/settings/connections",
  title: "Paws could not start work. Link your tracker in Settings › Connections.",
};

async function fixture() {
  const made = await linearNoticeSource();
  const { provider } = made;
  const refuse = async (eventId: string, occurredAtMs = 1) => {
    const event = { eventId, occurredAtMs, finalAttempt: false };
    expect(await provider.startAllowed!("issue-1", event)).toBe(true);
    await provider.postSessionLink("issue-1", LINK);
  };
  const prepare = () => provider.prepareStart!("issue-1", "session:next:created", 9);
  return { ...made, refuse, prepare };
}

test("a repeated refusal posts one error in the delegated session and one attachment", async () => {
  const { tracker, provider, errors, refuse } = await fixture();
  await refuse("session:session-1:created");
  await provider.postSessionLink("issue-1", LINK);
  expect(errors()).toMatchObject([
    {
      sessionId: "session-1",
      body: `Paws could not start work because your Linear account isn't linked to Paws. [Link it in Settings › Connections](${LINK.url}), then delegate the issue again.`,
    },
  ]);
  expect(tracker.attachments).toMatchObject([LINK]);
});

test("without a session only the attachment is added, and the link to started work is no notice", async () => {
  const { tracker, context, provider } = await fixture();
  await provider.postSessionLink("issue-2", LINK);
  const url = "https://paws.example.test/dashboard/issues/item-1";
  await context.state.set("delegated:issue-1", { linearSessionId: "session-1", createdAtMs: 1 });
  await provider.postSessionLink("issue-1", { url, title: "Paws session" });
  expect(tracker.progress).toEqual([]);
  expect(tracker.attachments).toHaveLength(2);
  expect(await context.state.get(KEY)).toBeNull();
});

test("a failed activity and one failed save still leave a notice the next start removes", async () => {
  const { tracker, failures, context, errors, refuse, prepare } = await fixture();
  failures.activity = true;
  const { set } = context.state;
  context.state.set = async (key, value) => {
    if (key === KEY) context.state.set = set;
    if (key === KEY) throw new Error("The database is down");
    return set(key, value);
  };
  await refuse("session:session-1:created");
  expect(errors()).toEqual([]);
  expect(tracker.attachments).toHaveLength(1);
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toEqual([]);
});

test("a notice that already has another id in Linear is removed under that id", async () => {
  const { tracker, provider, prepare } = await fixture();
  await tracker.createIssueAttachment!({ ...LINK, id: "held", issueId: "issue-1", evidence: true });
  await provider.postSessionLink("issue-1", LINK);
  expect(tracker.attachments.map(({ id }) => id)).toEqual(["held"]);
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toEqual([]);
});

test("an older delegation is answered in its own session, an assignment in none", async () => {
  const { errors, refuse } = await fixture();
  await refuse("session:newer:created", 2);
  await refuse("session:older:created", 1);
  await refuse("assignment:issue-1:3", 3);
  expect(errors().map(({ sessionId }) => sessionId)).toEqual(["newer", "older"]);
});

test("the next start removes every notice once, and a failed delete never blocks it", async () => {
  const { tracker, failures, context, provider, prepare } = await fixture();
  failures.create = true;
  await expect(provider.postSessionLink("issue-1", LINK)).rejects.toThrow();
  failures.create = false;
  const moved = LINK.url.replace("paws.", "new.");
  await provider.postSessionLink("issue-1", { ...LINK, url: moved });
  failures.delete = true;
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toHaveLength(2);
  expect(await context.state.get(KEY)).toEqual(tracker.attachments.map(({ id }) => id));
  failures.delete = false;
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toEqual([]);
  expect(await context.state.get(KEY)).toBeNull();
  await tracker.createIssueAttachment!({ ...LINK, id: "kept", issueId: "issue-1", evidence: true });
  expect(await prepare()).toBe(true);
  expect(tracker.attachments).toHaveLength(1);
});

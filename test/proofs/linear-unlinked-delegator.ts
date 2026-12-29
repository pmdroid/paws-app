import { createIssueIntake } from "../../src/issue-intake";
import { linearSourceDefinition } from "../../packages/plugin-linear/src/linear";
import { linearNoticeSource } from "./fixtures/linear-notice";
import type { Proof } from "./harness";

const URL = "https://paws.example.test/dashboard/settings/connections";

export default {
  covers: [
    "packages/plugin-linear/src/linear/{issue-provider,session-mirror,source}.ts",
    "src/issue-intake/intake.ts",
    "test/proofs/{linear-unlinked-delegator,fixtures/linear-notice}.ts",
  ],
  summary:
    "A refused Linear delegation says why in its session, and the link notice goes once the linked person's work starts.",
  agent: () => [],
  async run(proof) {
    const { tracker, provider } = await linearNoticeSource();
    let linked = false;
    const started: string[] = [];
    const intake = createIssueIntake({
      db: proof.store,
      providers: [],
      authorize: async () => (linked ? { workspaceId: "workspace", userId: "ada" } : null),
      handlers: {
        start: async ({ issue }) => {
          started.push(issue.key);
          return { kind: "started" };
        },
        changed: async () => {},
        closed: async () => {},
      },
    });
    const delegate = async (sessionId: string) => {
      const event = {
        ...{ instance: "linear", externalId: "issue-widgets", key: "WID-7" },
        ...{ event: "start_requested" as const, actor: { id: "linear-ada" } },
        ...{ eventId: `session:${sessionId}:created`, occurredAtMs: Date.now() },
      };
      provider.poll = async () => ({ cursor: null, events: [event] });
      await intake.pollOnce("linear");
      await intake.drain();
    };
    intake.register(
      { instance: "linear", definition: linearSourceDefinition, provider },
      { linkAccountUrl: URL },
    );
    await delegate("refused-session");
    const errors = () => tracker.progress.filter(({ kind }) => kind === "error");
    const refused = errors();
    proof.expect(
      "the refused session says how to link the account",
      refused.length === 1 &&
        refused[0]!.sessionId === "refused-session" &&
        refused[0]!.body.includes(`(${URL})`),
      refused,
    );
    const notices = tracker.attachments.length;
    proof.expect("the issue has one link notice", notices === 1 && !started.length, notices);
    linked = true;
    await delegate("linked-session");
    proof.expect("the linked person's work starts", started.join() === "WID-7", started);
    const left = [...tracker.attachments, ...errors().slice(1)];
    proof.expect("the notice is gone and no error was added", left.length === 0, left);
    await intake.stop();
  },
} satisfies Proof;

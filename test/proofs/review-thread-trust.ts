import { createFakeReviewThreads } from "../../packages/plugin-github/src/github";
import { acceptGitHubDelivery } from "../../src/loop";
import { githubUserId, reviewer } from "../linked-reviewers";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const first = "Check the shelf count.";
const second = "Document the expected count.";
const untrusted = ["Visitor reply.", "Visitor opening comment.", "Visitor-only thread."];

export default {
  ...mainMoved,
  covers: [
    "packages/plugin-github/src/github/review-threads.ts",
    "src/loop/orchestrator.ts",
    "src/loop/review-replies.ts",
  ],
  summary:
    "A linked member requests changes and only their inline feedback reaches the next turn, not an unlinked org member's.",
  mergeQueue: true,
  agent: (input) =>
    input.prompt.includes("Reply list.")
      ? [
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Review replies\nR1 answered: Checked.\nR2 answered: Checked.",
              },
            },
          },
        ]
      : mainMoved.agent(input),
  async run(proof) {
    const visitor = {
      author: "visitor",
      authorId: githubUserId("visitor"),
      authorAssociation: "MEMBER",
      bot: false,
      reviewId: 20,
    };
    const member = {
      author: "reviewer",
      authorId: githubUserId("reviewer"),
      authorAssociation: "CONTRIBUTOR",
      bot: false,
      reviewId: 21,
    };
    const github = createFakeReviewThreads([
      {
        comments: [
          { ...member, body: first },
          { ...visitor, body: untrusted[0]! },
        ],
      },
      {
        comments: [
          { ...visitor, body: untrusted[1]! },
          { ...member, body: second },
        ],
      },
      { path: "visitor.txt", comments: [{ ...visitor, body: untrusted[2]! }] },
    ]);
    const request = proof.github.client.request;
    proof.github.client.request = (input) =>
      Promise.resolve(github.respond(input) ?? request(input));

    await proof.delegate();
    const queued = await proof.waitFor(
      "the pull request waits on CI",
      async () => (await proof.itemState()) === "merge_queue" && proof.github.opened.length === 1,
    );
    if (!queued)
      throw new Error(`The pull request did not reach the merge queue: ${await proof.itemState()}`);
    await proof.linkReviewers(["reviewer"]);
    await acceptGitHubDelivery(
      proof.store,
      {
        deliveryId: "member-review",
        event: "pull_request_review",
        payload: JSON.stringify({
          action: "submitted",
          repository: { id: 11, owner: { login: "acme" }, name: "widgets" },
          pull_request: { number: 1, head: { ref: await proof.itemBranch(), repo: { id: 11 } } },
          review: {
            id: 21,
            state: "changes_requested",
            user: reviewer("reviewer"),
            author_association: "CONTRIBUTOR",
          },
        }),
      },
      Date.now(),
      {
        appId: async () => null,
        appLogin: () => null,
        ignoredComments: () => ({ bots: [], markers: [] }),
        repositoryPermission: async () => "write",
        commentWait: async () => ({ quietMs: 0, maxMs: 0 }),
      },
    );
    await proof.waitFor("the changes-requested handoff launches", () => proof.launches.length >= 2);
    const [digest = "", replies = ""] = (proof.launches[1]?.prompt ?? "").split("Reply list.");
    proof.expect(
      "The review digest contains both trusted comments and omits the visitor's text and thread",
      digest.includes("Unresolved review threads:") &&
        digest.includes(first) &&
        digest.includes(second) &&
        !digest.includes("visitor.txt") &&
        untrusted.every((body) => !digest.includes(body)),
      digest.includes("Unresolved review threads:")
        ? digest.slice(digest.indexOf("Unresolved review threads:"))
        : null,
    );
    const entries = replies.match(/^R\d+\. Thread .*$/gm) ?? [];
    proof.expect(
      "Only the trusted comments anchor replies, including the reply in the visitor's thread",
      entries.join("\n") ===
        `R1. Thread by @reviewer: ${first}\nR2. Thread by @reviewer: ${second}`,
      entries,
    );
  },
} satisfies Proof;

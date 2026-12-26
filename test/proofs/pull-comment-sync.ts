import { openItemIdForPullSteps } from "../../src/db";
import { createFakeReviewThreads } from "../../packages/plugin-github/src/github";
import { setJournalSink } from "../../src/journal";
import { parseRepositoryConfig } from "../../src/repository-config";
import { reviewer } from "../linked-reviewers";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const REVIEW = "Explain how the shelf count is calculated.";
const INLINE = "Cursor found a missing ingress boundary.";
const EARLY = "Please explain how this will be deployed.";
const reply = "Review replies\nR1 not changed: Checked.";

export default {
  ...mainMoved,
  covers: ["src/**/pull-comments.ts", "src/loop/orchestrator.ts", "src/merge/advance.ts"],
  summary: "GitHub feedback missed by the webhook reaches session and merge restarts.",
  config: "[merge]\ncomment_quiet_seconds = 0\ncomment_max_wait_seconds = 0\n",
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
                text: input.prompt.includes(EARLY) ? `${reply}\nR2 not changed: Checked.` : reply,
              },
            },
          },
        ]
      : mainMoved.agent(input),
  readRepositoryConfig: async () =>
    parseRepositoryConfig(
      'version: 1\nmerge:\n  review_apps: [cursor]\n  ignore_comment_bots: ["vercel[bot]"]\n  ignore_comment_markers: ["<!-- status -->"]\n  comment_quiet_seconds: 0\n  comment_max_wait_seconds: 0\n',
    ),
  async run(proof) {
    proof.github.queue!.branches.clear();
    const threads = createFakeReviewThreads();
    const journal: string[] = [];
    const restore = setJournalSink((line) => journal.push(line));
    const request = proof.github.client.request;
    const ok = (body: unknown) => ({ status: 200, body });
    const comment = (id: number, login: string, body: string, association = "NONE") => ({
      id,
      user: reviewer(login),
      body,
      author_association: association,
    });
    const check = { name: "Bugbot", status: "completed", app: { slug: "cursor" } };
    proof.github.client.request = async (input) => {
      const { method, path } = input;
      if (method === "POST" && path.endsWith("/reactions")) return { status: 201, body: { id: 1 } };
      if (path.includes("/check-runs?")) return ok({ total_count: 1, check_runs: [check] });
      if (path.includes("/check-suites?")) return ok({ check_suites: [] });
      if (path.includes("/pulls/1/reviews?"))
        return ok([{ ...comment(21, "reviewer", REVIEW, "MEMBER"), state: "COMMENTED" }]);
      if (path.includes("/issues/1/comments?"))
        return ok([
          comment(22, "vercel[bot]", "Deployment status"),
          comment(23, "build[bot]", "<!-- status --> Build status"),
          comment(26, "reviewer", EARLY, "MEMBER"),
        ]);
      if (path.includes("/pulls/1/comments?")) {
        if (proof.launches.length < 2) return ok([]);
        if (proof.launches.length > 2) return { status: 503, body: {} };
        return ok([
          { ...comment(24, "cursor[bot]", INLINE), path: "widgets.txt", line: 1 },
          { ...comment(25, "visitor", "Untrusted inline feedback."), path: "widgets.txt", line: 1 },
        ]);
      }
      return threads.respond(input) ?? request(input);
    };
    try {
      const received = await proof.deliverGitHub("issue_comment", {
        action: "created",
        repository: { owner: { login: "acme" }, name: "widgets" },
        issue: { number: 1, pull_request: {} },
        comment: comment(26, "reviewer", EARLY, "MEMBER"),
      });
      proof.expect(
        "A comment delivered before Paws records the PR leaves no feedback row",
        received &&
          (await proof.store.run((q) => q.all(q.orm.select().from(q.t.pullComment)))).length === 0,
      );
      await proof.delegate();
      await proof.waitFor("the recorded PR waits on CI", async () =>
        Boolean(await proof.store.run((q) => openItemIdForPullSteps(q, "acme", "widgets", 1))),
      );
      await proof.linkReviewers(["reviewer"]);
      await proof.answerInLinear("Please review the implementation again.");
      await proof.waitFor("the follow-up agent starts", () => proof.launches.length >= 2);
      const prompt = proof.launches[1]?.prompt ?? "";
      proof.expect(
        "The session handoff includes the review and PR commands",
        prompt.includes(REVIEW) &&
          prompt.includes("acme/widgets#1") &&
          prompt.includes(EARLY) &&
          prompt.includes("gh pr view --comments") &&
          prompt.includes("gh api repos/acme/widgets/pulls/1/comments"),
      );
      proof.github.ci.pending = false;
      await proof.waitFor(
        "a feedback agent starts or the PR merges",
        () => proof.launches.length >= 3 || proof.github.merged.size > 0,
      );
      proof.expect(
        "The merge holds for missed inline feedback",
        proof.github.merged.size === 0 && (proof.launches[2]?.prompt.includes(INLINE) ?? false),
      );
      const comments = await proof.store.run((q) => q.all(q.orm.select().from(q.t.pullComment)));
      const ids = comments.map(({ commentId }) => commentId).sort();
      proof.expect(
        "Only linked members and listed review apps outside the ignore rules are recorded",
        ids.join() === "21,24,26",
        ids,
      );
      await proof.waitFor("merge completes", async () => (await proof.itemState()) === "merged");
      proof.expect(
        "A failed read is journaled and the squash proceeds",
        proof.github.merged.size === 1 &&
          journal.some((line) => line.includes("syncPullComments") && line.includes("503")),
      );
    } finally {
      restore();
    }
  },
} satisfies Proof;

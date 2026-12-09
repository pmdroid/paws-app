import { describe, expect, test } from "bun:test";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  insertQueuedItem,
  pendingPullComments,
  recordItemPullRequest,
} from "../src/db";
import { acceptGitHubDelivery, repositoryCommentFilter, type PullCommentFilter } from "../src/loop";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
import { tempStore } from "./pglite";

describe("ignored PR comments from paws.yaml", () => {
  test("merge.ignore_comment_bots and markers keep comments from the agent; no paws.yaml uses the defaults", async () => {
    const { db, close } = await tempStore();
    await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "monorepo",
      remoteUrl: "https://github.com/acme/monorepo.git",
    });
    await beginImplementRun(db, "eng-1", 1);
    await enterMergeQueue(db, "eng-1", {
      phase: "merge_queue",
      baseSha: "b",
      wipCommit: "h",
    });
    await recordItemPullRequest(db, {
      itemId: "eng-1",
      pullNumber: 7,
      pullUrl: null,
      openedAt: 1,
    });
    const reader = createFakeRepositoryConfigReader();
    const filter: PullCommentFilter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: repositoryCommentFilter(reader.read),
    };
    let delivery = 0;
    const comment = (id: number, author: string, body: string) =>
      acceptGitHubDelivery(
        db,
        {
          deliveryId: `d-${(delivery += 1)}`,
          event: "issue_comment",
          payload: JSON.stringify({
            action: "created",
            repository: { id: 11, name: "monorepo", owner: { login: "acme" } },
            issue: { number: 7, pull_request: {} },
            comment: {
              id,
              body,
              author_association: author === "deploy-bot" ? "MEMBER" : "NONE",
              user: { login: author, type: author === "deploy-bot" ? "User" : "Bot" },
            },
          }),
        },
        1_000,
        filter,
      );
    const recorded = async () =>
      (await pendingPullComments(db, "eng-1")).map((row) => row.commentId);
    try {
      // Without a paws.yaml the default bots are ignored and no marker is.
      await comment(1, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(2, "codecov[bot]", "Coverage 91%.");
      expect(await recorded()).toEqual([1]);

      reader.files.set(
        "acme/monorepo",
        [
          "version: 1",
          "merge:",
          "  ignore_comment_bots: [Deploy-Bot]",
          '  ignore_comment_markers: ["<!-- deploy-security-proof -->"]',
        ].join("\n"),
      );
      await comment(3, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(4, "deploy-bot", "Deployed to staging.");
      await comment(5, "github-actions[bot]", "Result: **FAIL**");
      // The paws.yaml list replaces the defaults.
      await comment(6, "codecov[bot]", "Coverage 90%.");
      expect(await recorded()).toEqual([1, 5, 6]);
      expect(reader.calls).toEqual(Array(6).fill("acme/monorepo"));

      // An invalid paws.yaml means the defaults again.
      reader.files.set("acme/monorepo", "version: 1\nmerge:\n  ignore_comment_bots: 3\n");
      await comment(7, "deploy-bot", "Deployed to staging.");
      await comment(8, "codecov[bot]", "Coverage 89%.");
      expect(await recorded()).toEqual([1, 5, 6, 7]);
    } finally {
      await close();
    }
  });
});

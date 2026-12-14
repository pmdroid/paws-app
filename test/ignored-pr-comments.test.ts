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
import { linkReviewers, permissionCalls, reviewer } from "./linked-reviewers";
import { tempStore } from "./pglite";

describe("ignored PR comments from paws.yaml", () => {
  test("only bots listed in merge.review_apps reach the agent, and ignore_comment_bots and markers win", async () => {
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
    await linkReviewers(db, "eng-1", ["deploy-bot"]);
    const reader = createFakeRepositoryConfigReader();
    const permission = permissionCalls();
    const filter: PullCommentFilter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: repositoryCommentFilter(reader.read),
      ...permission,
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
            comment: { id, body, user: reviewer(author) },
          }),
        },
        1_000,
        filter,
      );
    const recorded = async () =>
      (await pendingPullComments(db, "eng-1")).map((row) => row.commentId);
    const config = (lines: string[]) =>
      reader.files.set("acme/monorepo", ["version: 1", "merge:", ...lines].join("\n"));
    try {
      await comment(1, "cursor[bot]", "Bug: off by one.");
      await comment(2, "deploy-bot", "Deployed to staging.");
      expect(await recorded()).toEqual([2]);

      config(["  review_apps: [Cursor, github-actions, codecov]"]);
      await comment(3, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(4, "codecov[bot]", "Coverage 91%.");
      await comment(5, "cursor[bot]", "Bug: off by one.");
      await comment(6, "sonar[bot]", "Smells.");
      expect(await recorded()).toEqual([2, 3, 5]);

      config([
        "  review_apps: [cursor, github-actions, codecov]",
        "  ignore_comment_bots: [Deploy-Bot, 'cursor[bot]']",
        '  ignore_comment_markers: ["<!-- deploy-security-proof -->"]',
      ]);
      await comment(7, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(8, "deploy-bot", "Deployed to staging.");
      await comment(9, "github-actions[bot]", "Result: **FAIL**");
      await comment(10, "codecov[bot]", "Coverage 90%.");
      await comment(11, "cursor[bot]", "Bug: off by one.");
      expect(await recorded()).toEqual([2, 3, 5, 9, 10]);
      expect(permission.calls).toEqual([{ repository: "acme/monorepo", login: "deploy-bot" }]);
      expect(reader.calls).toEqual(Array(11).fill("acme/monorepo"));
    } finally {
      await close();
    }
  });
});

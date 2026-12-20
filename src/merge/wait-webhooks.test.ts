import { expect, test } from "bun:test";
import { sqlRun, tempStore } from "../../test/pglite";
import { JOB_KIND } from "../core";
import { changeWorkspaceWebhooksSteps, claimNextJob, enqueueJob, getJob, listOutbox } from "../db";
import { parkMerge, type MergeWait } from "./wait";

test("a parked manual-review receipt queues one event for its accepted head", async () => {
  const { db, close } = await tempStore();
  const workspace = "workspace-review";
  const issue = "22222222-2222-4222-8222-222222222222";
  const project = "11111111-1111-4111-8111-111111111111";
  const head = "a".repeat(40);
  const url = "https://github.com/example/demo/pull/2";
  const manualReview = { head, url, pullNumber: 2 };
  const ready: MergeWait = { reason: "review", queued: true, head, message: "Ready", manualReview };
  try {
    await sqlRun(
      db,
      "INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES (?, 'org-review', 'Review', 0)",
      [workspace],
    );
    await sqlRun(
      db,
      "INSERT INTO linear_project_team (workspace_id, project_id, team_id, seen_at) VALUES (?, ?, 'team-review', 1)",
      [workspace, project],
    );
    await sqlRun(
      db,
      "INSERT INTO linear_session (session_id, organization_id, team_id, issue_id, created_at) VALUES ('session-review', 'org-review', 'team-review', ?, 1)",
      [issue],
    );
    await sqlRun(
      db,
      "INSERT INTO work_item (id, delegation_id, session_key, title, linear_identifier, linear_issue_id, linear_project_id, state, branch_name, position, created_at, accepted_head) VALUES ('item-review', 'delegation-review', 'session-review', 'Synthetic issue', 'EX-1', ?, ?, 'merge_queue', 'paws/ex-1', 0, 1, ?)",
      [issue, project, head],
    );
    await db.transaction((q) =>
      changeWorkspaceWebhooksSteps(q, workspace, () => ({
        rows: [
          {
            id: "subscription-review",
            projectId: project,
            url: "https://receiver.example.test/paws",
            enabled: true,
            verified: true,
            events: ["pull_request.ready"],
            revision: 1,
            encryptedSecret: "unused-synthetic-value",
          },
        ],
        value: null,
      })),
    );
    const itemId = "item-review";
    let now = 10;
    const id = await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId }, now });
    const claim = async () => (await claimNextJob(db, { now, queues: [JOB_KIND.merge] }))!;
    const advance = async () => {
      now = (await getJob(db, id))!.runAt;
    };
    const queued = async () =>
      (await listOutbox(db)).filter((row) => row.op === "pull_request.ready");
    const first = await claim();
    const stale = { ...first, lockedBy: "not-the-owner" };
    expect(await parkMerge(db, stale, now, ready)).toBe("lost");
    expect(await queued()).toHaveLength(0);

    expect(await parkMerge(db, first, now, { ...ready, head: "b".repeat(40) })).toBe("parked");
    expect(await queued()).toHaveLength(0);
    await advance();

    expect(await parkMerge(db, await claim(), now, ready)).toBe("parked");
    expect((await getJob(db, id))?.payload).toMatchObject({ mergeWait: { manualReview } });
    expect(await queued()).toMatchObject([
      {
        target: "webhook",
        payload: {
          event: {
            type: "pull_request.ready",
            workspace_id: workspace,
            project_id: project,
            data: { issue_id: issue, head, url, pull_number: 2 },
          },
        },
      },
    ]);
    await advance();

    expect(await parkMerge(db, await claim(), now, ready)).toBe("parked");
    expect(await queued()).toHaveLength(1);
  } finally {
    await close();
  }
});

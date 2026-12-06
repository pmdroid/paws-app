import { expect, test } from "bun:test";
import { describeSharedPglite, insertWorkItem, seed } from "../../test/pglite-fixtures";
import { markQuestionAnsweredSteps } from "../db";
import { readAlerts } from "./alerts";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 3);

describeSharedPglite((db) => {
  async function question(
    number: number,
    reason: string,
    body: string,
    minutesAgo = 0,
    state: { status?: "queued"; cancelledAt?: number } = {},
  ) {
    const id = `PAS-${number}`;
    await insertWorkItem(db(), id);
    await seed(db(), (q) =>
      q.orm.insert(q.t.question).values({
        id,
        itemId: id,
        sessionId: id,
        reason,
        body,
        status: "open",
        createdAt: NOW - minutesAgo * MINUTE,
        ...state,
      }),
    );
  }

  const warnings = async (now = NOW) =>
    (await readAlerts(db(), now)).filter(({ id }) => id.startsWith("question_"));

  test("merge refusals warn at three and clear when answered or aged out", async () => {
    await question(1, "merge_denied", "Merge refused\r\nFull output", 10);
    await question(2, "merge_denied", "Merge refused", 5);
    await question(4, "merge_denied", "Queued", 0, { status: "queued" });
    await question(5, "merge_denied", "Cancelled", 0, { cancelledAt: NOW });
    expect(await warnings()).toEqual([]);

    await question(6, "merge_denied", "Merge refused");
    expect(await warnings()).toMatchObject([
      {
        id: "question_burst:merge_denied",
        severity: "warning",
        detail: "PAS-1, PAS-2, PAS-6. Merge refused",
        count: 3,
      },
    ]);
    expect(await warnings(NOW + 6 * MINUTE)).toEqual([]);
    await db().run((q) =>
      markQuestionAnsweredSteps(q, "PAS-6", {
        answer: "Retry",
        answeredBy: "user",
        answeredAt: NOW,
        answerEventKey: null,
      }),
    );
    expect(await warnings()).toEqual([]);
  });

  test.each(["list_checks", "get_closeout"])(
    "Closeout status questions about %s form their own burst",
    async (tool) => {
      await question(1, "agent_question", "Restore Closeout status");
      await question(2, "agent_question", "Closeout status unavailable");
      await question(3, "agent_question", "Which branch should I use?");
      expect(await warnings()).toEqual([]);
      await question(4, "agent_question", `${tool} failed`);
      expect((await warnings()).map(({ id }) => id)).toEqual(["question_burst:closeout_status"]);
    },
  );

  test("one open out-of-memory question warns immediately", async () => {
    await question(1, "out_of_memory", "Infrastructure fault");
    expect(await warnings()).toMatchObject([
      { id: "question_infra:out_of_memory", severity: "warning", count: 1 },
    ]);
  });
});

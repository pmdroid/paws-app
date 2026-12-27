import { expect, test } from "bun:test";
import { getLinkAskSteps, openLinkAsks } from "../src/db";
import { cancelItemQuestionsSteps, getQuestion } from "../src/questions";
import { openLinkAskPg } from "./questions";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";

test("cancelling the questions of an item closes its link asks, all or nothing", async () => {
  const { db, close } = await tempStore();
  try {
    const item = await startTestWork(db, testIssue("EDIT-1", { title: "Manual edit" }));
    const ask = (kind: "risk" | "bypass", now: number) =>
      openLinkAskPg(db, {
        asker: { itemId: item.id, runId: null, sessionId: item.sessionId },
        kind,
        head: "candidate",
        link: `https://paws.example.test/${kind}`,
        detail: "Approve candidate",
        answerers: ["owner"],
        now,
      });
    const open = await ask("risk", 1000);
    const queued = await ask("bypass", 1001);
    expect(open.question.status).toBe("open");
    expect(queued.question.status).toBe("queued");

    await expect(
      db.transaction(function* (q) {
        yield* cancelItemQuestionsSteps(q, item.id, 1002);
        throw new Error("rollback cleanup");
      }),
    ).rejects.toThrow("rollback cleanup");
    expect(await openLinkAsks(db, item.id)).toHaveLength(2);
    expect((await getQuestion(db, open.question.id))!.status).toBe("open");
    expect((await getQuestion(db, queued.question.id))!.status).toBe("queued");

    await db.transaction((q) => cancelItemQuestionsSteps(q, item.id, 1003));
    const closed = async () =>
      Promise.all(
        [open, queued].map(async ({ question }) => ({
          ask: await db.run((q) => getLinkAskSteps(q, question.id)),
          question: await getQuestion(db, question.id),
        })),
      );
    const first = await closed();
    expect(await openLinkAsks(db, item.id)).toEqual([]);
    for (const entry of first) {
      expect(entry.ask).toMatchObject({ closedReason: "cancelled", closedAt: 1003 });
      expect(entry.question).toMatchObject({ status: "cancelled", cancelledAt: 1003 });
    }
    await db.transaction((q) => cancelItemQuestionsSteps(q, item.id, 1004));
    expect(await closed()).toEqual(first);
  } finally {
    await close();
  }
});

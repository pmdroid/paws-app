import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  listOpenQuestionsSteps,
  listWorkItemFactsSteps,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItem, json, seed, type PgliteTestDb } from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

describePglite((connect) => {
  test("facts name the owner and project, newest item first", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await insertWorkItem(db, "A", 1);
    await insertWorkItem(db, "B", 2);
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: "u", linearUserId: "lu", name: "Ada", email: "a@x" }),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ ownerUserId: "u", projectId: "p", projectName: "Paws" })
          .where(eq(q.t.workItem.id, "A")),
    );
    expect(await db.run(listWorkItemFactsSteps)).toEqual([
      { itemId: "B", owner: null, ownerId: null, projectId: null, projectName: null, createdAt: 2 },
      {
        itemId: "A",
        owner: "Ada",
        ownerId: "u",
        projectId: "p",
        projectName: "Paws",
        createdAt: 1,
      },
    ]);
  });

  test("open questions list their option labels and kind, oldest first", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await insertWorkItem(db, "A");
    const question = (id: string, createdAt: number, extra: object) => (q: Q) =>
      q.orm.insert(q.t.question).values({
        id,
        itemId: "A",
        sessionId: `s-${id}`,
        body: id,
        status: "open",
        createdAt,
        ...extra,
      });
    await seed(
      db,
      question("q2", 2, { options: json(db, ["Yes", { label: "No" }, { value: "Later" }, 3]) }),
      question("q1", 1, { kind: "approval" }),
      question("q3", 3, { cancelledAt: 4 }),
      question("q4", 4, { status: "answered" }),
    );
    expect(await db.run(listOpenQuestionsSteps)).toEqual([
      {
        id: "q1",
        itemId: "A",
        runId: null,
        sessionId: "s-q1",
        body: "q1",
        options: [],
        createdAt: 1,
      },
      {
        id: "q2",
        itemId: "A",
        runId: null,
        sessionId: "s-q2",
        body: "q2",
        options: ["Yes", "No", "Later"],
        createdAt: 2,
      },
    ]);
  });
});

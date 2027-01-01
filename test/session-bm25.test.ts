import { expect, test } from "bun:test";
import { searchSessionSteps } from "../src/db";
import { SESSION_RULES_VERSION } from "../src/runner-transcripts";
import { tempStore } from "./pglite";
import { insertWorkItemSteps } from "./pglite-fixtures";

test("BM25 uses the visible, filtered corpus and scores each query term once", async () => {
  const { db, close } = await tempStore();
  const scope = { workspaceId: "ws", repository: "acme/app" };
  const rulesVersion = SESSION_RULES_VERSION;
  try {
    await db.transaction(function* (q) {
      for (const [itemId, bodies] of [
        ["history", ["beta", "alpha", "alpha", "alpha", "alpha"]],
        ["private", Array<string>(10).fill("beta")],
        ["current", Array<string>(10).fill("beta")],
        ["stale", Array<string>(10).fill("beta")],
        ["length", ["retry_ms", "retry_ms retry_ms", "retry_ms once", "retry_ms once upon a time"]],
      ] as const) {
        yield* insertWorkItemSteps(q, itemId);
        yield* q.exec(
          q.orm.insert(q.t.sessionIndex).values({
            ...scope,
            itemId,
            state: "done",
            revision: 1,
            at: 1,
            rulesVersion: itemId === "stale" ? rulesVersion - 1 : rulesVersion,
          }),
        );
        yield* q.exec(
          q.orm.insert(q.t.sessionPassage).values(
            bodies.map((body, seq) => ({
              ...scope,
              itemId,
              body,
              seq,
              at: seq,
              id: itemId + seq,
              kind: "person" as const,
              paths: [seq < 2 ? "a.ts" : "b.ts"],
            })),
          ),
        );
      }
    });
    const find = async (words: string, path?: string) => {
      const rows = await db.run((q) =>
        searchSessionSteps(q, {
          ...scope,
          rulesVersion,
          words,
          path,
          offset: 0,
          userId: "user",
          clientId: "client",
          item: { id: "current", sessionKey: null },
          visible: ["item:history", "item:current", "item:stale", "item:length"],
        }),
      );
      return rows.map((row) => row.text);
    };
    expect(await find("why ALPHA or beta?")).toEqual(["beta", ...Array<string>(4).fill("alpha")]);
    expect(await find("beta beta alpha", "a.ts")).toEqual(["alpha", "beta"]);
    expect(await find("! & | ( ) :*")).toEqual([]);
    expect(await find("retry_ms")).toEqual([
      "retry_ms retry_ms",
      "retry_ms",
      "retry_ms once",
      "retry_ms once upon a time",
    ]);
  } finally {
    await close();
  }
});

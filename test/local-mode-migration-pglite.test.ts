import { expect, test } from "bun:test";
import { sqlRows, sqlRun, tempStore } from "./pglite";

test("the database keeps one mode and refuses the way back", async () => {
  const { db, close } = await tempStore();
  try {
    await sqlRun(db, "INSERT INTO workspace_mode (mode) VALUES ('local')");
    const stored = () => sqlRows<{ mode: string }>(db, "SELECT mode FROM workspace_mode");
    const refused = async (statement: string) => {
      const kept = await stored();
      expect(
        await sqlRun(db, statement).then(
          () => "ran",
          () => "refused",
        ),
      ).toBe("refused");
      expect(await stored()).toEqual(kept);
    };
    await refused("INSERT INTO workspace_mode (mode) VALUES ('connected')");
    await refused("INSERT INTO workspace_mode (id, mode) VALUES (2, 'connected')");
    await refused("UPDATE workspace_mode SET id = 2");
    await refused("UPDATE workspace_mode SET mode = 'open'");
    await refused("DELETE FROM workspace_mode");
    await sqlRun(db, "UPDATE workspace_mode SET mode = 'connected'");
    expect(await stored()).toEqual([{ mode: "connected" }]);
    await refused("UPDATE workspace_mode SET mode = 'local'");
    await refused("DELETE FROM workspace_mode");
  } finally {
    await close();
  }
});

test("only one person can be the owner without an outside sign-in", async () => {
  const { db, close } = await tempStore();
  const add = (id: string, owner: number) =>
    sqlRun(
      db,
      "INSERT INTO workspace_user (id, name, email, local_owner) VALUES (?, 'P', 'p', ?)",
      [id, owner],
    ).then(
      () => "added",
      () => "refused",
    );
  try {
    expect(await add("nobody", 0)).toBe("refused");
    expect(await add("owner", 1)).toBe("added");
    expect(await add("second", 1)).toBe("refused");
    expect(await add("odd", 2)).toBe("refused");
  } finally {
    await close();
  }
});

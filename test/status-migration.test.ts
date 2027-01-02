import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PG_MIGRATIONS_FOLDER } from "../src/db";
import { tempHome } from "./helpers";

test("an update drops only the waiting events that a status replaces, and sent ones stay", async () => {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const file = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex(({ tag }) => tag === "0266_status_places");
  expect(at).toBeGreaterThan(0);
  const upTo = (end: number) =>
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  const client = new PGlite({ extensions: { citext } });
  try {
    const pg = drizzle({ client });
    upTo(at);
    await migrate(pg, { migrationsFolder: folder });
    const kinds = ["thought", "plan", "waiting_on_person", "summary", "question_opened"];
    for (const [index, kind] of kinds.entries())
      await client.exec(
        `INSERT INTO session_mirror_event
           (event_id, provider, session_id, item_id, issue_external_id, issue_key, kind, payload, occurred_at, delivered_at, outcome)
         VALUES ('sent-${index}', 'p', 's', 'i', 'x', 'X-1', '${kind}', '{"body":"Hello"}', 1, 2, 'delivered'),
                ('waits-${index}', 'p', 's', 'i', 'x', 'X-1', '${kind}', '{"body":"Hello"}', 1, NULL, NULL)`,
      );
    const read = async () =>
      (await client.query<{ event_id: string }>("SELECT * FROM session_mirror_event ORDER BY id"))
        .rows;
    const before = await read();
    upTo(at + 1);
    await migrate(pg, { migrationsFolder: folder });
    const dropped = ["waits-1", "waits-2", "waits-3"];
    expect(await read()).toEqual(before.filter((row) => !dropped.includes(row.event_id)));
  } finally {
    await client.close();
  }
});

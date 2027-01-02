import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PG_MIGRATIONS_FOLDER } from "../src/db";
import { tempHome } from "./helpers";

test("an update keeps an open Closeout question and gives it no cause", async () => {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const file = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex(({ tag }) => tag.endsWith("_closeout_help_cause"));
  expect(at).toBeGreaterThan(0);
  const upTo = (end: number) =>
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  const client = new PGlite({ extensions: { citext } });
  try {
    const pg = drizzle({ client });
    upTo(at);
    await migrate(pg, { migrationsFolder: folder });
    await client.exec("SET session_replication_role = replica");
    const summary = "Agent preparation failed after 3 retries.";
    await client.exec(
      `INSERT INTO question (id, session_id, item_id, body, status, created_at, reason)
         VALUES ('q', 's', 'ENG-1', '${summary}', 'open', 1, 'needs_guidance');
       INSERT INTO closeout_recovery
         (question_id, task_id, item_id, base, head, policy_digest, failed_checks, retry_baseline, summary)
         VALUES ('q', 't', 'ENG-1', '', 'aaaa', '', '[]', '[]', '${summary}')`,
    );
    const read = async () =>
      (
        await client.query(
          "SELECT r.*, q.status FROM closeout_recovery r JOIN question q ON q.id = r.question_id",
        )
      ).rows;
    const [before] = await read();
    upTo(at + 1);
    await migrate(pg, { migrationsFolder: folder });
    expect(await read()).toEqual([{ ...(before as object), cause: null, cause_commit: null }]);
    const save = (set: string) => client.exec(`UPDATE closeout_recovery SET ${set}`);
    await save("cause = 'branch_rewritten', cause_commit = 'bbbb'");
    await expect(save("cause_commit = NULL")).rejects.toThrow();
    await expect(save("cause = 'Zzyzx', cause_commit = NULL")).rejects.toThrow();
    await expect(save("cause = NULL")).rejects.toThrow();
  } finally {
    await client.close();
  }
});

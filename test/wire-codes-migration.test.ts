import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PG_MIGRATIONS_FOLDER } from "../src/db";
import { tempHome } from "./helpers";

test("questions and executions from before the codes keep everything and have no code", async () => {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const file = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex(({ tag }) => tag.endsWith("_wire_codes"));
  expect(at).toBeGreaterThan(0);
  const upTo = (end: number) =>
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  const client = new PGlite({ extensions: { citext } });
  try {
    const pg = drizzle({ client });
    upTo(at);
    await migrate(pg, { migrationsFolder: folder });
    /* Why: Foreign keys are off, so the test adds only the rows it is about. */
    await client.exec("SET session_replication_role = replica");
    await client.exec(
      `INSERT INTO question (id, item_id, session_id, kind, body, reason, status, answer, created_at)
       VALUES ('q', 'i', 's', 'clarification', 'Keep them?', 'foreign-commits', 'answered', 'Keep', 1)`,
    );
    await client.exec(
      `INSERT INTO execution (id, workspace_id, kind, key, number, input, changes, limit_ms, state, reason, created_at, ended_at)
       VALUES ('e', 'w', 'stage', 'k', 1, '{}', false, 1, 'failed', 'The scanner was not run.', 1, 2)`,
    );
    const rows = async () => ({
      question: (await client.query<object>("SELECT * FROM question")).rows,
      execution: (await client.query<object>("SELECT * FROM execution")).rows,
    });
    const before = await rows();
    upTo(at + 1);
    await migrate(pg, { migrationsFolder: folder });
    expect(await rows()).toEqual({
      question: [{ ...before.question[0], commits: null }],
      execution: [{ ...before.execution[0], reason_code: null }],
    });
  } finally {
    await client.close();
  }
}, 60_000);

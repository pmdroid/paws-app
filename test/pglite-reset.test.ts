import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { rows, sqlRows, tempStore } from "./pglite";

async function scalar(db: Awaited<ReturnType<typeof tempStore>>["db"], text: string) {
  const [row] = await rows<Record<string, unknown>>(db, sql.raw(text));
  return Object.values(row!)[0];
}

test("a reused store drops the rows, extra objects and session changes a test left", async () => {
  const first = await tempStore();
  try {
    await sqlRows(
      first.db,
      `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, title, state, branch_name, position, created_at) VALUES ('left','d','i','left','left','queued','paws/left',0,0)`,
    );
    await sqlRows(first.db, "SELECT nextval('job_activation_seq')");
    await sqlRows(first.db, "SET session_replication_role = replica");
    await sqlRows(first.db, "CREATE TABLE left_table (id serial PRIMARY KEY)");
    await sqlRows(first.db, "CREATE VIEW left_view AS SELECT * FROM left_table");
    await sqlRows(
      first.db,
      "CREATE FUNCTION left_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
    );
    await sqlRows(
      first.db,
      "CREATE TRIGGER left_trigger BEFORE INSERT ON work_item FOR EACH ROW EXECUTE FUNCTION left_trigger()",
    );
  } finally {
    await first.close();
  }
  const second = await tempStore();
  try {
    expect(await second.db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toEqual([]);
    expect(String(await scalar(second.db, "SELECT nextval('job_activation_seq')"))).toBe("1");
    expect(await scalar(second.db, "SHOW session_replication_role")).toBe("origin");
    expect(
      await scalar(
        second.db,
        "SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname IN ('left_table', 'left_view')",
      ),
    ).toBe(0);
    expect(
      await scalar(
        second.db,
        "SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'left_trigger'",
      ),
    ).toBe(0);
    expect(
      await scalar(second.db, "SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal"),
    ).toBe(0);
  } finally {
    await second.close();
  }
});

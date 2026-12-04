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
      await scalar(
        second.db,
        "SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'left_trigger'",
      ),
    ).toBe(0);
    // The migrations' own triggers and functions still fire for the next test.
    expect(
      await scalar(
        second.db,
        "SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('job_ready_notifies', 'inbox_ready_notifies', 'runner_event_notifies', 'runner_result_notifies', 'runner_setup_hold_ends', 'runner_setup_resume_ends')",
      ),
    ).toBe(6);
    expect(
      await scalar(
        second.db,
        "SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname IN ('job_ready_notify', 'inbox_ready_notify', 'runner_run_notify', 'runner_setup_hold_end', 'runner_setup_resume_end')",
      ),
    ).toBe(5);
  } finally {
    await second.close();
  }
});

test("a reused store whose schema table a test dropped comes back from the template", async () => {
  const first = await tempStore();
  try {
    await sqlRows(first.db, "DROP TABLE closeout_step CASCADE");
    expect(await scalar(first.db, "SELECT to_regclass('public.closeout_step')::text")).toBe(null);
  } finally {
    await first.close();
  }
  const second = await tempStore();
  try {
    expect(await scalar(second.db, "SELECT to_regclass('public.closeout_step')::text")).toBe(
      "closeout_step",
    );
    await sqlRows(
      second.db,
      `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, title, state, branch_name, position, created_at) VALUES ('after','d','i','after','after','queued','paws/after',0,0)`,
    );
    expect(await scalar(second.db, "SELECT count(*)::int FROM work_item WHERE id = 'after'")).toBe(
      1,
    );
  } finally {
    await second.close();
  }
});

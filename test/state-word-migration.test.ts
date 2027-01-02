import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { afterEach, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PG_MIGRATIONS_FOLDER } from "../src/db";
import { schemaTables } from "./fixtures/state-columns";
import { tempHome } from "./helpers";

const MIGRATION = "0263_state_word_checks";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/* Why: The database as it was right before the migration. Foreign keys and triggers are off, so a test adds only the rows it is about. */
async function before() {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const file = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex(({ tag }) => tag === MIGRATION);
  expect(at).toBeGreaterThan(0);
  const upTo = (end: number) =>
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  upTo(at);
  const client = new PGlite({ extensions: { citext } });
  closers.push(() => client.close());
  const pg = drizzle({ client });
  await migrate(pg, { migrationsFolder: folder });
  upTo(at + 1);
  await client.exec("SET session_replication_role = replica");
  const read = async <Row>(query: string) => (await client.query<Row>(query)).rows;
  return {
    read,
    exec: (statement: string) => client.exec(statement),
    update: () => migrate(pg, { migrationsFolder: folder }),
    checks: () =>
      read(
        `SELECT conrelid::regclass::text AS tab, conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE contype = 'c' ORDER BY 1, 2`,
      ),
    applied: () => read("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id"),
  };
}

const failure = async (run: Promise<unknown>): Promise<string> => {
  const error = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : `no error: ${String(error)}`;
};

const question = (id: string, kind: string, status: string, cancelledAt: string) =>
  `INSERT INTO question (id, item_id, session_id, kind, body, reason, status, created_at, cancelled_at)
   VALUES ('${id}', 'i', 's-${id}', '${kind}', 'Is this right?', 'why', '${status}', 1, ${cancelledAt})`;

test("words of an older Paws are cleaned up, and the other rows stay", async () => {
  const db = await before();
  const health = (kind: string, scopeId: string, state: string) =>
    `INSERT INTO agent_account_health (kind, scope, scope_id, workspace_id, agent, state, source, source_id, observed_at, updated_at)
     VALUES ('${kind}', 'account', '${scopeId}', 'w', 'claude', '${state}', 'result', 's', 1, 1)`;
  const agent = (version: string, status: string) =>
    `INSERT INTO runner_agent (runner_id, agent, version, status, reported_at) VALUES ('r', 'claude', '${version}', '${status}', 1)`;
  for (const statement of [
    health("subscription", "old-kind", "ok"),
    health("quota", "old-state", "mismatched"),
    health("quota", "good", "low"),
    agent("1", "previous"),
    agent("2", "waiting"),
    agent("3", "current"),
    `INSERT INTO outbox (target, op, idempotency_key, payload, created_at, delivery_kind, status)
     VALUES ('linear', 'status', 'k1', '{}', 1, 'status', 'sent'), ('linear', 'status', 'k2', '{}', 1, 'stop', 'sent')`,
    question("answered", "plan-approval", "answered", "NULL"),
    question("cancelled", "runner-repository", "open", "2"),
    question("good", "clarification", "open", "NULL"),
    `INSERT INTO plugin_package (package, version, kind, plugin_id, manifest, integrity, sha256, code, installed_by, installed_at)
     VALUES ('@acme/source', '1', 'event-source', 'acme', '{}', 'x', 'x', '', 'u', 1)`,
  ])
    await db.exec(statement);
  const questions = "SELECT id, kind, body, reason, status, cancelled_at FROM question ORDER BY id";
  const asked = await db.read<{ id: string }>(questions);

  await db.update();

  expect(await db.read("SELECT scope_id, state FROM agent_account_health")).toEqual([
    { scope_id: "good", state: "low" },
  ]);
  expect(await db.read("SELECT version, status FROM runner_agent")).toEqual([
    { version: "3", status: "current" },
  ]);
  expect(
    await db.read("SELECT idempotency_key, delivery_kind FROM outbox ORDER BY idempotency_key"),
  ).toEqual([
    { idempotency_key: "k1", delivery_kind: "ordered" },
    { idempotency_key: "k2", delivery_kind: "stop" },
  ]);
  expect(await db.read<unknown>(questions)).toEqual(
    asked.map((row) => (row.id === "good" ? row : { ...row, kind: "repository" })),
  );
  expect(await db.read("SELECT kind FROM plugin_package")).toEqual([{ kind: "event-source" }]);
});

test("an open question of an older Paws stops the update", async () => {
  const db = await before();
  await db.exec(question("open", "plan-approval", "open", "NULL"));
  expect(await failure(db.update())).toBe(
    "This update needs rows that hold only known words:\nquestion.kind has 1 rows with 'plan-approval'",
  );
});

test("unknown words stop the update, which names all of them and changes nothing", async () => {
  const db = await before();
  await db.exec(question("open", "guess", "open", "NULL"));
  await db.exec(question("old", "plan-approval", "answered", "NULL"));
  await db.exec(
    `INSERT INTO plugin_package (package, version, kind, plugin_id, manifest, integrity, sha256, code, installed_by, installed_at)
     VALUES ('@acme/a', '1', 'gadget', 'a', '{}', 'x', 'x', '', 'u', 1), ('@acme/b', '1', 'gadget', 'b', '{}', 'x', 'x', '', 'u', 1)`,
  );
  const held = async () => ({
    questions: await db.read("SELECT * FROM question ORDER BY id"),
    packages: await db.read("SELECT * FROM plugin_package ORDER BY package"),
    checks: await db.checks(),
    applied: await db.applied(),
  });
  const was = await held();
  const message = await failure(db.update());
  expect(message).toContain("question.kind has 1 rows with 'guess'");
  expect(message).toContain("plugin_package.kind has 2 rows with 'gadget'");
  expect(message).not.toContain("plan-approval");
  expect(await held()).toEqual(was);
});

test("a column that may be empty stays empty", async () => {
  const db = await before();
  /* Why: The schema is today's, and a later migration can bring tables and columns that this one doesn't know. */
  const there = new Set(
    (
      await db.read<{ place: string }>(
        "SELECT table_name || '.' || column_name AS place FROM information_schema.columns WHERE table_schema = 'public'",
      )
    ).map((row) => row.place),
  );
  const tables = schemaTables
    .map((table) => getTableConfig(table))
    .map(({ name, columns }) => ({
      name,
      columns: columns.filter((column) => there.has(`${name}.${column.name}`)),
    }))
    .filter(({ columns }) => columns.some((column) => column.enumValues && !column.notNull));
  expect(tables.length).toBeGreaterThan(10);
  const fill = { boolean: "false", jsonb: "'{}'", bytea: "''", ARRAY: "'{}'", text: "'x'" };
  for (const { name, columns } of tables) {
    /* Why: Only the lists of the migration are under test. The other rules of a table would need a
     * full row. The migration itself replaces outbox_check_4, so that one stays. */
    for (const { conname } of await db.read<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = '"${name}"'::regclass
       AND conname <> 'outbox_check_4'`,
    ))
      await db.exec(`ALTER TABLE "${name}" DROP CONSTRAINT "${conname}"`);
    const words = new Map(columns.map((column) => [column.name, column.enumValues?.[0]]));
    const needed = await db.read<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = '${name}' AND is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO' AND is_generated = 'NEVER'`,
    );
    const values = needed.map(({ column_name, data_type }) => {
      const word = words.get(column_name);
      return word ? `'${word}'` : ((fill as Record<string, string>)[data_type] ?? "1");
    });
    await db.exec(
      `INSERT INTO "${name}" (${needed.map(({ column_name }) => `"${column_name}"`).join(", ")}) VALUES (${values.join(", ")})`,
    );
  }
  await db.update();
  for (const { name, columns } of tables) {
    const [row] = await db.read<Record<string, unknown>>(`SELECT * FROM "${name}"`);
    for (const column of columns)
      if (column.enumValues && !column.notNull && !column.hasDefault)
        expect([name, column.name, row![column.name]]).toEqual([name, column.name, null]);
  }
});

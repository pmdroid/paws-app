import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { parse } from "yaml";
import { Definition } from "../src/workflows/definition";
import { flowFile, issueWorld } from "./issue-flow-world";
import { beginStoresWith } from "./pglite";

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/* Why: Every workspace that a test makes gets the shipped flow as a file, so the tests need no change. */
beginStoresWith(async (db) => {
  const text = flowFile("default");
  const definition = quoted(JSON.stringify(Definition.parse(parse(text))));
  const body = `BEGIN
    INSERT INTO workflow_source (workspace_id, repository, commit)
      VALUES (NEW.id, 'acme/configuration', 'c1');
    INSERT INTO workflow_file
        (workspace_id, workflow, path, object, text, definition, good_object, commit, created_at)
      VALUES (NEW.id, 'default', '.paws/workflows/default.yaml', 'o1', ${quoted(text)},
        ${definition}, 'o1', 'c1', 1);
    RETURN NEW;
  END`;
  await db.orm.execute(
    sql.raw(`CREATE FUNCTION default_flow() RETURNS trigger LANGUAGE plpgsql AS ${quoted(body)}`),
  );
  await db.orm.execute(
    sql`CREATE TRIGGER default_flow AFTER INSERT ON workspace FOR EACH ROW EXECUTE FUNCTION default_flow()`,
  );
});

test("these stores really begin with default.yaml", async () => {
  const world = await issueWorld(null);
  try {
    expect(await world.hand("A-1")).toEqual({ kind: "started" });
    expect(await world.runOf("A-1")).toMatchObject({ workflow: "default", why: "default" });
  } finally {
    await world.end();
  }
});

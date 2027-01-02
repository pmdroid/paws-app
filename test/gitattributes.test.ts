import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createGitRemote } from "./git-remote";

test("git diff hides migration snapshots and shows the journal and the SQL", () => {
  const folder = "src/db/drizzle-pg";
  const files = (word: string) => ({
    [`${folder}/meta/0001_snapshot.json`]: `{ "snapshot": "${word}" }\n`,
    [`${folder}/meta/_journal.json`]: `{ "journal": "${word}" }\n`,
    [`${folder}/0001_change.sql`]: `SELECT '${word}';\n`,
  });
  const attributes = readFileSync(new URL("../.gitattributes", import.meta.url), "utf8");
  const remote = createGitRemote({ ".gitattributes": attributes, ...files("old") });
  try {
    const head = remote.commit(files("new"));
    const diff = remote.run(["diff", remote.start, head]);
    const snapshot = `${folder}/meta/0001_snapshot.json`;
    expect(diff).toContain(`Binary files a/${snapshot} and b/${snapshot} differ`);
    expect(diff).not.toContain('"snapshot"');
    expect(diff).toContain('-{ "journal": "old" }\n+{ "journal": "new" }');
    expect(diff).toContain("-SELECT 'old';\n+SELECT 'new';");
  } finally {
    remote.remove();
  }
});

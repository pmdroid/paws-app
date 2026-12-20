import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  moveCredentialGrants,
  readScopedCredentialSteps,
  removeScopedCredentialSteps,
  scopedCredentialsSteps,
  writeSecretFile,
} from "../src/credentials";
import { readStoredToken, writeStoredToken } from "../src/linear";
import { tempStore } from "./pglite";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function seal(dir: string, context: string, value: string) {
  writeSecretFile(join(dir, context), value);
  return readFileSync(join(dir, context), "utf8");
}

async function setup() {
  const handle = await tempStore();
  const dir = mkdtempSync(join(tmpdir(), "paws-grants-"));
  cleanup.push(() => handle.close());
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = (kind: "linear" | "slack", workspace: string, value: string, context?: string) =>
    handle.db.run((q) =>
      q.exec(
        q.orm.insert(q.t.credential).values({
          kind,
          workspace,
          updatedAt: 1234,
          ciphertext: seal(dir, context ?? `credential:${kind}:${workspace}`, value),
        }),
      ),
    );
  const rows = () => handle.db.run((q) => q.all(q.orm.select().from(q.t.credential)));
  return { db: handle.db, dir, legacy, rows };
}

const linear = {
  ...{ accessToken: "marker-linear", refreshToken: "marker-refresh", expiresAtMs: 9 },
  ...{ scope: null, actor: "app" as const },
};

test("startup moves Linear grants and leaves retired Slack ciphertext untouched", async () => {
  const { db, dir, legacy, rows } = await setup();
  await legacy("linear", "installation", JSON.stringify(linear));
  await legacy("slack", "W1", JSON.stringify({ accessToken: "marker-slack", teamId: "T1" }));
  await legacy("slack", "team:T1", "W1");

  const before = await rows();
  expect(await moveCredentialGrants(db, dir)).toBe(1);
  expect(await readStoredToken(db, dir)).toMatchObject(linear);
  const names = await db.run((q) => q.all(q.orm.select().from(q.t.secret)));
  expect(names.map((row) => row.name)).toEqual(["oauth-linear-installation"]);
  expect(JSON.stringify(names)).not.toContain("marker-");
  const after = await rows();
  expect(after.filter((row) => row.kind === "slack")).toEqual(
    before.filter((row) => row.kind === "slack"),
  );
  expect(after.find((row) => row.kind === "linear")?.ciphertext).toBe("");
  expect(await moveCredentialGrants(db, dir)).toBe(0);
});

test("a grant whose move fails stays in credential and is still read, written and removed", async () => {
  const { db, dir, legacy, rows } = await setup();
  await legacy("linear", "installation", JSON.stringify(linear));
  await legacy("slack", "W1", JSON.stringify({ accessToken: "marker-slack", teamId: "T1" }));
  const failing = new Proxy(db, {
    get: (target, key) =>
      key === "transaction"
        ? () => Promise.reject(new Error("synthetic"))
        : Reflect.get(target, key),
  });

  expect(await moveCredentialGrants(failing, dir)).toBe(0);
  expect(await readStoredToken(db, dir)).toMatchObject(linear);
  const slack = { kind: "slack" as const, workspace: "W1" };
  const held = await db.run((q) => readScopedCredentialSteps(q, dir, slack));
  expect(held).toMatchObject({ version: 0, updatedAt: 1234 });
  expect(await db.run((q) => scopedCredentialsSteps(q, dir, "slack"))).toEqual([held!]);

  expect(await writeStoredToken(db, dir, { ...linear, accessToken: "marker-next" })).toBe(true);
  expect(await readStoredToken(db, dir)).toMatchObject({ accessToken: "marker-next" });
  expect(await db.run((q) => removeScopedCredentialSteps(q, slack, 0))).toBe(true);
  expect(await db.run((q) => readScopedCredentialSteps(q, dir, slack))).toBeNull();
  expect((await rows()).map((row) => row.ciphertext)).toEqual(["", ""]);
});

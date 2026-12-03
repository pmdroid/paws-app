import { afterAll, describe, expect, test } from "bun:test";
import { openPostgres } from "./postgres";
import { serverPostgres } from "../../test/pglite";

const base = process.env.PAWS_TEST_DATABASE_URL;
const opened: Awaited<ReturnType<typeof serverPostgres>>[] = [];

afterAll(async () => {
  for (const server of opened) await server.close();
});

describe.skipIf(!base)("Paws' Postgres connections", () => {
  test("run with JIT off, so short queries never pay for compilation", async () => {
    const server = await serverPostgres(base!);
    opened.push(server);
    const db = openPostgres(server.url);
    try {
      const rows = (await db.$client.unsafe("SHOW jit")) as { jit: string }[];
      expect(rows[0]?.jit).toBe("off");
    } finally {
      await db.$client.close();
    }
  });
});

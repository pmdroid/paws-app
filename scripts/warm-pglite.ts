import { migratedServerTemplate, pgliteDb } from "../test/pglite";

const server = process.env.PAWS_TEST_DATABASE_URL;
if (server) {
  await migratedServerTemplate(server);
} else {
  const db = await pgliteDb();
  await db.$client.close();
}

import { pgliteDb } from "../test/pglite";

const db = await pgliteDb();
await db.$client.close();

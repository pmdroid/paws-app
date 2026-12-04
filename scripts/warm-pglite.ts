import { pgliteDb } from "../test/pglite";

// Build the migrated PGlite template and its dump once, before --parallel workers start.
const db = await pgliteDb();
await db.$client.close();

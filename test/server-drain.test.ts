import { expect, test } from "bun:test";
import { databaseProbeSteps } from "../src/db";
import { startPaws } from "../src/index";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import { startServer } from "../src/server";

test("HTTP shutdown drains an accepted artifact read before SQLite closes", async () => {
  const { db, close } = await tempStore();
  await sqlRun(db, "CREATE TABLE drain_proof(value TEXT)");
  await sqlRun(db, "INSERT INTO drain_proof VALUES('complete')");
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let readCompleted = false;
  let error: string | null = null;
  let closed = false;
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    db,
    webhooks: false,
    readLinearArtifact: async () => {
      entered.resolve();
      await gate.promise;
      try {
        readCompleted =
          (await sqlRows<{ value: string }>(db, "SELECT value FROM drain_proof"))[0]?.value ===
          "complete";
      } catch (caught) {
        error = String(caught);
      } finally {
        completed.resolve();
      }
      return { bytes: new Uint8Array([1]), mimeType: "image/png", displayName: "Proof.png" };
    },
  });
  const request = fetch(
    `http://127.0.0.1:${server.port}/api/linear/artifacts/bac3f259-220f-4671-a193-42c764c92f23`,
  ).catch(() => null);
  try {
    await entered.promise;
    let stopped = false;
    const stopping = Promise.resolve(server.stop(true)).then(async () => {
      await close();
      closed = true;
      stopped = true;
    });
    await Bun.sleep(10);
    const waited = !stopped;
    gate.resolve();
    await Promise.all([stopping, completed.promise, request]);
    expect({ waited, readCompleted, error }).toEqual({
      waited: true,
      readCompleted: true,
      error: null,
    });
  } finally {
    gate.resolve();
    await server.stop(true);
    await request;
    if (!closed) await close();
  }
});

test("Paws shutdown joins an accepted HTTP operation before closing SQLite", async () => {
  const home = await migratedHome();
  await withHomeStore(home, (db) => installPackagedPlugin(db, "opentelemetry"));
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => {
      entered.resolve();
      await gate.promise;
      return new Response();
    },
  });
  const paws = await startPaws(localEnv(home));
  let request: Promise<Response | null> | undefined;
  try {
    const local = await openLocalPaws(paws.server);
    request = local
      .request("/api/settings/telemetry/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: `http://127.0.0.1:${collector.port}` }),
      })
      .catch(() => null);
    await entered.promise;
    let stopped = false;
    const stopping = paws.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(10);
    let databaseOpen = false;
    try {
      await paws.store.run(databaseProbeSteps);
      databaseOpen = true;
    } catch {}
    const waited = !stopped;
    gate.resolve();
    await Promise.all([stopping, request]);
    expect({ waited, databaseOpen }).toEqual({ waited: true, databaseOpen: true });
    await expect(paws.store.run(databaseProbeSteps)).rejects.toThrow();
  } finally {
    gate.resolve();
    await paws.stop();
    await request;
    await collector.stop(true);
  }
});

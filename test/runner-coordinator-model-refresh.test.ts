import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeRunnerCoordinator, openRunnerCoordinator } from "../src/runner-coordinator";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function localhostTls(root: string) {
  const key = join(root, "server.key");
  const cert = join(root, "server.pem");
  const openssl = Bun.spawn(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-sha256",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    {
      env: { PATH: "/usr/bin:/bin", HOME: root },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  expect(await openssl.exited).toBe(0);
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

test("a model refresh tick is skipped while the previous pass is still running", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-coordinator-models-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = await tempStore();
  cleanups.push(() => store.close());
  const identity = join(root, "identity");
  await initializeRunnerCoordinator(identity);
  const intervals = spyOn(globalThis, "setInterval");
  cleanups.push(() => intervals.mockRestore());
  const errors: unknown[] = [];
  const coordinator = await openRunnerCoordinator({
    db: store.db,
    eventKey: Buffer.alloc(32, 7),
    root: identity,
    tls: await localhostTls(root),
    port: 0,
    discoverModels: true,
    onError: (error) => errors.push(error),
  });
  cleanups.push(() => coordinator.stop());
  const modelTicks = intervals.mock.calls.filter(([, delay]) => delay === 15_000);
  expect(modelTicks).toHaveLength(1);
  const tick = modelTicks[0]![0] as () => void;
  let finish = () => {};
  const refresh = spyOn(coordinator.models, "refresh").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  cleanups.push(() => refresh.mockRestore());
  await waitFor(
    () => {
      tick();
      return refresh.mock.calls.length > 0;
    },
    { what: "the first model refresh pass to start" },
  );
  tick();
  tick();
  expect(refresh).toHaveBeenCalledTimes(1);
  finish();
  await waitFor(
    () => {
      tick();
      return refresh.mock.calls.length > 1;
    },
    { what: "the next model refresh pass after the first finished" },
  );
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(errors).toEqual([]);
});

import { expect, test } from "bun:test";
import type { Db } from "../src/db";
import { createRunnerControl, createRunnerHttp } from "../src/runner-control";
import type { RunnerAuthority } from "../src/runner-identity";
import { RunnerWorkFencedError, runnerFailureStatus } from "../src/runner-work";

const shutdown = Object.assign(new Error("terminating connection due to administrator command"), {
  code: "ERR_POSTGRES_SERVER_ERROR",
  errno: "57P01",
});
const wrapped = new Error("Failed query", { cause: new Error("Read failed", { cause: shutdown }) });

test("returns 503 for Postgres shutdown, connection failures and wrapped errors", () => {
  expect(runnerFailureStatus(shutdown)).toBe(503);
  expect(runnerFailureStatus(wrapped)).toBe(503);
  expect(runnerFailureStatus(Object.assign(new Error(), { code: "08006" }))).toBe(503);
  expect(
    runnerFailureStatus(Object.assign(new Error(), { code: "ERR_POSTGRES_CONNECTION_CLOSED" })),
  ).toBe(503);
});

test("keeps refusal and fencing statuses", () => {
  expect(runnerFailureStatus(new Error("Access denied"))).toBe(403);
  expect(runnerFailureStatus(new RunnerWorkFencedError())).toBe(409);
  expect(runnerFailureStatus(Object.assign(new Error("Unique violation"), { code: "23505" }))).toBe(
    403,
  );
});

test("certificate renewal returns 503 when its authorization read fails", async () => {
  const store = { run: () => Promise.reject(wrapped) } satisfies Pick<Db, "run">;
  const control = createRunnerControl({
    store: store as unknown as Db,
    authority: {} as RunnerAuthority,
    disconnect() {},
    serverVersion: null,
  });
  const response = await createRunnerHttp(control).runner(
    new Request("https://paws.test/v1/certificate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"csr":"fixture"}',
    }),
    { fingerprint: "fixture", serial: "fixture", notAfter: 100 },
  );
  expect(response?.status).toBe(503);
});

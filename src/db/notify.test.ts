import { expect, test } from "bun:test";
import { waitFor } from "../../test/wait-for";
import type { Db } from "./db";
import { listenForNotify } from "./notify";

test("a LISTEN that fails at startup is retried until it subscribes", async () => {
  const calls: string[] = [];
  const listen = async (channel: string) => {
    calls.push(`listen ${channel}`);
    if (calls.length === 1) throw new Error("connection refused");
    return async () => {
      calls.push(`unlisten ${channel}`);
    };
  };
  const store = { orm: { $client: { listen } } } as unknown as Db;
  let wakes = 0;
  let subscribed = false;
  const stop = listenForNotify(
    store,
    "paws_job_ready",
    () => (wakes += 1),
    "test.listen",
    () => {
      subscribed = true;
    },
  );
  await waitFor(() => subscribed, { what: "the retried LISTEN", observe: () => calls });
  expect(wakes).toBe(1);
  await stop();
  expect(calls).toEqual([
    "listen paws_job_ready",
    "listen paws_job_ready",
    "unlisten paws_job_ready",
  ]);
});

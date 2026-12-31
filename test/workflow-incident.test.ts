import { bindingName } from "../src/plugin-settings";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { dying } from "./stopping-store";
import { example, report, workflowWorld, type WorkflowWorld } from "./workflow-files-world";
import { sealSecret } from "../src/credentials";
import { replaceSecretSteps } from "../src/db";

const real = globalThis.fetch;
const posts: { key: string; authorization: string }[] = [];
let answer = () => new Response("{}");
let w: WorkflowWorld;
beforeEach(async () => {
  posts.length = 0;
  answer = () => new Response("{}");
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).startsWith("https://status.example.com/")) return real(url, init);
    if (init?.method !== "POST")
      return Response.json({
        incidents: [{ id: "i", name: "Checkout down", shortlink: "https://s.example.com" }],
      });
    const headers = new Headers(init.headers);
    posts.push({
      key: headers.get("Idempotency-Key")!,
      authorization: headers.get("Authorization")!,
    });
    return answer();
  }) as typeof fetch;
  w = await workflowWorld(
    { "operations/incident": example("operations/incident") },
    { helper: { answer: () => update } },
  );
  const name = bindingName("w", "extension:incidents", "key", "incidents-key");
  await w.db.transaction((q) => replaceSecretSteps(q, name, sealSecret(w.dir, name, KEY), 0));
});
afterEach(async () => {
  globalThis.fetch = real;
  await w.close();
});

const KEY = "s3cret-of-the-status-page";
const update = { title: "Checkout", text: "We are on it." };
const incident = (severity = "high") =>
  w.start("sentry", "issue", {
    ...{ key: "s1", about: { project: "checkout" } },
    gives: { ...report, source: "Sentry", severity },
  });

test("an incident goes its own way, and nothing is posted without a person", async () => {
  await incident();
  expect((await w.drain()).steps).toMatchObject({
    ...{ check: "asking", plan: "skipped", decide: "skipped", start: "skipped" },
  });
  expect(w.asked.at(-1)!.prompt).toContain("Checkout down");
  expect(posts).toEqual([]);
  expect(await w.decide("check", "post", { ...update, text: " " })).toBe('"text" is still empty.');
  await w.decide("check", "post", update);
  expect(await w.drain()).toMatchObject({ state: "done", rows: { post: { gives: update } } });
  const { id } = await w.run();
  expect(posts).toEqual([{ key: `${id}:post`, authorization: `Bearer ${KEY}` }]);
});

test("a low one takes the other way of the same file", async () => {
  await incident("low");
  expect((await w.drain()).steps).toMatchObject({
    ...{ open: "skipped", update: "skipped", check: "skipped", post: "skipped", decide: "asking" },
  });
});

test("a lost connection while posting ends as unclear, and only a person goes on from there", async () => {
  answer = () => {
    throw new Error("The connection broke.");
  };
  await incident();
  await w.drain();
  await w.decide("check", "post", update);
  expect(await w.drain()).toMatchObject({ state: "stopped", steps: { post: "unclear" } });
  await w.drainTries();
  w.clock.advance(10 * 86_400_000);
  await w.drainTries();
  expect(posts).toHaveLength(1);

  expect(await w.retry("post", { gives: { title: 1 } })).toBe("The result doesn't fit its form.");
  expect(await w.retry("post", { gives: update }, { by: "admin" })).toBe("saved");
  expect(await w.drain()).toMatchObject({
    ...{ state: "done", rows: { post: { state: "done", by: "admin", gives: update } } },
  });
  expect(posts).toHaveLength(1);
});

test("after an unclear end, Retry posts once more", async () => {
  answer = () => new Response("", { status: 503 });
  await incident();
  await w.drain();
  await w.decide("check", "post", update);
  expect(await w.drain()).toMatchObject({
    rows: { post: { state: "unclear", reason: "The status page answered 503." } },
  });
  answer = () => new Response("{}");
  expect(await w.retry("post")).toBe("saved");
  expect((await w.drain()).state).toBe("done");
  expect(posts).toHaveLength(2);
});

test("a secret that a plugin read never stands in a result or a reason", async () => {
  answer = () => {
    throw new Error(`Bearer ${KEY} was refused`);
  };
  await incident();
  await w.drain();
  await w.decide("check", "post", update);
  await w.drain();
  answer = () => new Response("{}");
  const saved = async () => JSON.stringify([await w.run(), await w.executions(), w.journal]);
  expect((await w.look()).rows.post!.reason).toContain("was refused");
  expect(await saved()).not.toContain(KEY);
});

test("a restart while posting ends as unclear, and nobody posts it again", async () => {
  await incident();
  await w.drain();
  await w.decide("check", "post", update);
  const { db, stopNow, orStopped } = dying(w.db, 1_000);
  answer = () => {
    stopNow();
    return new Response("{}");
  };
  const weak = await w.plane("weak", db);
  expect(await orStopped(weak.drain())).toBe("stopped");
  expect((await w.look()).steps.post).toBe("running");
  await w.drainTries();
  expect(await w.look()).toMatchObject({
    rows: { post: { state: "unclear", reason: "Paws stopped while this was running." } },
  });
  expect(posts).toHaveLength(1);
});

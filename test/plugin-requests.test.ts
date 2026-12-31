import { afterEach, expect, test } from "bun:test";
import { setWorkspacePluginSwitchSteps } from "../src/db";
import { setJournalSink } from "../src/journal";
import type { SignedRequest } from "../src/plugins";
import { answerWebhook } from "../src/server/webhook-server";
import { admin, extensionSite } from "./extension-site";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function site() {
  const taken: SignedRequest[] = [];
  const opened = await extensionSite(cleanups);
  await opened.install("mail", {
    request: async (_paws, message) => {
      if (message.headers["x-signature"] !== "good") return { verified: false };
      taken.push(message);
      const text = new TextDecoder().decode(message.body);
      if (text === "bad") throw new Error("Private words.");
      return { verified: true };
    },
  });
  await opened.install("quiet", {});
  const send = async (name: string, body: string, signature = "good", workspace = "w") => {
    const path = `/webhooks/events/${workspace}/${name}`;
    const init = { method: "POST", body, headers: { "x-signature": signature } };
    const request = new Request(`https://paws.example.test${path}`, init);
    const receivers = { webhooks: () => true, eventWebhook: opened.extensions.webhook };
    return (await answerWebhook(request, path, receivers))!.status;
  };
  return { ...opened, send, taken };
}

test("a plugin takes the messages that it can verify, byte for byte", async () => {
  const { send, taken, extensions } = await site();
  expect(await send("mail", "  a letter\n")).toBe(200);
  expect(new TextDecoder().decode(taken[0]!.body)).toBe("  a letter\n");
  expect(Math.abs(Date.now() - taken[0]!.receivedAtMs)).toBeLessThan(60_000);
  expect(await send("mail", "a letter", "wrong")).toBe(401);
  expect(taken).toHaveLength(1);
  expect(["mail", "quiet", "none"].map((name) => extensions.takesRequests(name))).toEqual([
    ...[true, false, false],
  ]);
});

test("a plugin that is off, or takes no messages, answers like a wrong signature", async () => {
  const { db, send, taken } = await site();
  for (const name of ["quiet", "none"]) expect(await send(name, "a letter")).toBe(401);
  expect(await send("mail", "a letter", "good", "elsewhere")).toBe(401);
  const toggle = { id: "extension:mail", enabled: false, expectedRevision: 0 };
  await db.transaction((q) => setWorkspacePluginSwitchSteps(q, admin, toggle, 1));
  expect(await send("mail", "a letter")).toBe(401);
  expect(taken).toEqual([]);
});

test("a message that fails can come again, and none of its words reach the log", async () => {
  const lines: string[] = [];
  cleanups.push(setJournalSink((line) => void lines.push(String(line))));
  const { send, taken } = await site();
  expect(await send("mail", "bad")).toBe(503);
  expect(await send("mail", "x".repeat(1024 * 1024 + 1))).toBe(413);
  expect(taken).toHaveLength(1);
  expect(lines.join("\n")).toContain("plugin=mail");
  expect(lines.join("\n")).not.toContain("Private words");
});

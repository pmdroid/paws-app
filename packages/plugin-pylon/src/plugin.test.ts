import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core";
import { sealSecret } from "../../../src/credentials";
import {
  replaceSecretSteps,
  saveWorkflowSourceSteps,
  saveWorkflowTeamSteps,
  workflowRunHeadsSteps,
  workflowRunSteps,
} from "../../../src/db";
import { createExtensions } from "../../../src/extensions";
import type { InstalledExtension } from "../../../src/plugin-packages";
import { partsOfExtension } from "../../../src/plugin-packages/extension-parts";
import type { Event } from "../../../src/plugins/api";
import { bindingName } from "../../../src/plugin-settings";
import { createWorkflows } from "../../../src/workflows";
import { storePlugin } from "../../../test/packaged-plugin";
import { tempStore } from "../../../test/pglite";
import { rowsOf, isSeededWork, seedWork } from "../../../test/plugin-rows-fixture";
import createPlugin from "./index";

const cleanups: (() => unknown)[] = [];
/* Why: Signatures here are made for NOW, and a slow computer must not let them age. */
beforeEach(() => void setSystemTime(NOW * 1000));
afterEach(async () => {
  setSystemTime();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const PACKAGE = "@pmdroid/paws-plugin-pylon";
const NOW = Math.floor(Date.now() / 1000);
const LINK = "https://app.usepylon.com/issues?issueNumber=41";
const KEYS = { w: "an-example-signing-key", other: "another-signing-key" };
type Workspace = keyof typeof KEYS;
const ticket = (change: object = {}) => ({
  ...{ route: "checkout", id: "ticket-1", number: "41", title: "Checkout fails" },
  ...{ body: "It broke at noon.", link: LINK, ...change },
});
const file = (route: string) => `
title: Tickets about ${route}
trigger:
  - use: pylon/ticket
    with: { route: ${route} }
steps:
  decide:
    use: paws/decision
    takes: { show: trigger }
    with: { choices: { go: Start work } }
`;

/* Why: Real rows, secrets, files and runs. Only the background helper and the repository are missing. */
async function setup(files: readonly string[] = ["checkout"]) {
  const { db, close } = await tempStore();
  const dir = mkdtempSync(join(tmpdir(), "paws-pylon-"));
  cleanups.push(close, () => rmSync(dir, { recursive: true, force: true }));
  await seedWork(db);
  const extension = createPlugin();
  const { definition } = extension;
  const installed: InstalledExtension = {
    ...{ package: PACKAGE, label: "Pylon", build: "one", extension: extension as never },
  };
  const manifest = {
    ...{ package: PACKAGE, version: "0.1.0", kind: "extension", id: "pylon", sha256: "one" },
    ...{ label: "Pylon", apiVersion: definition.apiVersion, needs: definition.needs },
    ...{ settings: definition.settings, ...partsOfExtension(extension as never) },
  };
  await storePlugin(db, manifest as never, new Uint8Array(1), 1);

  /* Why: Each control plane has its own memory, and `meanwhile` runs between its save and its start. */
  const plane = (meanwhile: (event: Event) => unknown = () => undefined) => {
    const extensions = createExtensions(
      ...([db, dir, [], () => [installed], undefined, undefined] as const),
      async (owner, trigger, event) => {
        await meanwhile(event);
        return workflows.start(owner, trigger, event);
      },
    );
    const workflows = createWorkflows({
      ...{ store: db, clock: new FakeClock(Date.now()), own: extensions.own },
      readFolder: async () => ({
        ...{ ok: true, commit: "c1" },
        files: files.map((name) => ({
          ...{ path: `.paws/workflows/support/${name}.yaml`, object: name, text: file(name) },
        })),
      }),
      helper: {
        host: { store: db, secretsDir: dir },
        tools: async () => ({ definitions: [], call: async () => ({ text: "" }) }),
        openReader: () => ({ reader: {} as never, pathOf: () => "" }),
      },
      machines: {} as never,
      readMerge: async () => null,
      sourceOf: () => null,
    });
    type Sent = { to?: Workspace; key?: string; time?: number; headers?: Record<string, string> };
    const send = async (message: unknown, { to = "w", key, time = NOW, headers }: Sent = {}) => {
      const body = typeof message === "string" ? message : JSON.stringify(message);
      const signature = createHmac("sha256", key ?? KEYS[to]).update(`${time}.${body}`);
      const request = new Request(`https://paws.example.test/webhooks/events/${to}/pylon`, {
        ...{ method: "POST", body },
        headers: headers ?? {
          "x-pylon-timestamp": String(time),
          "x-pylon-signature-v2": signature.digest("hex"),
        },
      });
      const answer = await extensions.webhook(to, "pylon", request);
      const text = await answer.text();
      return { status: answer.status, error: text ? JSON.parse(text).error : undefined };
    };
    return { send, read: workflows.read };
  };

  for (const id of ["w", "other"] as const) {
    const name = bindingName(id, "extension:pylon", "signing-key", "pylon-webhook-secret");
    await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, KEYS[id]), 0));
    await db.transaction(function* (q) {
      yield* saveWorkflowSourceSteps(q, id, "acme/config");
      yield* saveWorkflowTeamSteps(q, id, { name: "support", people: ["admin"], repositories: [] });
    });
  }
  const one = plane();
  await one.read();
  const runs = async (workspaceId: Workspace = "w") => {
    const heads = await db.run((q) =>
      workflowRunHeadsSteps(q, { workspaceId, teams: null, limit: 100 }),
    );
    const all = await Promise.all(heads.map(({ id }) => db.run((q) => workflowRunSteps(q, id))));
    return all
      .filter((run) => !isSeededWork(run!.itemId))
      .map((run) => ({
        ...{ id: run!.id, workflow: run!.workflow, subject: run!.subject, closed: run!.closed },
        input: run!.input as Record<string, string>,
      }));
  };
  const open = async () => (await runs()).filter(({ closed }) => !closed);
  return { ...one, db, open, plane, runs };
}
const OK = { status: 200, error: undefined };

test("a signed ticket starts the workflow of its route, once for the same delivery", async () => {
  const { send, plane, runs } = await setup(["checkout", "billing"]);
  expect(await Promise.all([send(ticket()), plane().send(ticket())])).toEqual([OK, OK]);
  expect(await send(ticket())).toEqual(OK);
  expect(await send(ticket(), { time: NOW + 5 })).toEqual(OK);
  expect(await runs()).toMatchObject([
    {
      ...{ workflow: "support/checkout", subject: "pylon:ticket-1", closed: null },
      input: {
        ...{ source: "Pylon", number: "41", title: "Checkout fails" },
        ...{ text: "It broke at noon.", link: LINK },
      },
    },
  ]);
});

test("a message that isn't signed for this moment starts nothing", async () => {
  const { send, runs, db } = await setup();
  for (const wrong of [
    { key: "another-key" },
    { time: NOW - 310 },
    { time: NOW + 310 },
    { headers: {} },
  ])
    expect(await send(ticket(), wrong)).toEqual({ status: 401, error: undefined });
  expect(await runs()).toEqual([]);
  expect(await rowsOf(db, "newest")).toEqual([]);
  expect(await send(ticket(), { time: NOW - 200 })).toEqual(OK);
});

test("the Test button works, and Pylon hears what is wrong with a message", async () => {
  const { send, runs } = await setup();
  expect(await send({ data: { type: "ping" } })).toEqual(OK);
  expect(await send(ticket({ route: "refunds" }))).toEqual({
    ...{ status: 422, error: 'No workflow takes the route "refunds".' },
  });
  const incomplete = "The message needs a route, an id and a title, each as text.";
  for (const wrong of [{ hello: "world" }, null, ticket({ route: "" }), ticket({ id: 7 })])
    expect(await send(wrong)).toEqual({ status: 422, error: incomplete });
  expect(await send('{"title": "a "quoted" word"}')).toEqual({
    ...{ status: 422, error: "The message isn't valid JSON." },
  });
  expect(await runs()).toEqual([]);
});

test("an earlier delivery that comes late changes nothing", async () => {
  const { send, open, runs } = await setup(["checkout", "billing"]);
  expect(await send(ticket({ body: "Second." }), { time: NOW + 1 })).toEqual(OK);
  expect(await send(ticket({ body: "First." }))).toEqual(OK);
  expect(await runs()).toMatchObject([{ input: { text: "Second." } }]);

  // Why: Another trigger in Pylon sends its own message about the same ticket.
  expect(await send(ticket({ route: "billing", body: "First." }))).toEqual(OK);
  expect(await runs()).toHaveLength(2);
  expect(await send(ticket({ body: "Third." }), { time: NOW + 2 })).toEqual(OK);
  expect((await open()).map(({ workflow, input }) => [workflow, input.text]).sort()).toEqual([
    ["support/billing", "First."],
    ["support/checkout", "Third."],
  ]);
});

test("the newest message wins when another control plane saves it during an earlier start", async () => {
  const { send, open, plane } = await setup();
  let sent = false;
  const slow = plane(async () => {
    if (sent) return;
    sent = true;
    expect(await send(ticket({ body: "Second." }), { time: NOW + 1 })).toEqual(OK);
  });
  expect(await slow.send(ticket({ body: "First." }))).toEqual(OK);
  expect(await open()).toMatchObject([{ input: { text: "Second." } }]);
});

test("a start that broke off happens when the message comes again", async () => {
  const { send, plane, runs } = await setup();
  const broken = plane(() => Promise.reject(new Error("The database is away.")));
  expect(await broken.send(ticket())).toEqual({ status: 503, error: undefined });
  expect(await runs()).toEqual([]);
  expect(await send(ticket())).toEqual(OK);
  expect(await runs()).toHaveLength(1);
});

test("the same ID in two workspaces is two tickets", async () => {
  const { send, runs, db } = await setup();
  expect(await send(ticket())).toEqual(OK);
  expect(await send(ticket(), { to: "other", key: KEYS.w })).toMatchObject({ status: 401 });
  expect(await send(ticket({ body: "Theirs." }), { to: "other", time: NOW - 9 })).toEqual(OK);
  expect(await runs()).toMatchObject([{ input: { text: "It broke at noon." } }]);
  expect(await runs("other")).toMatchObject([{ input: { text: "Theirs." } }]);
  expect(await rowsOf(db, "newest")).toHaveLength(2);
});

test("a long or broken ticket is cut and cleaned, and a strange link is left out", async () => {
  const { send, runs } = await setup();
  const id = "é".repeat(200);
  const strange = { id, title: " ", number: "7", link: "http://app.usepylon.com/issues" };
  const body = `\0\ud800${"€".repeat(20_000)}`;
  expect(await send(ticket({ ...strange, body, title: `${"x".repeat(499)}😀` }))).toEqual(OK);
  const [{ subject, input }] = (await runs()) as [Awaited<ReturnType<typeof runs>>[number]];
  expect(subject).toBe(`pylon:${id}`);
  expect(input.title).toBe(`${"x".repeat(499)}\ufffd`);
  expect(input).not.toHaveProperty("link");
  expect(input.text).toStartWith("\ufffd€");
  expect(input.text).toEndWith("€\n\n[Paws cut the rest of this ticket. Read it in Pylon.]");
  expect(await send(ticket({ ...strange, id: "blank" }))).toEqual(OK);
  const blank = (await runs()).find((run) => run.subject === "pylon:blank");
  expect(blank?.input.title).toBe("Ticket 7");
  expect(await send(ticket({ id: `${id}x` }))).toMatchObject({ status: 422 });
});

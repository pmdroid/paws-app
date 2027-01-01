import { bindingName } from "../src/plugin-settings";
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import ci from "../packages/plugin-ci-main/src/plugin";
import sentry from "../packages/plugin-sentry/src/plugin";
import { createFakeGitReader } from "../src/closeout-spec";
import { sealSecret } from "../src/credentials";
import {
  listWorkItemsSteps,
  outsideOriginSteps,
  proposedWorkSteps,
  replaceSecretSteps,
  setWorkspacePluginSwitchSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { createExtensions } from "../src/extensions";
import { acceptSignal } from "../src/extensions/signals";
import { setJournalSink } from "../src/journal";
import { riskApprovalFor } from "../src/loop";
import type { CodeHost, Extension, HostCheck, Signal, SignalAnswer } from "../src/plugins";
import type { PluginValues } from "../src/plugin-settings";
import { readMirrorRepositoryConfig, type RepositoryConfig } from "../src/repository-config";
import { admin, eventDelivery, extensionSite, repositoryFile } from "./extension-site";
import { seed } from "./pglite-fixtures";
import { savePluginValues, workspaceSettings } from "./plugin-values";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const HEAD = "a".repeat(40);
const APP = "acme/app";
const failure: Signal = { repository: APP, key: "failure", title: "Fix it", text: "logs" };
const limits = workspaceSettings({
  start: { type: "string" },
  start_as: { type: "string" },
  max_per_day: { type: "number" },
});

async function setup() {
  const site = await extensionSite(cleanups);
  const { db } = site;
  await seed(db, (q) =>
    q.orm.insert(q.t.repositoryCatalog).values(
      ["app", "web"].map((repo) => ({
        ...{ repository: `acme/${repo}`, owner: "acme", repo, defaultBranch: "main" },
        ...{ remoteUrl: `https://github.com/acme/${repo}.git`, refreshedAt: 1 },
      })),
    ),
  );
  const proposals = () => db.run((q) => proposedWorkSteps(q, "w"));
  let revision = 0;
  const turn = async (id: string, enabled: boolean) => {
    const edit = { id, enabled, expectedRevision: revision++ };
    expect(
      await db.transaction((q) => setWorkspacePluginSwitchSteps(q, admin, edit, 1)),
    ).toMatchObject({ status: 200 });
  };
  return { ...site, proposals, turn, deliver: eventDelivery(db, site.extensions) };
}

const check = (name: string, change: Partial<HostCheck> = {}): HostCheck => ({
  ...{ name, state: "failed", url: `https://ci.acme.example/${name}`, app: null },
  ...{ thirdParty: false, run: null, startedAt: null, completedAt: null },
  ...change,
});

/* Why: The code host says that something changed in the checks of a commit. */
async function checked(
  { extensions }: { extensions: Pick<ReturnType<typeof createExtensions>, "codeHostEvent"> },
  checks: readonly HostCheck[],
  { commit = HEAD, file = repositoryFile([]) }: { commit?: string; file?: RepositoryConfig } = {},
) {
  const ready = <T>(value: T) => ({ state: "ready" as const, value });
  const host = {
    files: { resolve: async () => ready({ commit: HEAD }) },
    checks: async () => ({ known: true, value: checks }),
    repositories: async () => ready([{ id: APP, defaultBranch: "main" }]),
  } as unknown as CodeHost;
  const event = { kind: "checks", repository: APP, commit } as never;
  await extensions.codeHostEvent("w", event, host, async () => file);
}

test("two servers save one item for the same failure, and the day's limit counts items", async () => {
  const { db, proposals } = await setup();
  const accept = (key: string, more: Partial<Signal> = {}) =>
    acceptSignal(
      ...([db, "w", "extension:fake", { start_as: "ada", max_per_day: 1 }] as const),
      { ...failure, key, ...more },
      1000,
    );
  expect(await accept("elsewhere", { repository: "acme/unknown" })).toBe("refused");
  expect((await Promise.all([accept("a"), accept("a")])).sort()).toEqual(["proposed", "repeat"]);
  expect(await accept("b")).toBe("cap");
  const [first, ...rest] = await proposals();
  expect(rest).toEqual([]);
  expect((await db.run((q) => workStartSteps(q, first!.itemId)))?.needsApproval).toBe(true);
});

test.each(["propose", "start"])(
  "work from a report that an admin set to %s waits for a person before it merges",
  async (start) => {
    const { db } = await setup();
    const accept = (key: string, more: Partial<Signal> = {}) =>
      acceptSignal(
        ...([db, "w", "extension:fake", { start_as: "ada", max_per_day: 1, start }] as const),
        { ...failure, key, ...more },
        1000,
      );
    expect(await accept("elsewhere", { repository: "acme/unknown" })).toBe("refused");
    expect(await accept("a")).toBe(start === "start" ? "started" : "proposed");
    expect(await accept("b")).toBe("cap");
    const [item, ...rest] = await db.run((q) => listWorkItemsSteps(q));
    expect(rest).toEqual([]);
    const { id } = item!;
    expect(await db.run((q) => outsideOriginSteps(q, id))).toEqual({ itemId: id, plugin: "fake" });
    const samePatch = async () => true;
    const asked = { itemId: id, head: HEAD, publicUrl: null, samePatch };
    expect(await riskApprovalFor(db, asked)).toBe("missing");
  },
);

test("only a plugin that declares it can report, and it stops when an admin turns the plugin off", async () => {
  const site = await setup();
  const { db, extensions, running, install, proposals, turn, deliver } = site;
  const answers: unknown[] = [];
  const quiet = await install("quiet", {
    on: { "branch.checked": async (paws) => void answers.push("signals" in paws) },
  });
  await savePluginValues(db, quiet, "w", {});
  let during = async () => {};
  const report = async (paws: Parameters<NonNullable<Extension["request"]>>[0], given: Signal) => {
    await during();
    answers.push(await paws.signals.report(given).catch((error: Error) => error.message));
  };
  const loud = await install("loud", {
    needs: ["signals"],
    settings: limits,
    on: {
      "branch.checked": async (paws) => {
        await report(paws, { ...failure, repository: "acme/web" });
        await report(paws, { ...failure, title: " " });
        await report(paws, failure);
      },
    },
    request: async (paws) => {
      await report(paws, { ...failure, key: "asked", repository: "acme/web" });
      return { verified: true };
    },
  });
  await savePluginValues(db, loud, "w", { start_as: "ada" });
  await checked(site, [check("test")], { file: repositoryFile(["quiet"]) });
  await deliver();
  expect(answers.map(String).sort()).toEqual([
    "The report has missing or invalid fields.",
    "false",
    "proposed",
    "refused",
  ]);
  expect(await proposals()).toHaveLength(1);

  const ask = () =>
    extensions.webhook("w", "loud", new Request("https://paws.test", { method: "POST" }));
  answers.length = 0;
  during = () => turn("extension:loud", false);
  expect((await ask()).status).toBe(200);
  expect(answers).toEqual(["refused"]);
  expect((await ask()).status).toBe(401);
  await turn("extension:loud", true);
  during = async () => {};
  running.length = 0;
  expect((await ask()).status).toBe(401);
  expect(await proposals()).toHaveLength(1);
});

test("a plugin gets no more than 100 answers in one call", async () => {
  const { db, extensions, install } = await setup();
  const answers: (SignalAnswer | string)[] = [];
  const noisy = await install("noisy", {
    needs: ["signals"],
    settings: limits,
    request: async (paws) => {
      for (let i = 0; i <= 100; i++)
        answers.push(
          await paws.signals
            .report({ ...failure, key: `${i}` })
            .catch((error: Error) => error.message),
        );
      return { verified: true };
    },
  });
  await savePluginValues(db, noisy, "w", { start_as: "ada", max_per_day: 2 });
  await extensions.webhook("w", "noisy", new Request("https://paws.test", { method: "POST" }));
  expect(answers.slice(0, 3)).toEqual(["proposed", "proposed", "cap"]);
  expect(answers.at(-1)).toBe("One call can report at most 100 failures.");
});

async function ciSite(values: PluginValues) {
  const site = await setup();
  const definition = await site.installPlugin(ci());
  const save = (next: PluginValues) => savePluginValues(site.db, definition, "w", next);
  await save({ start_as: "ada", ...values });
  return { ...site, save };
}

test("a failed check on the newest commit becomes one item, also on two servers", async () => {
  const site = await ciSite({ checks: ["test", "build"] });
  const { db, dir, running, proposals, deliver } = site;
  await checked(site, [check("test")], { commit: "b".repeat(40) });
  await checked(site, [
    check("test", { cancelled: true }),
    check("lint"),
    check("build", { state: "passed" }),
  ]);
  await deliver();
  expect(await proposals()).toEqual([]);

  // Why: GitHub sends more than one message for the same failure, and each can reach another server.
  const second = createExtensions(db, dir, [], () => running);
  const failed = [check("test"), check("lint")];
  await Promise.all([checked(site, failed), checked({ extensions: second }, failed)]);
  await Promise.all([deliver(), eventDelivery(db, second)()]);
  await checked(site, [...failed, check("build", { state: "running" })]);
  await deliver();
  const [proposal, ...rest] = await proposals();
  expect(rest).toEqual([]);
  expect(proposal).toMatchObject({ title: "Fix test failing on main", proposedBy: "ada" });
});

test("a repository can narrow the start and the checks, and it can't widen them", async () => {
  const outcome = async (values: PluginValues, events: string, mainCommit = HEAD) => {
    const site = await ciSite(values);
    const reader = createFakeGitReader({ ".agents/paws.yaml": `version: 1\nevents: ${events}` });
    const file = await readMirrorRepositoryConfig("mirror", reader);
    expect(file.error).toBeUndefined();
    await checked(site, [check("test"), check("build")], { file: { ...file, mainCommit } });
    await site.deliver();
    const items = await site.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    return items.map(({ state, title }) => `${state} ${title}`);
  };
  const propose = { start: "propose", checks: ["build", "test"] };
  const both = "Fix build, test failing on main";
  expect(await outcome(propose, "{ ci_main_failed: { start: start } }")).toEqual([
    `proposed ${both}`,
  ]);
  expect(
    await outcome(propose, "{ ci_main_failed: { start: start, checks: [test, deploy] } }"),
  ).toEqual(["proposed Fix test failing on main"]);
  expect(await outcome(propose, "{ ci_main_failed: { checks: [deploy] } }")).toEqual([]);

  const start = { ...propose, start: "start" };
  const narrower = "{ ci_main_failed: { start: propose, checks: [build] } }";
  expect(await outcome(start, "{ ci_main_failed: {} }")).toEqual([`queued ${both}`]);
  expect(await outcome(start, narrower)).toEqual(["proposed Fix build failing on main"]);
  // Why: Only the part that the plugin names counts, and only from the commit on the default branch.
  expect(await outcome(start, narrower, "b".repeat(40))).toEqual([`queued ${both}`]);
  expect(await outcome(start, "{ nightly_failed: { start: propose } }")).toEqual([
    `queued ${both}`,
  ]);
}, 60_000);

const SENTRY = "extension:sentry";
const CLIENT = "synthetic-client-secret";
const saveSentryKey = (
  db: Db,
  dir: string,
  slot: "client-secret" | "token",
  key: string | null,
) => {
  const name = bindingName("w", SENTRY, slot, `sentry-${slot}`);
  return db.run((q) => replaceSecretSteps(q, name, key && sealSecret(dir, name, key), key ? 0 : 1));
};
async function sentrySite() {
  const site = await setup();
  const { db, dir, extensions, installPlugin } = site;
  const definition = await installPlugin(sentry());
  await savePluginValues(db, definition, "w", {
    ...{ organization: "acme", start_as: "ada", max_per_day: 5 },
    projects: { web: { repository: APP, min_events: 5 } },
  });
  await saveSentryKey(db, dir, "client-secret", CLIENT);
  const alert = (issue: object = {}, action = "created") =>
    JSON.stringify({
      action,
      data: {
        issue: {
          ...{ id: "124", level: "error", title: "Private words", count: "6" },
          ...{ project: { slug: "web" }, ...issue },
        },
      },
    });
  const sign = (body: string) => createHmac("sha256", CLIENT).update(body).digest("hex");
  const send = async (body: string, signature: string | null = sign(body), host = extensions) =>
    (
      await host.webhook(
        ...(["w", "sentry"] as const),
        new Request("https://paws.test", {
          method: "POST",
          body,
          headers: signature === null ? {} : { "sentry-hook-signature": signature },
        }),
      )
    ).status;
  return { ...site, alert, sign, send };
}

test("a Sentry alert counts once, and an alert without the right signature leaves nothing", async () => {
  const site = await sentrySite();
  const { db, dir, running, proposals, turn, alert, sign, send } = site;
  const lines: string[] = [];
  cleanups.push(setJournalSink((line) => lines.push(line)));
  const body = alert();
  for (const [text, signature] of [
    [body, null],
    [body, "short"],
    [`${body} `, sign(body)],
    ["not an alert", sign("not an alert")],
  ] as const)
    expect(await send(text, signature)).toBe(401);
  const tables = () =>
    db.run(function* (q) {
      return [
        (yield* q.all(q.orm.select().from(q.t.workItem))).length,
        (yield* q.all(q.orm.select().from(q.t.setting))).filter(({ key }) =>
          key.startsWith("event-"),
        ).length,
      ];
    });
  expect(await tables()).toEqual([0, 0]);

  for (const other of [
    alert({ count: "4", level: "fatal" }),
    alert({ level: "warning" }),
    alert({ project: { slug: "api" } }),
    alert({ organization: { slug: "other" } }),
    alert({}, "resolved"),
  ])
    expect(await send(other)).toBe(200);
  expect(await proposals()).toEqual([]);

  const second = createExtensions(db, dir, [], () => running);
  expect(await Promise.all([send(body), send(body, sign(body), second)])).toEqual([200, 200]);
  expect(await send(body)).toBe(200);
  expect(await proposals()).toMatchObject([{ title: "Private words" }]);

  await turn(SENTRY, false);
  expect(await send(body)).toBe(401);
  await turn(SENTRY, true);
  await saveSentryKey(db, dir, "client-secret", null);
  expect(await send(alert({ id: "125" }))).toBe(401);
  expect(await proposals()).toHaveLength(1);
  const journal = lines.join("\n");
  expect(journal).toContain("extension_signal plugin=extension:sentry decision=proposed");
  for (const secret of [CLIENT, "Private words", sign(body)]) expect(journal).not.toContain(secret);
});

test("Sentry says what it lacks, and adds the issue's details only with a read token", async () => {
  const { db, dir, extensions, proposals, alert, send } = await sentrySite();
  const real = globalThis.fetch;
  cleanups.push(() => void (globalThis.fetch = real));
  const asked: string[] = [];
  let answer = () => Response.json({ title: "Broke", culprit: "a.ts", count: "6", more: "x" });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
    return answer();
  }) as typeof fetch;
  const health = async () => {
    const run = extensions.checks.get(SENTRY)!;
    const { state, facts } = await run("w", new AbortController().signal, new Map());
    return [state, ...facts.map(({ text }) => text)];
  };
  const rows = [
    "client secret saved; Paws checks each delivery",
    "1 project mapped to a repository",
  ];
  expect(await send(alert())).toBe(200);
  const [{ itemId } = expect.unreachable()] = await proposals();
  expect(await health()).toEqual([
    "limited",
    ...rows,
    "no read token, so work starts with only the webhook's summary",
  ]);
  expect(await extensions.details("w", itemId)).toBeNull();
  expect(asked).toEqual([]);

  await saveSentryKey(db, dir, "token", "read-token-for-tests");
  expect(await health()).toEqual(["working", ...rows, "reads acme"]);
  expect(JSON.parse((await extensions.details("w", itemId))!)).toEqual({
    ...{ title: "Broke", culprit: "a.ts", count: "6" },
  });
  const at = "https://sentry.io/api/0/organizations/acme/";
  expect(asked).toEqual([
    `${at} Bearer read-token-for-tests`,
    `${at}issues/124/ Bearer read-token-for-tests`,
  ]);
  // Security: A careless answer can repeat the token.
  answer = () => Response.json({ title: "read-token-for-tests" });
  expect(await extensions.details("w", itemId)).toBeNull();
  answer = () => new Response("{}", { status: 401 });
  expect(await health()).toEqual(["rejected", ...rows, "Sentry refused the token for acme"]);
  expect(await extensions.details("w", itemId)).toBeNull();
  expect(await extensions.details("w", "another-item")).toBeNull();
});

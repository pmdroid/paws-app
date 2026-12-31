import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { RunAgentOptions, RunAgentResult } from "../src/acp";
import { evidencePath, runCloseoutGate, type Reviewer } from "../src/closeout";
import {
  beginImplementRun,
  deletePluginPackageSteps,
  insertQueuedItem,
  listEvidence,
  pluginPackagesSteps,
  saveEvidence,
  setWorkspacePluginSwitchSteps,
  workspacePluginSwitchesSteps,
  type Db,
} from "../src/db";
import { ULID_PATTERN } from "../src/core";
import { createEvidenceStore } from "../src/evidence";
import { publishedEvidence } from "../src/loop/artifacts";
import type { StageHost } from "../src/loop/stage-context";
import { stageBrowserPages, pathsIn } from "../src/loop/stage-browser";
import { closeoutStages } from "../src/loop/verify-stages";
import type { ApprovalItem, CheckExtension, FileRef } from "../src/plugins/api";
import { missingStage, runPluginCli, startInstalledPlugins } from "../src/plugin-packages";
import { tempStore } from "./pglite";
import { screenshotPng } from "./png";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const root = resolve(import.meta.dir, "..");
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQt0AAAAASUVORK5CYII=";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
function folder(name: string) {
  const made = mkdtempSync(join(tmpdir(), `paws-${name}-`));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
}
function write(at: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), text);
  }
}
function run(command: string[], cwd: string) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd });
  if (exitCode !== 0) throw new Error(`${command.join(" ")}: ${stdout}${stderr}`);
  return stdout.toString().trim();
}

async function plugins(db: Db, ...args: string[]) {
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  const code = await runPluginCli(args, say, say, async () => ({
    store: db,
    close: async () => {},
    secretsDir: "/unused",
  }));
  return { code, text: said.join("\n") };
}

async function packed(db: Db, source: string, out = join(source, "dist")) {
  expect(await plugins(db, "pack", source)).toMatchObject({ code: 0 });
  const file = readdirSync(out).find((name) => name.endsWith(".tgz"));
  return join(out, file!);
}

/* Why: Each call is one Paws process that starts with the plugins in the shared database. */
const start = (db: Db) => startInstalledPlugins({ store: db, folder: folder("start"), off: false });

function named<Row extends { id: string }>(items: readonly Row[]) {
  const row = (name: string) => items.find(({ id }) => id === name);
  return { look: row("look"), proof: row("visual-proof") };
}

const NO_REVIEW: Reviewer = {
  async review() {
    throw new Error("There is no review");
  },
};

const POLICY = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: look
    kind: KIND
    gate: beforePR
    config: CONFIG
`;

/* Why: A real repository, Closeout file, database and plugin. Only the machine with the browser is made up. */
async function closeout(
  kind: string,
  config: object,
  evidence?: string,
  {
    more = "    after: [visual-proof]\n",
    files = {},
    reviewer = NO_REVIEW,
  }: {
    more?: string;
    files?: Record<string, string>;
    reviewer?: Reviewer;
  } = {},
) {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId } = await workspaceWithRunners(db);
  const at = folder("extension");
  const [origin, repo, pawsHome] = ["origin.git", "repo", "home"].map((name) => join(at, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(pawsHome);
  run(["git", "init", "--bare", "-b", "main", origin], at);
  run(["git", "clone", "-q", origin, repo], at);
  const git = (...args: string[]) =>
    run(
      [
        "git",
        ...["user.email=paws@example.test", "user.name=Paws", "commit.gpgsign=false"].flatMap(
          (setting) => ["-c", setting],
        ),
        ...args,
      ],
      repo,
    );
  const policy = POLICY.replace("KIND", kind).replace("CONFIG", JSON.stringify(config));
  write(repo, {
    ".agents/closeout.yaml": evidence
      ? policy.replace("items:\n", `items:\n${evidence}`) + more
      : policy,
    ...files,
  });
  git("add", ".");
  git("commit", "-qm", "policy");
  git("push", "-q", "origin", "HEAD:main");
  const base = git("rev-parse", "HEAD");
  const next = (added: Record<string, string> = {}) => {
    write(repo, added);
    git("add", ".");
    git("commit", "--allow-empty", "-qm", "work");
    git("push", "-q", "origin", "HEAD:main");
    return git("rev-parse", "HEAD");
  };
  let head = next();
  const row = await insertQueuedItem(db, { id: "item", branchName: "paws/look" });
  const { item } = await beginImplementRun(db, row.id, 1);
  const visits: NonNullable<NonNullable<RunAgentOptions["checksCommand"]>["browser"]>[] = [];
  const saved: { displayName: string; source: Blob }[] = [];
  const reports = createEvidenceStore({ store: db, root: join(at, "evidence") });
  const signal = new AbortController();

  type Page = [status: number, result: unknown, picture?: Uint8Array];
  async function check(
    installed: Awaited<ReturnType<typeof start>>,
    read: (
      on: "base" | "head",
      path: string,
      width: number,
      scheme?: string,
    ) => Page | Promise<Page>,
    tools?: StageHost["tools"],
  ) {
    const off = `extension:${kind}`;
    const stages = closeoutStages(installed.stages, {
      store: db,
      item,
      base,
      head,
      repository: "acme/shop",
      signal: signal.signal,
      async assertCurrent() {},
      async reportProgress() {},
      ...(tools ? { tools: () => ({ ...tools, async drop() {} }) } : {}),
      missing: async (id) => missingStage(installed, await db.run(pluginPackagesSteps), id),
      off: async () =>
        (await db.run((q) => workspacePluginSwitchesSteps(q, workspace.id))).off.includes(off)
          ? "which is turned off for this workspace."
          : undefined,
      evidence: {
        async save({ source, ...metadata }) {
          saved.push({ displayName: metadata.displayName, source });
          if (metadata.json) return reports.save({ source, ...metadata });
          const id = `file-${saved.length}`;
          await saveEvidence(db, {
            ...metadata,
            id,
            sha256: createHash("sha256").update(id).digest("hex"),
            mediaType: source.type.startsWith("video/") ? "video/webm" : "image/png",
            sizeBytes: source.size,
            createdAt: NOW,
          });
          return { id };
        },
      },
      pages: (options) =>
        stageBrowserPages(
          { command: "bun start", port: 3000 },
          pathsIn(options),
          { base, head },
          async (command) => {
            const browser = command.browser!;
            visits.push(browser);
            const { width } = browser.viewport;
            const rows = [];
            for (const path of browser.paths) {
              const [status, result, picture] = await read(
                browser.on,
                path,
                width,
                browser.colorScheme,
              );
              const screenshotBase64 = picture ? Buffer.from(picture).toString("base64") : PNG;
              rows.push({
                path,
                status,
                result,
                screenshotBase64,
                browser: "Google Chrome 156.0.8078.4",
              });
            }
            return browserReport(rows);
          },
        ),
    });
    const result = await runCloseoutGate({
      worktree: repo,
      taskId: "ENG-1",
      base,
      head,
      candidate: { session: "s", model: "m", provider: "p" },
      pawsHome,
      reviewer,
      verifyStages: stages,
      published: () => publishedEvidence(db, item.id),
    });
    if (!result.decision?.items.length) throw new Error(JSON.stringify(result).slice(0, 1500));
    return { outcome: result.outcome, ...named(result.decision.items) };
  }
  const receipts = () => {
    const dir = join(evidencePath("ENG-1", pawsHome), "verify");
    return readdirSync(dir).map(
      (name) => JSON.parse(JSON.parse(readFileSync(join(dir, name), "utf8")).key).inputDigests,
    );
  };
  async function turn(enabled: boolean) {
    const { revision } = await db.run((q) => workspacePluginSwitchesSteps(q, workspace.id));
    const change = { id: `extension:${kind}`, enabled, expectedRevision: revision };
    const who = { workspaceId: workspace.id, userId };
    expect(
      await db.transaction((q) => setWorkspacePluginSwitchSteps(q, who, change, NOW)),
    ).toMatchObject({ status: 200 });
  }
  /* Why: What the building agent recorded with publish_artifact. */
  async function record(id: string, of: Partial<Parameters<typeof saveEvidence>[1]> = {}) {
    await saveEvidence(db, {
      id,
      itemId: item.id,
      runId: item.currentRunId!,
      checkId: "visual-proof",
      attempt: 1,
      displayName: `${id}.png`,
      headCommit: head,
      mediaType: "image/png",
      sizeBytes: 1,
      sha256: createHash("sha256").update(id).digest("hex"),
      createdAt: NOW,
      ...of,
    });
  }
  return {
    ...{ db, check, receipts, visits, saved, signal, turn, record },
    next: (added?: Record<string, string>) => (head = next(added)),
  };
}

function browserReport(rows: unknown): RunAgentResult {
  const contents = JSON.stringify(rows);
  const output = new Blob([contents]);
  return {
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    checkRunnerId: "vm",
    checkToolOutput: output,
    toolReport: {
      name: "browser",
      exitCode: 0,
      durationMs: 1,
      stderrTail: "",
      output: {
        id: "00000000-0000-4000-8000-000000000001",
        path: "browser.out",
        displayName: "Browser output",
        mimeType: "application/json",
        sizeBytes: output.size,
        sha256: createHash("sha256").update(contents).digest("hex"),
        attachToIssue: false,
      },
    },
  };
}

const TITLES = `
import { z } from "zod";
import { definePlugin, optionsSchema, type CheckExtension } from "@pmdroid/paws-plugin";

const options = z.strictObject({
  start: z.string().meta({ title: "First page" }),
  more: z
    .array(z.strictObject({ page: z.string().meta({ title: "Page" }) }))
    .default([])
    .meta({ title: "More pages" }),
});
type Titles = CheckExtension<["browser"]>;

export default function plugin(): Titles {
  return {
    definition: definePlugin({
      kind: "extension", name: "titles", apiVersion: 1, implementationVersion: "0.1.0",
      needs: ["browser"], configSchema: optionsSchema(options),
    }),
    check: {
      async run(paws, input) {
        const { start, more } = options.parse(input.config);
        const site = await paws.browser.open("head");
        const pages = await paws.browser.visit(site, {
          paths: [start, ...more.map(({ page }) => page)],
          script: "document.title",
          viewport: { width: 800, height: 600 },
        });
        const bare = pages.filter(({ result }) => result === "");
        if (bare.length === 0) return { kind: "pass", evidence: [] };
        return {
          kind: "send_back", evidence: [],
          findings: bare.map(({ path }) => ({
            severity: "P1", location: path, explanation: "The page has no title.", evidence: input.checkId,
          })),
        };
      },
    },
  };
}
`;

test("an author outside this repository writes a check with the package alone, and every Paws process runs that build", async () => {
  const author = folder("extension-author");
  const modules = join(author, "node_modules");
  mkdirSync(join(modules, "@pmdroid/paws-plugin"), { recursive: true });
  run(
    [process.execPath, "scripts/build-plugin-sdk.ts", join(modules, "@pmdroid/paws-plugin")],
    root,
  );
  cpSync(join(root, "node_modules/zod"), join(modules, "zod"), { recursive: true });
  const describe = (version: string) =>
    JSON.stringify({
      ...{ name: "acme-titles", version, type: "module" },
      paws: { label: "Page titles", entry: "index.ts" },
    });
  const compilerOptions = {
    ...{ strict: true, noEmit: true, target: "ESNext", lib: ["ESNext", "DOM"], types: [] },
    ...{ module: "Preserve", moduleResolution: "bundler" },
  };
  write(author, {
    "index.ts": TITLES,
    "package.json": describe("0.1.0"),
    "tsconfig.json": JSON.stringify({ compilerOptions, include: ["*.ts"] }),
  });
  run([join(root, "node_modules/.bin/tsc"), "-p", author], author);

  const work = await closeout("titles", { start: "/", more: [{ page: "/about" }] });
  const { db, check } = work;
  const file = await packed(db, author);
  expect(await plugins(db, "check", author)).toMatchObject({ code: 0 });
  expect(await plugins(db, "install", file)).toMatchObject({ code: 0 });
  // Why: Another package can't take over the check that a Closeout file names, whatever its kind.
  const rival = folder("extension-rival");
  write(rival, {
    "index.ts": `export default () => ({
      check: { run: async () => ({ kind: "pass", evidence: [] }) },
      definition: { kind: "extension", name: "titles", apiVersion: 1, implementationVersion: "0.1.0", needs: [], configSchema: true },
    });`,
    "package.json": describe("0.1.0").replace("acme-titles", "acme-rival"),
  });
  expect(await plugins(db, "install", rival)).toMatchObject({
    code: 1,
    text: expect.stringContaining('The package acme-titles already provides "titles".'),
  });
  const [first, second] = [await start(db), await start(db)];
  const [stored] = await db.run(pluginPackagesSteps);
  for (const { stages } of [first, second])
    expect(stages).toMatchObject([{ displayName: "Page titles", build: stored!.sha256 }]);

  const titled = () => [200, "Shop"] as [number, unknown];
  expect(await check(first, titled)).toMatchObject({
    outcome: "accepted",
    look: { state: "passed", stage: { displayName: "Page titles" } },
  });
  expect(work.visits).toMatchObject([{ on: "head", paths: ["/", "/about"] }]);
  // Why: The other process finds the receipt of the same build, so it doesn't look again.
  expect((await check(second, () => [200, ""])).outcome).toBe("accepted");
  expect(work.receipts()).toMatchObject([{ build: stored!.sha256 }]);

  // Why: An author may rebuild one version. What an older build found says nothing about the new one.
  writeFileSync(join(author, "index.ts"), TITLES.replace("no title", "no title at all"));
  expect(await plugins(db, "install", await packed(db, author))).toMatchObject({ code: 0 });
  await second.sync();
  expect(await check(second, (_on, path) => [200, path === "/" ? "Shop" : ""])).toMatchObject({
    look: {
      state: "failed",
      stage: {
        findings: [
          {
            location: "/about",
            explanation: "The page has no title at all.",
            evidence: "look",
          },
        ],
      },
    },
  });
}, 60_000);

const GALLERY = `
import { z } from "zod";
import { definePlugin, optionsSchema, type CheckExtension } from "@pmdroid/paws-plugin";

type Gallery = CheckExtension<readonly ["evidence", "compare"]>;
const png = (size: number) => new Blob([new Uint8Array(size)], { type: "image/png" });

export const definition = definePlugin({
  kind: "extension",
  name: "gallery",
  apiVersion: 1,
  implementationVersion: "0.1.0",
  needs: ["evidence", "compare"],
  configSchema: optionsSchema(z.strictObject({})),
});

export default function create(): Gallery {
  return {
    definition,
    check: {
      async run(paws) {
        const [shelf, before, after, tour] = await Promise.all([
          paws.evidence.store("Shelf", png(1)),
          paws.evidence.store("Before", png(2)),
          paws.evidence.store("After", png(3)),
          paws.evidence.store("Tour", new Blob([new Uint8Array(4)], { type: "video/webm" })),
        ]);
        return {
          kind: "needs_approval",
          question: "Is the new shelf right?",
          show: [
            { kind: "text", title: "What changed", text: "Two rows instead of one." },
            { kind: "image", title: "Shelf", file: shelf },
            { kind: "compare", title: "Row", before, after },
            { kind: "video", title: "Tour", file: tour },
            { kind: "preview", title: "Try it" },
          ],
          draw: true,
        };
      },
    },
  };
}
`;

test("a check from outside this repository asks a person with each of the five kinds, and only about its own files", async () => {
  const author = folder("gallery-author");
  const modules = join(author, "node_modules");
  mkdirSync(join(modules, "@pmdroid/paws-plugin"), { recursive: true });
  run(
    [process.execPath, "scripts/build-plugin-sdk.ts", join(modules, "@pmdroid/paws-plugin")],
    root,
  );
  cpSync(join(root, "node_modules/zod"), join(modules, "zod"), { recursive: true });
  const compilerOptions = {
    ...{ strict: true, noEmit: true, target: "ESNext", lib: ["ESNext", "DOM"], types: [] },
    ...{ module: "Preserve", moduleResolution: "bundler" },
  };
  write(author, {
    "index.ts": GALLERY,
    "package.json": JSON.stringify({
      ...{ name: "acme-gallery", version: "0.1.0", type: "module" },
      paws: { label: "Gallery", entry: "index.ts" },
    }),
    "tsconfig.json": JSON.stringify({ compilerOptions, include: ["*.ts"] }),
  });
  run([join(root, "node_modules/.bin/tsc"), "-p", author], author);

  const work = await closeout("gallery", {});
  expect(await plugins(work.db, "install", await packed(work.db, author))).toMatchObject({
    code: 0,
  });
  const paws = await start(work.db);
  const asked = await look(paws);
  expect(asked).toMatchObject({
    state: "missing",
    message: "Is the new shelf right?",
    stage: { displayName: "Gallery", visualReview: true, approval: { draw: true } },
  });
  expect(asked!.stage!.approval!.show.map(({ kind, title }) => `${kind} ${title}`)).toEqual([
    "text What changed",
    "image Shelf",
    "compare Row",
    "video Tour",
    "preview Try it",
  ]);
  expect(asked!.stage!.evidence).toHaveLength(4);

  await insertQueuedItem(work.db, { id: "other", branchName: "paws/other" });
  await work.record("foreign", { itemId: "other", runId: "other-run" });
  const sha256 = createHash("sha256").update("foreign").digest("hex");
  const refused: [string, (store: Store) => Promise<ApprovalItem>, string][] = [
    [
      "a file of other work",
      async () => ({ kind: "image", title: "Theirs", file: { id: "foreign", sha256 } }),
      `"Theirs" shows a file that this run didn't save`,
    ],
    [
      "a file that doesn't exist",
      async () => ({ kind: "image", title: "Nothing", file: { id: "none", sha256 } }),
      `"Nothing" shows a file that this run didn't save`,
    ],
    [
      "another hash",
      async (store) => ({ kind: "image", title: "Changed", file: { ...(await store()), sha256 } }),
      `"Changed" shows a file that this run didn't save`,
    ],
    [
      "a picture as a video",
      async (store) => ({ kind: "video", title: "Still", file: await store() }),
      `"Still" isn't a video`,
    ],
  ];
  for (const [index, [what, item, reason]] of refused.entries()) {
    const plugin: CheckExtension<["evidence"]> = {
      definition: {
        ...{ kind: "extension", name: "gallery", apiVersion: 1, configSchema: true },
        implementationVersion: `0.2.${index}`,
        needs: ["evidence"],
      },
      check: {
        run: async ({ evidence }) => ({
          kind: "needs_approval",
          question: "Right?",
          show: [await item(() => evidence.store("Own", new Blob(["x"], { type: "image/png" })))],
        }),
      },
    };
    const { state, message } = (await look({
      ...paws,
      stages: [{ plugin, displayName: "Gallery" }],
    }))!;
    expect({ what, state, message }).toEqual({
      ...{ what, state: "invalid" },
      message: `look can't ask a person, because ${reason}.`,
    });
  }

  async function look(installed: Awaited<ReturnType<typeof start>>) {
    const result = await work.check(installed, () => {
      throw new Error("The check opened a page");
    });
    return result.look;
  }
}, 60_000);

type Store = () => Promise<FileRef>;

const serious = (element: string) => ({
  ...{ rule: "button-name", impact: "serious", element: `["#${element}"]` },
  help: "Buttons must have discernible text",
});

test("the packed Accessibility check runs in a Closeout, and says why it can't when it is missing, off or broken", async () => {
  const pages = Array.from({ length: 20 }, (_, index) => `/page-${index}`);
  const work = await closeout("accessibility", { pages });
  const { db, check } = work;
  const old = () => [200, [serious("old")]] as [number, unknown];
  const missing = await check(await start(db), old);
  expect(missing.outcome).toBe("blocked");
  expect(missing.look?.message).toBe(
    "look needs the accessibility plugin, which isn't installed. An admin can install it under Workspace › Plugins.",
  );

  const file = await packed(db, join(root, "packages/plugin-accessibility"));
  expect(await plugins(db, "install", file)).toMatchObject({ code: 0 });
  let paws = await start(db);
  const found = await check(paws, (on, path, width, scheme) =>
    on === "head" && path === "/page-7" && width === 390 && scheme === "dark"
      ? [200, [serious("old"), serious("new")]]
      : old(),
  );
  expect(found.outcome).toBe("exhausted");
  expect(found.look).toMatchObject({
    state: "failed",
    stage: {
      displayName: "Accessibility",
      findings: [{ severity: "P1", location: "/page-7" }],
      evidence: [{ id: "file-1" }, { id: expect.stringMatching(ULID_PATTERN) }],
    },
  });
  expect(work.visits.flatMap(({ paths }) => paths)).toHaveLength(160);
  expect(
    new Set(
      work.visits.map((v) => `${v.on} ${v.viewport.width}x${v.viewport.height} ${v.colorScheme}`),
    ),
  ).toEqual(
    new Set(
      ["base", "head"].flatMap((on) =>
        ["1440x900", "390x844"].flatMap((size) => [`${on} ${size} light`, `${on} ${size} dark`]),
      ),
    ),
  );
  expect((await listEvidence(db, "item")).map(({ mediaType }) => mediaType)).toContain(
    "application/json",
  );
  expect((await publishedEvidence(db, "item")).map(({ id }) => id)).toEqual(["file-1"]);
  expect(work.saved.map(({ displayName }) => displayName)).toEqual([
    "accessibility-1.png",
    "accessibility-report.json",
  ]);

  work.next();
  await work.turn(false);
  paws = await start(db);
  const off = await check(paws, old);
  expect(off.outcome).toBe("blocked");
  expect(off.look?.message).toBe(
    "look needs the accessibility plugin, which is turned off for this workspace.",
  );
  await work.turn(true);
  // Why: An admin may turn the check off while it runs. What it found then doesn't count.
  let turned = false;
  const during = await check(paws, async () => {
    if (!turned) await work.turn(!(turned = true));
    return old();
  });
  expect(turned).toBe(true);
  expect(during).toMatchObject({ outcome: "blocked", look: { message: off.look?.message } });
  await work.turn(true);
  expect((await check(paws, old)).outcome).toBe("accepted");

  // Why: The build that is approved now can't start, and the one that passed before must not stand in for it.
  work.next();
  await db.run(function* (q) {
    const p = q.t.pluginPackage;
    const [row] = yield* q.all(q.orm.select().from(p));
    yield* q.exec(
      q.orm.insert(p).values({
        ...row!,
        version: "9.0.0",
        sha256: "f".repeat(64),
        code: Buffer.from("broken"),
        installedAt: row!.installedAt + 1,
      }),
    );
  });
  await paws.sync();
  for (const running of [paws, await start(db)]) {
    const broken = await check(running, old);
    expect(broken.outcome).toBe("blocked");
    expect(broken.look?.message).toStartWith(
      "look needs the accessibility plugin, which didn't start:",
    );
    expect(running.stages).toEqual([]);
  }
  await db.run((q) => deletePluginPackageSteps(q, "@pmdroid/paws-plugin-accessibility"));
  await plugins(db, "install", file);
  await paws.sync();
  expect((await check(paws, old)).outcome).toBe("accepted");

  work.next();
  const cut = await check(paws, () => {
    work.signal.abort(new Error("Stopped"));
    return old();
  });
  expect(cut.outcome).toBe("blocked");
  expect(cut.look).toMatchObject({
    state: "unsupported",
    message: "look needs the accessibility plugin, which can't run because this work was stopped.",
  });
}, 60_000);

test("the packed Screenshots check asks about new, deleted and changed pages in a Closeout, for each commit anew", async () => {
  const paths = ["/", "/new", "/old", "/same"];
  const work = await closeout("screenshots", { paths, approval: "human" });
  const file = await packed(work.db, join(root, "packages/plugin-screenshots"));
  expect(await plugins(work.db, "install", file)).toMatchObject({ code: 0 });
  const paws = await start(work.db);
  expect(paws.stages.map(({ plugin }) => plugin.definition)).toMatchObject([
    { kind: "extension", name: "screenshots" },
  ]);
  const [white, dark] = [0xffffff, 0x222222].map((rgb) => screenshotPng(100, 100, [], rgb));
  const site = (on: "base" | "head", path: string): [number, unknown, Uint8Array] => [
    path === (on === "base" ? "/new" : "/old") ? 404 : 200,
    null,
    on === "head" && path === "/" ? dark! : white!,
  ];
  const asked = await check(site);
  expect(asked).toMatchObject({
    state: "missing",
    message: "These pages look different. Is that right?",
    stage: { displayName: "Screenshot comparison", visualReview: true, approval: { draw: true } },
  });
  expect(asked!.stage!.approval!.show.map(({ kind, title }) => `${kind} ${title}`)).toEqual([
    "text What changed",
    ...["desktop", "phone"].flatMap((size) => [
      `compare / (${size})`,
      `image /new (${size}): new page`,
      `image /old (${size}): deleted page`,
    ]),
  ]);
  // Why: The same pictures on another commit are another question.
  work.next();
  const again = await check(site);
  expect(again).toMatchObject({ state: "missing", stage: { visualReview: true } });
  expect(again!.stage!.approval!.digest).not.toBe(asked!.stage!.approval!.digest);
  work.next();
  expect(await check(() => [200, null, white])).toMatchObject({ state: "passed" });
  work.next();
  expect(
    await check((on) => [200, null, on === "head" ? new Uint8Array([1]) : white]),
  ).toMatchObject({ state: "invalid" });

  async function check(read: Parameters<typeof work.check>[1]) {
    return (await work.check(paws, read)).look;
  }
}, 60_000);

test("the packed Agent pictures check asks about the files the agent recorded for this commit, and only those", async () => {
  const proof = `  - id: visual-proof
    kind: evidence
    gate: beforePR
    paths: ["web/**"]
`;
  const work = await closeout("agent-pictures", { evidence: "visual-proof", preview: true }, proof);
  const file = await packed(work.db, join(root, "packages/plugin-agent-pictures"));
  expect(await plugins(work.db, "install", file)).toMatchObject({ code: 0 });
  const paws = await start(work.db);
  const look = () =>
    work.check(paws, () => {
      throw new Error("The check opened a page");
    });

  // Why: Nothing under web/ changed, so the evidence check is skipped and nobody is asked.
  expect(await look()).toMatchObject({ proof: { state: "skipped" }, look: { state: "passed" } });

  const old = work.next({ "web/page.html": "one" });
  const nothing = await look();
  expect(nothing.proof).toMatchObject({ state: "failed" });
  expect(nothing.proof!.message).toStartWith("0 of 1 screenshot or video published.");
  expect(nothing.look).toMatchObject({ state: "waiting", message: "waiting for visual-proof" });

  await work.record("b", { createdAt: NOW + 1 });
  await work.record("a", { createdAt: NOW + 2, displayName: "Menu", mediaType: "video/webm" });
  await insertQueuedItem(work.db, { id: "other", branchName: "paws/other" });
  await work.record("foreign", { itemId: "other", runId: "other-run" });
  const asked = await look();
  expect(asked.look).toMatchObject({
    state: "missing",
    message: "Does this look right?",
    stage: { displayName: "Agent pictures", visualReview: true, approval: { draw: true } },
  });
  expect(titles(asked)).toEqual(["image b.png", "video Menu", "preview Live preview"]);

  // Why: A picture of an older commit never stands in for one of this commit, also when nothing under web/ changed since.
  work.next({ "README.md": "two" });
  await work.record("late", { headCommit: old, createdAt: NOW + 3 });
  expect(await look()).toMatchObject({ proof: { state: "failed" }, look: { state: "waiting" } });
  await work.record("c", { createdAt: NOW + 4 });
  const again = await look();
  expect(titles(again)).toEqual(["image c.png", "preview Live preview"]);
  expect(again.look!.stage!.approval!.digest).not.toBe(asked.look!.stage!.approval!.digest);

  function titles(result: Awaited<ReturnType<typeof work.check>>) {
    return result.look?.stage?.approval?.show.map(({ kind, title }) => `${kind} ${title}`);
  }
}, 60_000);

test("the packed High-risk files check asks about its own files, keeps an answer while they stay the same, and goes by clean reviews only where the policy says so", async () => {
  const review = `  - id: security-review
    kind: review
    gate: beforePR
    skill: .agents/skills/security/SKILL.md
    failOn: P1
    independence:
      differentSession: true
      differentModel: true
`;
  let severity: "P2" | "P3" | null = null;
  const setup = async (byReviews: boolean) => {
    const work = await closeout(
      "high-risk",
      { approve_when_reviews_are_clean: byReviews },
      review,
      {
        more: '    paths: ["src/auth/**"]\n    after: [security-review]\n',
        files: { ".agents/skills/security/SKILL.md": "Review the change.\n" },
        reviewer: {
          async review(request) {
            return {
              ...{ session: "review", model: "review", provider: "review" },
              findings: severity
                ? [
                    {
                      severity,
                      location: "src/auth/session.ts:1",
                      explanation: "Long session",
                      evidence: request.itemId ?? "review",
                    },
                  ]
                : [],
            };
          },
        },
      },
    );
    const file = await packed(work.db, join(root, "packages/plugin-high-risk"));
    expect(await plugins(work.db, "install", file)).toMatchObject({ code: 0 });
    const paws = await start(work.db);
    const look = async () =>
      (
        await work.check(paws, () => {
          throw new Error("The check opened a page");
        })
      ).look!;
    return { ...work, look };
  };
  const shown = (look: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["look"]>>) =>
    look.stage?.approval?.show.map((entry) => (entry.kind === "text" ? entry.text : entry.kind));

  const manual = await setup(false);
  manual.next({ "README.md": "one" });
  expect(await manual.look()).toMatchObject({ state: "skipped" });
  const at = manual.next({ "src/auth/session.ts": "ttl = 60", "src/shop.ts": "shop" });
  const asked = await manual.look();
  expect(asked.state).toBe("missing");
  expect(shown(asked)).toEqual(["src/auth/session.ts (added)"]);
  await manual.db.run((q) =>
    q.exec(
      q.orm.insert(q.t.visualReview).values({
        ...{ questionId: "q-1", itemId: "item", checkId: "look", evidenceIds: [], createdAt: NOW },
        ...{ outcome: "accepted", answeredBy: "ada", answeredAt: NOW, headCommit: at },
        approval: asked.stage!.approval,
      }),
    ),
  );
  expect(await manual.look()).toMatchObject({ state: "passed" });
  manual.next({ "src/shop.ts": "a fix elsewhere" });
  expect(await manual.look()).toMatchObject({ state: "passed" });
  manual.next({ "src/auth/session.ts": "ttl = 5" });
  expect(await manual.look()).toMatchObject({ state: "missing" });
  manual.next({ "src/auth/session.ts": "ttl = 60" });
  expect(await manual.look()).toMatchObject({ state: "passed" });
  manual.next({ "src/auth/other.ts": "other" });
  expect(shown(await manual.look())).toEqual([
    "src/auth/other.ts (added)\nsrc/auth/session.ts (added)",
  ]);

  const automatic = await setup(true);
  automatic.next({ "src/auth/session.ts": "ttl = 60" });
  severity = "P3";
  expect(await automatic.look()).toMatchObject({ state: "passed" });
  severity = "P2";
  automatic.next({ "src/auth/session.ts": "ttl = 90" });
  const found = await automatic.look();
  expect(found.state).toBe("missing");
  expect(shown(found)).toEqual([
    "src/auth/session.ts (added)",
    "security-review reported a P2 finding.",
  ]);
}, 120_000);

test("the packed Security scan runs only its own programs in a Closeout, sends a new secret back and blocks when one fails", async () => {
  const work = await closeout("security-scan", {});
  const file = await packed(work.db, join(root, "packages/plugin-security-scan"));
  expect(await plugins(work.db, "install", file)).toMatchObject({ code: 0 });
  const paws = await start(work.db);
  const ran: string[] = [];
  const secret = JSON.stringify([
    { File: "src/config.ts", RuleID: "generic-api-key", StartLine: 4, Commit: "" },
  ]);
  const scan = (found: "base" | "head" | "both" | "neither", failed?: Error) =>
    work.check(
      paws,
      () => {
        throw new Error("The check opened a page");
      },
      {
        async run(tool, { on, args }) {
          if (failed) throw failed;
          ran.push(`${tool.name} ${tool.version} ${on}`);
          const hit = args[0] === "dir" && (found === "both" || found === on);
          return { exitCode: hit ? 1 : 0, stdout: hit ? secret : "[]", stderr: "", files: [] };
        },
      },
    );

  expect((await scan("head")).look).toMatchObject({
    state: "failed",
    stage: { findings: [{ location: "src/config.ts:4" }] },
  });
  expect([...new Set(ran)]).toEqual(["gitleaks 8.30.1 base", "gitleaks 8.30.1 head"]);
  work.next();
  expect((await scan("both")).outcome).toBe("accepted");
  work.next();
  const reason = "The check tool checksum did not match.";
  expect((await scan("neither", new Error(reason))).outcome).toBe("blocked");
}, 60_000);

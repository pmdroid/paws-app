import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supportedLanguages, languageRunners } from "../src/plugins";
import { languageCatalog } from "../src/plugins/languages";
import {
  createFakeNpmRegistry,
  createPluginPackages,
  createLanguageSupport,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { createGitRemote } from "./git-remote";
import { createFakeRepositoryAccess } from "../src/git";
import { languageRepositoryReader } from "../src/loop";
import { tempStore } from "./pglite";
import { pluginPackagesSteps, setWorkspacePluginSwitchSteps } from "../src/db";
import { missingToolchainQuestion } from "../src/runner-worker/toolchain";
import { parseToolchainQuestion } from "../src/runner-protocol";
import { withLanguageSelection } from "../src/closeout-spec";
import { runTestCheck, planTestSelection } from "../src/closeout-spec/tests";

const mixed = [
  "apps/web/package.json",
  "apps/web/src/app.ts",
  "services/one/pyproject.toml",
  "more/python/pyproject.toml",
];
test("language metadata detects mixed roots deterministically and does not trust dependency, generated or fixture files", () => {
  const files = [
    ...mixed,
    "node_modules/plugin/go.mod",
    "target/a.rs",
    "test/fixtures/Gemfile",
    "../../Gemfile",
    "x/../Cargo.toml",
    "vendor/go.mod",
    "../bad.rb",
    "build/foo.py",
  ];
  const matches = supportedLanguages.detect(files);
  expect(matches).toEqual(supportedLanguages.detect(files.toReversed()));
  expect(matches.map(({ id, roots }) => [id, roots])).toEqual([
    ["javascript", ["apps/web"]],
    ["python", ["more/python", "services/one"]],
  ]);
  expect(
    supportedLanguages
      .detect(["main.go", "a.rs", "b.rb", "src/index.ts", "setup.py"])
      .map((m) => m.id),
  ).toEqual(["go", "javascript", "python", "ruby", "rust"]);
  expect(supportedLanguages.detect(["docs/demo.md", "vendor/api.ts", "src/a.d.ts"])).toEqual([]);
  const first = languageRunners[0]!.language;
  expect(() => languageCatalog([first, { ...first, id: "other" }])).toThrow(
    "Duplicate language selector",
  );
  expect(() => languageCatalog([first, { ...first, id: "other", selectors: [] }])).toThrow(
    "Ambiguous language marker",
  );
});

test("the automatic installer activates only the matching packages on the first run, deduplicates, persists and honors opt-out", async () => {
  const { db, close } = await tempStore();
  const folder = mkdtempSync(join(tmpdir(), "paws-languages-"));
  try {
    const { workspace, userId } = await workspaceWithRunners(db);
    const actor = { workspaceId: workspace.id, userId };
    const packages = createPluginPackages({
      store: db,
      registry: createFakeNpmRegistry().registry,
    });
    const start = () => startInstalledPlugins({ store: db, off: false, folder });
    const installed = await start();
    let commit = "base",
      files = mixed,
      reads = 0;
    let now = 0,
      attempts = 0;
    const setup = (running: typeof installed) =>
      createLanguageSupport({
        store: db,
        packages: {
          async installOwn(kind, id) {
            if (id === "go" && ++attempts === 1) throw new Error("package unavailable");
            return packages.installOwn(kind, id);
          },
        },
        now: () => now,
        installed: running,
        async read(name, base, _signal, previous) {
          if (name === "unavailable") throw new Error("offline");
          const trusted = base ?? commit;
          if (trusted === previous?.commit) return previous;
          reads++;
          return { commit: trusted, matches: supportedLanguages.detect(files) };
        },
      });
    const support = setup(installed);
    const prepare = () => support.prepare("org/repo");
    const two = supportedLanguages.detect(mixed);
    expect(await Promise.all([prepare(), prepare()])).toEqual([two, two]);
    expect(reads).toBe(1);
    const rows = await db.run(pluginPackagesSteps);
    expect(rows.map((r) => [r.pluginId, r.installedBy]).sort()).toEqual([
      ["javascript", "Paws"],
      ["python", "Paws"],
    ]);
    expect((await support.status(workspace.id)).python).toContain("2 project roots");
    expect(await support.status("other")).toEqual({});
    expect(await support.prepare("unavailable")).toEqual([]);
    expect(await prepare()).toEqual(two);
    const restarted = setup(await start());
    expect(await restarted.prepare("org/repo")).toEqual(two);
    await db.transaction((q) =>
      setWorkspacePluginSwitchSteps(
        q,
        actor,
        { id: "language:python", enabled: false, expectedRevision: 0 },
        Date.now(),
      ),
    );
    expect((await prepare()).map((m) => m.id)).toEqual(["javascript"]);
    await packages.remove(actor, "@pmdroid/paws-plugin-language-javascript");
    await installed.sync();
    expect(await prepare()).toEqual([]);
    expect((await db.run(pluginPackagesSteps)).map((r) => r.pluginId)).toEqual(["python"]);
    commit = "updated";
    files = ["tools/go.mod", "tools/a.go"];
    expect(await prepare()).toEqual([]);
    expect(await prepare()).toEqual([]);
    expect(attempts).toBe(1);
    expect((await support.status(workspace.id)).go).toContain("Retry");
    now += 300_001;
    expect((await prepare()).map((m) => m.id)).toEqual(["go"]);
    expect(attempts).toBe(2);
    expect(await setup({ ...installed, off: true }).prepare("org/repo")).toEqual([]);
    expect((await db.run(pluginPackagesSteps)).map((r) => r.pluginId).sort()).toEqual([
      "go",
      "python",
    ]);
  } finally {
    await close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60000);

test("toolchain suggestions come from enabled project roots and preserve Bun-only, explicit Node, Ruby and Python behavior", () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-language-tools-"));
  try {
    const files: Record<string, string> = {
      "bun.lock": "",
      "apps/web/package.json": "{}",
      "api/pyproject.toml": "",
      "pkg/Gemfile": "",
      "rust/Cargo.toml": "",
      "cli/go.mod": "",
      ".tool-versions": "",
    };
    for (const [path, body] of Object.entries(files)) {
      const target = join(dir, path);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, body);
    }
    const path = join(dir, "empty-bin");
    mkdirSync(path);
    const matches = supportedLanguages.detect(Object.keys(files));
    const question = () =>
      parseToolchainQuestion(missingToolchainQuestion(dir, path, matches) ?? "");
    expect(question()?.file).toBe(".tool-versions");
    expect(
      question()
        ?.entries.map((e) => e.name)
        .sort(),
    ).toEqual(["bun", "go", "python", "ruby", "rust"]);
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({ engines: { node: ">=22.4" } }),
    );
    expect(question()?.entries).toContainEqual({ name: "node", version: "22.4.0" });
    symlinkSync(process.execPath, join(path, "python3"));
    expect(question()?.entries.map((e) => e.name)).not.toContain("python");
    expect(missingToolchainQuestion(dir, path, [])).toBeUndefined();
    expect(
      missingToolchainQuestion(dir, path, [{ id: "go", version: "unknown", roots: ["cli"] }]),
    ).toBeUndefined();
    symlinkSync(tmpdir(), join(dir, "outside"));
    expect(
      missingToolchainQuestion(dir, path, [
        { id: "go", version: "0.1.0", roots: ["outside", "../"] },
      ]),
    ).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing, mismatched and disabled language support preserves full checks and cannot turn failed commands green", async () => {
  const matches = supportedLanguages.detect(["Cargo.toml"]);
  await Promise.all(
    [
      [],
      matches.map((m) => ({ ...m, version: "0.0.0" })),
      matches.map((m) => ({ ...m, id: "unknown" })),
    ].map((list) =>
      withLanguageSelection(list, async () => {
        const invocations: string[][] = [];
        const result = await runTestCheck({
          item: {
            id: "rust",
            kind: "command",
            gate: "beforePR",
            exec: ["cargo", "test"],
            timeoutSeconds: 30,
            select: { runner: "cargo" },
          },
          cwd: process.cwd(),
          base: "base",
          head: "head",
          env: {},
          execute: async ({ argv }) => {
            invocations.push(argv);
            return { code: 1, timedOut: false };
          },
        });
        expect(result.ok).toBe(false);
        expect(result.selection.mode).toBe("full");
        expect(result.selection.reasons[0]).toContain("No active compatible language plugin");
        expect(invocations).toEqual([["cargo", "test", "--workspace"]]);
      }),
    ),
  );
});

test("the hosted reader only lists a resolved trusted commit and refreshes evidence on a new revision", async () => {
  const calls: string[] = [];
  let current = "trusted";
  const read = languageRepositoryReader(createFakeRepositoryAccess({}), () => ({
    files: {
      async resolve(_repo, ref) {
        expect(ref).toBeNull();
        return { state: "ready", value: { commit: current } };
      },
      async list(_repo, commit) {
        calls.push(commit);
        const paths =
          commit === "trusted" ? ["ui/bun.lock", "app/a.py"] : ["svc/go.mod", "cli/go.mod"];
        return { state: "ready", value: paths.map((path) => ({ path, object: "id", size: 0 })) };
      },
    },
  }));
  const signal = new AbortController().signal;
  const first = await read("org/project", undefined, signal);
  expect(first.evidence).toEqual({ javascript: ["bun.lock"], python: ["*.py"] });
  expect(await read("org/project", undefined, signal, first)).toBe(first);
  current = "updated";
  const changed = await read("org/project", undefined, signal, first);
  expect(changed.matches).toEqual(supportedLanguages.detect(["svc/go.mod", "cli/go.mod"]));
  expect(calls).toEqual(["trusted", "updated"]);
});

test("the local reader uses the authorized base even if the candidate adds a new language", async () => {
  const repo = createGitRemote({
    "module/pyproject.toml": "invalid TOML",
    "lib/package.json": "broken",
  });
  try {
    repo.run(["checkout", "-qb", "candidate"]);
    repo.commit({ "Cargo.toml": "remote = 'untrusted'" });
    const access = createFakeRepositoryAccess({ "local:one": repo.dir });
    const read = languageRepositoryReader(access, () => {
      throw new Error("unexpected hosted call");
    });
    const signal = new AbortController().signal;
    const first = await read("local:one", repo.start, signal);
    expect(first.matches.map((m) => m.id)).toEqual(["javascript", "python"]);
    expect(await read("local:one", undefined, signal, first)).toBe(first);
    access.answers.read = { state: "refused", message: "access removed" };
    await expect(read("local:one", repo.start, signal, first)).rejects.toThrow("access removed");
  } finally {
    repo.remove();
  }
});

test("bounded scans keep source-only siblings and refuse oversized job payloads", () => {
  const files = ["api/pyproject.toml", "api/src/example.py", "tools/app.py"];
  expect(supportedLanguages.detect(files)[0]?.roots).toEqual(["api", "tools"]);
  expect(supportedLanguages.detect(files.toReversed())).toEqual(supportedLanguages.detect(files));
  expect(() =>
    supportedLanguages.detect(
      Array.from({ length: 90 }, (_, i) => i + "a".repeat(380) + "/Gemfile"),
    ),
  ).toThrow("runner job limit");
  expect(() =>
    supportedLanguages.detect(Array.from({ length: 129 }, (_, i) => i + "/Gemfile")),
  ).toThrow("Too many");
});

test("matching jobs agree on preview and execution while a concurrent unconfigured job runs every test", async () => {
  const files = {
    "package.json": "{}",
    "app.ts": "export const answer = 1;",
    "app.test.ts":
      'import { answer } from "./app"; import {expect,test} from "bun:test"; test("changed",()=>expect(answer).toBe(2));',
    "other.test.ts":
      'import {expect,test} from "bun:test"; test("unrelated",()=>expect(1).toBe(0));',
    "service/pyproject.toml": "",
  };
  const repo = createGitRemote(files);
  try {
    const head = repo.commit({ "app.ts": "export const answer = 2;" });
    const input = {
      item: {
        id: "unit",
        kind: "command" as const,
        gate: "beforePR" as const,
        exec: ["bun", "test"],
        timeoutSeconds: 30,
        select: { runner: "bun" as const },
      },
      cwd: repo.dir,
      base: repo.start,
      head,
      env: { PATH: process.env.PATH ?? "" },
    };
    const matches = supportedLanguages.detect(Object.keys(files));
    const run = (languages: typeof matches) =>
      withLanguageSelection(languages, async () => {
        const preview = await planTestSelection(input);
        const result = await runTestCheck({
          ...input,
          execute: async ({ argv, cwd }) => {
            const job = Bun.spawn(argv, {
              cwd,
              env: input.env,
              stdout: "ignore",
              stderr: "ignore",
            });
            return { code: await job.exited, timedOut: false };
          },
        });
        expect(result.selection).toMatchObject(preview!);
        return result;
      });
    const [active, disabled] = await Promise.all([
      run(matches),
      run(matches.filter((m) => m.id !== "javascript")),
    ]);
    expect(active.ok).toBe(true);
    expect(active.selection).toMatchObject({ mode: "selected", targets: ["app.test.ts"] });
    expect(disabled.ok).toBe(false);
    expect(disabled.selection.mode).toBe("full");
    expect(disabled.failures[0]?.file).toBe("other.test.ts");
  } finally {
    repo.remove();
  }
}, 60000);

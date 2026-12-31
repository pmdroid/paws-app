import { expect, test } from "bun:test";
import { installStage } from "../src/loop/stage-context";
import {
  definePlugin,
  type CheckExtension,
  type CheckParts,
  type Site,
  type ObservationHandle,
  type StageTool,
} from "../src/plugins";
import { attempt, stage, stageFixture } from "./stage-fixture";

const download = { url: "https://example.com/check", sha256: "a".repeat(64) };
const declaration: StageTool = {
  name: "check",
  version: "1.0.0",
  downloads: { x64: download, arm64: download },
};
const pass = { kind: "pass", evidence: [] } as const;

test("a stage can run only a tool it declared against base and head", async () => {
  const calls: string[] = [];
  const plugin = stage(["runTool"], async (_, context) => {
    for (const on of ["base", "head"] as const) {
      const result = await context.runTool({ tool: "check", on, args: ["--json"] });
      expect(result.stdout).toBe(on);
    }
    return pass;
  });
  const host = {
    ...stageFixture().host,
    tools: {
      async run(tool: StageTool, request: { on: string }) {
        expect(tool).toEqual(declaration);
        calls.push(request.on);
        return { exitCode: 0, stdout: request.on, stderr: "", files: [] };
      },
    },
  };
  const configured = { ...plugin, definition: { ...plugin.definition, tools: [declaration] } };
  expect(await installStage(configured)(attempt, host)).toEqual(pass);
  expect(calls).toEqual(["base", "head"]);
  await expect(installStage(plugin)(attempt, host)).rejects.toThrow("Undeclared stage tool");
});

test("an extension's check runs only the programs in its own manifest", async () => {
  const runs: unknown[] = [];
  const host = {
    ...stageFixture().host,
    tools: {
      async run(tool: StageTool, request: object) {
        runs.push([tool, request]);
        return { exitCode: 0, stdout: "{}", stderr: "", files: [] };
      },
    },
  };
  const run = (tool: string, needs: CheckExtension["definition"]["needs"] = ["programs"]) =>
    installStage({
      definition: {
        ...{ kind: "extension", name: "scan", apiVersion: 1, implementationVersion: "1" },
        ...{ needs, tools: [declaration], configSchema: true },
      },
      check: {
        async run(paws) {
          const { programs } = paws as CheckParts;
          await programs.run({ tool, on: "head", args: ["--json"] });
          return pass;
        },
      },
    })(attempt, host);
  expect(await run("check")).toEqual(pass);
  expect(runs).toEqual([[declaration, { tool: "check", on: "head", args: ["--json"] }]]);
  await expect(run("other")).rejects.toThrow("Undeclared stage tool");
  await expect(run("check", [])).rejects.toThrow();
  expect(runs).toHaveLength(1);
});

test("page visits use only handles from this invocation and stay within bounds", async () => {
  const calls: string[] = [];
  const host = {
    ...stageFixture().host,
    pages: {
      async launch(on: string) {
        calls.push(on);
        return Object.freeze({}) as ObservationHandle;
      },
      async visit() {
        calls.push("visit");
        return [];
      },
      async close() {
        calls.push("close");
      },
    },
  };
  const plugin = stage(["launchTrustedCandidate", "visitPages"], async (_, context) => {
    const handle = await context.launchTrustedCandidate("base");
    const request = { handle, paths: ["/"], script: "1", viewport: { width: 1440, height: 900 } };
    await context.visitPages(request);
    await context.visitPages({ ...request, paths: ["//evil.example"] });
    return pass;
  });
  await expect(installStage(plugin)(attempt, host)).rejects.toThrow(
    "Page visit exceeds its limits",
  );
  expect(calls).toEqual(["base", "visit", "close"]);
  const foreign = stage(["visitPages"], async (_, context) => {
    await context.visitPages({
      handle: {} as ObservationHandle,
      paths: ["/"],
      script: "1",
      viewport: { width: 1440, height: 900 },
    });
    return pass;
  });
  await expect(installStage(foreign)(attempt, host)).rejects.toThrow("Invalid observation handle");
});

test("an extension gets only the parts it declared, within the limits of every check", async () => {
  const { host, drafts, controller } = stageFixture();
  const visits: string[][] = [];
  const pages = {
    async launch() {
      return Object.freeze({}) as ObservationHandle;
    },
    async visit({ paths }: { paths: readonly string[] }) {
      visits.push([...paths]);
      return [];
    },
    async close() {},
  };
  const run = (
    check: CheckExtension["check"]["run"],
    needs: CheckExtension["definition"]["needs"],
  ) =>
    installStage({
      definition: definePlugin({
        ...{ kind: "extension", name: "look", apiVersion: 1, implementationVersion: "1" },
        ...{ needs, configSchema: true },
      }),
      check: { run: check },
    })(attempt, { ...host, pages, checkId: "listed-check" });

  await run(async (paws, input) => {
    expect(Object.keys(paws)).toEqual(["signal"]);
    expect(Object.isFrozen(paws) && Object.isFrozen(input)).toBe(true);
    expect(input).toEqual({
      ...{ itemId: "item", checkId: "listed-check", attemptId: "run", round: 1, config: {} },
      ...{ repository: "acme/widgets", base: attempt.base, head: attempt.head },
    });
    return pass;
  }, []);

  const page = { script: "1", viewport: { width: 1440, height: 900 } };
  const refused = async (
    message: string,
    use: (site: CheckParts["browser"], home: Site) => unknown,
  ) =>
    expect(
      run(
        async (paws) => {
          const { browser } = paws as CheckParts;
          await use(browser, await browser.open("base"));
          return pass;
        },
        ["browser"],
      ),
    ).rejects.toThrow(message);
  const paths = Array.from({ length: 20 }, (_, index) => `/${index}`);
  await refused("limit", async (browser) => {
    await browser.open("head");
    await browser.open("head");
  });
  const many = "Page visit exceeds its limits";
  await refused(many, (browser, site) => browser.visit(site, { ...page, paths: [...paths, "/x"] }));
  await refused(many, (browser, site) =>
    browser.visit(site, { ...page, paths, script: "x".repeat(1024 * 1024 + 1) }),
  );
  visits.length = 0;
  await refused(many, async (browser, site) => {
    for (let round = 0; round < 9; round++) await browser.visit(site, { ...page, paths });
  });
  expect(visits.flat()).toHaveLength(160);

  const stored = await run(
    async (paws) => {
      const { evidence, browser } = paws as CheckParts;
      expect(browser).toBeUndefined();
      return { kind: "pass", evidence: [await evidence.store("Shelf", new Blob(["proof"]))] };
    },
    ["evidence"],
  );
  expect(stored).toMatchObject({ evidence: [{ id: "picture" }] });
  expect(drafts).toMatchObject([{ displayName: "Shelf" }]);
  await expect(
    run(async () => ({ kind: "pass", evidence: [{ id: "made-up" }] }) as never, ["evidence"]),
  ).rejects.toThrow();
  await expect(run(async () => ({ kind: "visual_review" }) as never, [])).rejects.toThrow(
    "unknown verdict",
  );
  const waits = run(({ signal }) => {
    controller.abort(new Error("Stopped"));
    expect(signal.aborted).toBe(true);
    return new Promise(() => {});
  }, []);
  await expect(waits).rejects.toThrow();
});

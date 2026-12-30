import { expect, test } from "bun:test";
import { join } from "node:path";
import { ALLOWED, namedPlugins, refusedNames, type NamedPlugin } from "./check-plugin-names";

const PLUGINS = { names: ["acme", "mcp"], labels: ["Acme Tracker", "Quiet"] };
const PATH = "src/dashboard/src/client/page.tsx";
const found = (source: string, path = PATH) =>
  namedPlugins(path, source, PLUGINS).map(({ line, name }) => `${line}:${name}`);

test("Paws names no plugin outside the allowed list, and every allowed name is still used", () => {
  const { exitCode, stderr } = Bun.spawnSync([
    "bun",
    join(import.meta.dir, "check-plugin-names.ts"),
  ]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  for (const { reason } of ALLOWED) expect(reason).not.toBe("");
});

test("code that compares, shows or keys on a plugin is refused with its line", () => {
  expect(found('\nif (plugin.name === "acme") show();')).toEqual(["2:acme"]);
  expect(found('const id = "issue-provider:acme";')).toEqual(["1:acme"]);
  expect(found('open("acme.sync");')).toEqual(["1:acme"]);
  expect(found("const text = `<p>\n  Connect Acme Tracker first ${name}</p>`;")).toEqual([
    "2:Acme Tracker",
  ]);
  expect(found("const Page = () => <p>Fill in for Quiet</p>;")).toEqual(["1:Quiet"]);
  expect(found("const row = { acme: true };")).toEqual(["1:acme"]);
  expect(found("const about = /Acme Tracker/;")).toEqual(["1:Acme Tracker"]);
});

test("comments, other words, tests and fixtures are fine", () => {
  expect(found('// Acme Tracker\n/* "acme" */\nconst name = "acmecorp";')).toEqual([]);
  expect(found('const text = "Quietly acme-like";')).toEqual([]);
  expect(found('const word = "mcp";')).toEqual([]);
  expect(found('const id = "agent-tool:mcp";')).toEqual(["1:mcp"]);
  expect(found('const name = "acme";', "src/settings/page.test.ts")).toEqual([]);
  expect(found('const name = "acme";', "src/dashboard/test/fixtures.ts")).toEqual([]);
});

test("an allowed name counts for its file only, and one without a match is unused", () => {
  const one: NamedPlugin = { path: PATH, line: 1, name: "acme", content: "" };
  const other = { ...one, path: "src/settings/page.ts" };
  const allowed = [
    { path: PATH, name: "acme", reason: "test" },
    { path: PATH, name: "Quiet", reason: "test" },
  ];
  expect(refusedNames([one, other], allowed)).toEqual({ refused: [other], unused: [allowed[1]!] });
});

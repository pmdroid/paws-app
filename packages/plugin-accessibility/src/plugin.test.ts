import { expect, test } from "bun:test";
import type { CheckInput, CheckParts, JsonValue, Side, Site } from "../../../src/plugins/api";
import plugin from "./index";

const { check } = plugin();
const old = { rule: "button-name", impact: "serious", element: '["#old"]', help: "Add a label" };
const severe = { ...old, element: '["#new"]' };
const minor = { ...old, impact: "minor", element: '["#minor"]' };
const makeInput = (pages: string[]): CheckInput => ({
  itemId: "item",
  checkId: "a11y",
  attemptId: "attempt",
  round: 1,
  repository: "test/repo",
  base: "base",
  head: "head",
  config: { pages },
});

function fixture(read: (side: Side, path: string) => [number, JsonValue]) {
  const calls: { side: Side; viewport: number; scheme?: string }[] = [];
  const files: { displayName: string; source: Blob }[] = [];
  const sites = { base: {} as Site, head: {} as Site };
  const paws: Pick<CheckParts, "browser" | "evidence"> & { signal: AbortSignal } = {
    signal: new AbortController().signal,
    browser: {
      async open(side) {
        return sites[side];
      },
      async visit(site, { paths, viewport, colorScheme, script }) {
        const side = site === sites.base ? "base" : "head";
        expect(script).toContain("axe.run()");
        calls.push({ side, viewport: viewport.width, scheme: colorScheme });
        return paths.map((path) => {
          const [status, result] = read(side, path);
          return {
            path,
            status,
            result,
            screenshot: new Blob(["fixture-image"], { type: "image/png" }),
            browser: "Google Chrome 156.0.8078.4",
          };
        });
      },
    },
    evidence: {
      async store(displayName, source) {
        files.push({ displayName, source });
        return { id: String(files.length), sha256: "fake" };
      },
    },
  };
  return { paws, calls, files };
}

test("all sizes and themes, new serious findings, existing and nonblocking findings", async () => {
  const f = fixture((side) => [200, side === "head" ? [old, severe, minor] : [old]]);
  const result = await check.run(f.paws, makeInput(["/"]));
  expect(result.kind).toBe("send_back");
  if (result.kind !== "send_back") throw new Error("Expected new severe findings");
  expect(result.findings).toHaveLength(4);
  expect(result.findings.every((finding) => finding.evidence.includes("#new"))).toBe(true);
  expect(f.calls).toHaveLength(8);
  expect(f.calls.map(({ side }) => side)).toEqual([
    "base",
    "base",
    "base",
    "base",
    "head",
    "head",
    "head",
    "head",
  ]);
  expect(new Set(f.calls.map(({ viewport, scheme }) => `${viewport}|${scheme}`)).size).toBe(4);
  expect(f.files.filter(({ displayName }) => displayName.endsWith(".png"))).toHaveLength(4);
  const report = await f.files.at(-1)!.source.text();
  expect(report).toContain("#minor");
  expect(report).toContain("existing");
  expect(JSON.parse(report)).toMatchObject({ browser: "Google Chrome 156.0.8078.4" });
});

test("a minor problem does not send work back", async () => {
  const f = fixture((side) => [200, side === "head" ? [old, minor] : [old]]);
  expect((await check.run(f.paws, makeInput(["/"]))).kind).toBe("pass");
});

test("new page with no base checks all findings", async () => {
  const f = fixture((side) => (side === "base" ? [404, null] : [200, [old]]));
  expect((await check.run(f.paws, makeInput(["/new"]))).kind).toBe("send_back");
});

test("auth-protected pages are reported but do not hide accessible pages", async () => {
  const f = fixture((_, path) => (path === "/private" ? [401, null] : [200, []]));
  expect((await check.run(f.paws, makeInput(["/", "/private"]))).kind).toBe("pass");
  expect(await f.files.at(-1)!.source.text()).toContain("sign-in required");
  expect((await check.run(f.paws, makeInput(["/private"]))).kind).toBe("blocked");
});

test("missing, failed, malformed and externally addressed pages never pass", async () => {
  for (const result of [
    [500, null],
    [404, null],
    [200, null],
  ] as const) {
    const f = fixture(() => [result[0], result[1]]);
    expect((await check.run(f.paws, makeInput(["/"]))).kind).toBe("blocked");
  }
  const f = fixture(() => [200, []]);
  expect((await check.run(f.paws, makeInput(["//outside.test"]))).kind).toBe("blocked");
  expect(f.calls).toHaveLength(0);
});

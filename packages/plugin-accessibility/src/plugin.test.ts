import { expect, test } from "bun:test";
import type {
  ObservationHandle,
  VerifyContext,
  VerifyInput,
  JsonValue,
} from "../../../src/plugins/api";
import plugin from "./index";

const scan = plugin();
const old = { rule: "button-name", impact: "serious", element: '["#old"]', help: "Add a label" };
const severe = { ...old, element: '["#new"]' };
const minor = { ...old, impact: "minor", element: '["#minor"]' };
const makeInput = (pages: string[]): VerifyInput => ({
  itemId: "item",
  brief: {
    source: null,
    issueId: "item",
    identifier: "P-1",
    title: "Fixture",
    description: null,
    acceptanceCriteria: null,
  },
  repository: "test/repo",
  branch: "test",
  base: "base",
  head: "head",
  policyDigest: "",
  scenarioDigest: "",
  config: { pages },
  attemptId: "attempt",
  round: 1,
});

function fixture(read: (on: "head" | "base", path: string) => [number, JsonValue]) {
  const calls: { on: string; viewport: number; scheme?: string }[] = [];
  const files: { displayName: string; source: Blob }[] = [];
  const handle = { base: {} as ObservationHandle, head: {} as ObservationHandle };
  const context: Pick<VerifyContext, "launchTrustedCandidate" | "visitPages" | "storeEvidence"> = {
    async launchTrustedCandidate(on = "head") {
      return handle[on];
    },
    async visitPages({ handle: token, paths, viewport, colorScheme, script }) {
      expect(script).toContain("axe.run()");
      const on = token === handle.base ? "base" : "head";
      calls.push({ on, viewport: viewport.width, scheme: colorScheme });
      return paths.map((path) => {
        const [status, result] = read(on, path);
        return {
          path,
          status,
          result,
          screenshot: new Blob(["fixture-image"], { type: "image/png" }),
        };
      });
    },
    async storeEvidence(artifact) {
      files.push(artifact);
      return { id: String(files.length), sha256: "fake" };
    },
  };
  return { context, calls, files };
}

test("all sizes and themes, new serious findings, existing and nonblocking findings", async () => {
  const f = fixture((on) => [200, on === "head" ? [old, severe, minor] : [old]]);
  const result = await scan.run(makeInput(["/"]), f.context);
  expect(result.kind).toBe("send_back");
  if (result.kind !== "send_back") throw new Error("Expected new severe findings");
  expect(result.findings).toHaveLength(4);
  expect(result.findings.every((finding) => finding.evidence.includes("#new"))).toBe(true);
  expect(f.calls).toHaveLength(8);
  expect(f.calls.map(({ on }) => on)).toEqual([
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
});

test("a minor problem does not send work back", async () => {
  const f = fixture((on) => [200, on === "head" ? [old, minor] : [old]]);
  expect((await scan.run(makeInput(["/"]), f.context)).kind).toBe("pass");
});

test("new page with no base checks all findings", async () => {
  const f = fixture((on) => (on === "base" ? [404, null] : [200, [old]]));
  expect((await scan.run(makeInput(["/new"]), f.context)).kind).toBe("send_back");
});

test("auth-protected pages are reported but do not hide accessible pages", async () => {
  const f = fixture((_, path) => (path === "/private" ? [401, null] : [200, []]));
  expect((await scan.run(makeInput(["/", "/private"]), f.context)).kind).toBe("pass");
  expect(await f.files.at(-1)!.source.text()).toContain("sign-in required");
  expect((await scan.run(makeInput(["/private"]), f.context)).kind).toBe("blocked");
});

test("missing, failed, malformed and externally addressed pages never pass", async () => {
  for (const result of [
    [500, null],
    [404, null],
    [200, null],
  ] as const) {
    const f = fixture(() => [result[0], result[1]]);
    expect((await scan.run(makeInput(["/"]), f.context)).kind).toBe("blocked");
  }
  const f = fixture(() => [200, []]);
  expect((await scan.run(makeInput(["//outside.test"]), f.context)).kind).toBe("blocked");
  expect(f.calls).toHaveLength(0);
});

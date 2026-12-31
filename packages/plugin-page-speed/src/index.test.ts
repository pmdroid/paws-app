import { expect, test } from "bun:test";
import type { ObservationHandle, VerifyContext, VerifyInput } from "../../../src/plugins/api";
import plugin from "./index";
import type { Sample } from "./measurements";

const input: VerifyInput = {
  itemId: "fixture",
  brief: {
    source: null,
    issueId: "fixture",
    identifier: "FIX-1",
    title: "Fixture page",
    description: null,
    acceptanceCriteria: null,
  },
  repository: "fixture/repository",
  branch: "change",
  base: "a".repeat(40),
  head: "b".repeat(40),
  policyDigest: "c".repeat(64),
  scenarioDigest: "d".repeat(64),
  attemptId: "fixture-attempt",
  round: 1,
  config: { paths: ["/report"] },
};

function fixture({
  baseStatus = 200,
  headStatus = 200,
  headBytes = 180_000,
  invalid = false,
}: { baseStatus?: number; headStatus?: number; headBytes?: number; invalid?: boolean } = {}) {
  const base = {} as ObservationHandle;
  const head = {} as ObservationHandle;
  const calls: string[] = [];
  const programs: string[] = [];
  const evidence: Blob[] = [];
  const context: Pick<VerifyContext, "launchTrustedCandidate" | "visitPages" | "storeEvidence"> = {
    async launchTrustedCandidate(on) {
      return on === "base" ? base : head;
    },
    async visitPages({ handle, paths, script }) {
      const before = handle === base;
      calls.push(before ? "base" : "head");
      programs.push(script);
      expect(script).toContain("performance.getEntriesByType");
      const scripts = before ? 100_000 : headBytes;
      const result: Sample = {
        scripts,
        styles: 100,
        images: 200,
        requests: 10,
        files: { "/report.js": scripts },
        mainContentMs: 100,
        scriptBlockingMs: 20,
      };
      return paths.map((path) => ({
        path,
        status: before ? baseStatus : headStatus,
        result: invalid ? null : result,
        screenshot: new Blob(),
        browser: "Google Chrome 156.0.8078.4",
      }));
    },
    async storeEvidence({ source }) {
      evidence.push(source);
      return { id: "speed-evidence", sha256: "a".repeat(64) };
    },
  };
  return { context, calls, evidence, programs };
}

test("the plugin alternates candidates five times and reports largest growth", async () => {
  const f = fixture();
  const result = await plugin().run(input, f.context);
  expect(f.calls).toEqual(Array.from({ length: 5 }, () => ["base", "head"]).flat());
  expect(result).toMatchObject({
    kind: "send_back",
    findings: [{ location: "/report", evidence: expect.stringContaining("/report.js") }],
    evidence: [{ id: "speed-evidence" }],
  });
  const stored = JSON.parse(await f.evidence[0]!.text());
  expect(stored.browser).toBe("Google Chrome 156.0.8078.4");
  expect(stored.pages[0].after.scripts).toBe(180_000);
});

test("a new page and a small growth do not block", async () => {
  expect(await plugin().run(input, fixture({ baseStatus: 404 }).context)).toMatchObject({
    kind: "pass",
  });
  expect(await plugin().run(input, fixture({ headBytes: 110_000 }).context)).toMatchObject({
    kind: "pass",
  });
});

test("failed or unavailable measurements block instead of passing", async () => {
  expect(await plugin().run(input, fixture({ headStatus: 500 }).context)).toMatchObject({
    kind: "blocked",
  });
  expect(await plugin().run(input, fixture({ invalid: true }).context)).toMatchObject({
    kind: "blocked",
  });
});

test("the exact browser script classifies resource URLs and MIME types", async () => {
  const f = fixture();
  await plugin().run(input, f.context);
  const browserScript = new Function(
    "performance",
    "PerformanceObserver",
    "location",
    "return " + f.programs[0]!,
  ) as (
    performance: { getEntriesByType: (type: string) => unknown[] },
    observers: { supportedEntryTypes: string[] },
    location: { origin: string },
  ) => Promise<Sample>;
  const origin = "http://localhost:3000";
  const entries = [
    { name: origin + "/main.js?cache=1", initiatorType: "other", encodedBodySize: 100 },
    { name: origin + "/chunk.mjs", initiatorType: "other", encodedBodySize: 50 },
    { name: origin + "/build", contentType: "text/javascript", encodedBodySize: 200 },
    { name: origin + "/style", contentType: "text/css; charset=utf-8", encodedBodySize: 20 },
    { name: origin + "/app.css", encodedBodySize: 30 },
    { name: origin + "/photo", contentType: "image/png", encodedBodySize: 40 },
  ];
  expect(
    await browserScript(
      { getEntriesByType: () => entries },
      { supportedEntryTypes: [] },
      { origin },
    ),
  ).toMatchObject({
    scripts: 350,
    styles: 50,
    images: 40,
    requests: 7,
    files: { "/main.js": 100, "/chunk.mjs": 50, "/build": 200 },
  });
});

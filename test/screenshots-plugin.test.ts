import { expect, test } from "bun:test";
import plugin from "../packages/plugin-screenshots/src/index";
import { screenshotPng } from "./png";
import { compareStageScreenshots } from "../src/loop/stage-image";
import { decodePng } from "../src/loop/screenshot-diff";
import type {
  VerifyInput,
  ObservationHandle,
  EvidenceDraft,
  VisitPagesRequest,
} from "../src/plugins/api";

type Context = Parameters<ReturnType<typeof plugin>["run"]>[1];
const base = new Blob([new Uint8Array(screenshotPng(100, 100))], { type: "image/png" });
const changed = new Blob(
  [new Uint8Array(screenshotPng(100, 100, [{ x: 2, y: 2, width: 50, height: 40, rgb: 0x111111 }]))],
  { type: "image/png" },
);
const tiny = new Blob(
  [new Uint8Array(screenshotPng(100, 100, [{ x: 2, y: 2, width: 1, height: 1, rgb: 0x111111 }]))],
  { type: "image/png" },
);

function fixture(head: Blob, statuses = [200, 200], approve = false, omit = false, pages = ["/"]) {
  const visits: VisitPagesRequest[] = [];
  const saved: EvidenceDraft[] = [];
  const progress: string[] = [];
  const launches: string[] = [];
  const handles = new Map<ObservationHandle, number>();
  const context: Context = {
    async launchTrustedCandidate(on) {
      launches.push(on!);
      const handle = {} as ObservationHandle;
      handles.set(handle, on === "base" ? 0 : 1);
      return handle;
    },
    async visitPages(request) {
      visits.push(request);
      const side = handles.get(request.handle)!;
      return omit
        ? []
        : request.paths.map((path) => ({
            path,
            status: statuses[side]!,
            screenshot: side === 0 ? base : head,
            result: null,
          }));
    },
    compareScreenshots: compareStageScreenshots,
    async storeEvidence(draft) {
      saved.push(draft);
      return { id: String(saved.length), sha256: "f".repeat(64) };
    },
    async reportProgress(note) {
      progress.push(note);
    },
  };
  const input = {
    config: { paths: pages, ignoreSelectors: [".clock"], approval: approve ? "human" : "report" },
  } as unknown as VerifyInput;
  return { visits, saved, progress, launches, run: () => plugin().run(input, context) };
}

test("captures both viewports; identical and tiny differences do not request approval", async () => {
  for (const screenshot of [base, tiny]) {
    const f = fixture(screenshot, [200, 200], true);
    expect(await f.run()).toEqual({ kind: "pass", evidence: [] });
    expect(f.launches).toEqual(["base", "head"]);
    expect(f.visits.map((v) => v.viewport.width)).toEqual([1440, 390, 1440, 390]);
    expect(
      f.visits.every(
        (v) => v.disableAnimations && v.fixedTime && v.ignoreSelectors?.includes(".clock"),
      ),
    ).toBe(true);
    expect(f.saved).toEqual([]);
  }
});

test("changed page stores before, after and marked difference using scoped evidence", async () => {
  const f = fixture(changed);
  expect(await f.run()).toMatchObject({
    kind: "pass",
    evidence: expect.arrayContaining([{ id: "6", sha256: "f".repeat(64) }]),
  });
  expect(f.saved.map((s) => s.displayName)).toEqual([
    "/ (desktop) — before",
    "/ (desktop) — after",
    "/ (desktop) — difference",
    "/ (phone) — before",
    "/ (phone) — after",
    "/ (phone) — difference",
  ]);
  const diff = decodePng(new Uint8Array(await f.saved[2]!.source.arrayBuffer()))!;
  const marked = (2 * 100 + 2) * 4;
  expect([...diff.rgba.subarray(marked, marked + 3)]).toEqual([255, 0, 96]);
  expect(f.progress[0]).toContain("20.00% changed");
});

test("human mode requests a decision and never silently passes a changed screen", async () => {
  const f = fixture(changed, [200, 200], true);
  expect(await f.run()).toMatchObject({
    kind: "visual_review",
    evidence: expect.arrayContaining([{ id: "6", sha256: "f".repeat(64) }]),
  });
  expect(f.saved).toHaveLength(6);
});

test("new and deleted pages are reported; errors or missing observations block", async () => {
  for (const statuses of [
    [404, 200],
    [200, 410],
  ]) {
    const f = fixture(changed, statuses);
    expect(await f.run()).toMatchObject({ kind: "pass" });
    expect(f.saved).toHaveLength(2);
    expect(f.progress[0]).toContain(statuses[0] === 404 ? "new page" : "deleted page");
  }
  for (const f of [
    fixture(changed, [200, 500]),
    fixture(changed, [404, 404]),
    fixture(changed, [200, 200], false, true),
  ]) {
    expect(await f.run()).toMatchObject({ kind: "blocked" });
  }
});

test("large configured page lists are split into bounded browser output batches", async () => {
  const pages = Array.from({ length: 7 }, (_, index) => "/" + index);
  const f = fixture(base, [200, 200], false, false, pages);
  expect(await f.run()).toEqual({ kind: "pass", evidence: [] });
  expect(f.visits).toHaveLength(12);
  expect(f.visits.map((visit) => visit.paths.length)).toEqual([3, 3, 1, 3, 3, 1, 3, 3, 1, 3, 3, 1]);
  expect(f.visits.every((visit) => visit.script === "null")).toBe(true);
});

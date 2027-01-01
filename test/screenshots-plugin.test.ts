import { expect, test } from "bun:test";
import plugin from "../packages/plugin-screenshots/src/index";
import { screenshotPng } from "./png";
import { parseApproval } from "../src/closeout-spec";
import { compareStageScreenshots } from "../src/loop/stage-image";
import { decodePng } from "../src/loop/screenshot-diff";
import type { CheckInput, CheckParts, Side, Site, Visit } from "../src/plugins/api";

const base = new Blob([new Uint8Array(screenshotPng(100, 100))], { type: "image/png" });
const changed = new Blob(
  [new Uint8Array(screenshotPng(100, 100, [{ x: 2, y: 2, width: 50, height: 40, rgb: 0x111111 }]))],
  { type: "image/png" },
);
const tiny = new Blob(
  [new Uint8Array(screenshotPng(100, 100, [{ x: 2, y: 2, width: 1, height: 1, rgb: 0x111111 }]))],
  { type: "image/png" },
);

type Setup = {
  statuses?: [base: number, head: number];
  approval?: "human" | "report";
  pages?: string[];
  omit?: boolean;
  compare?: CheckParts["compare"]["pictures"];
};

function fixture(head: Blob, setup: Setup = {}) {
  const { statuses = [200, 200], approval = "human", pages = ["/"], omit = false } = setup;
  const visits: (Visit & { side: Side })[] = [];
  const saved: { name: string; source: Blob }[] = [];
  const progress: string[] = [];
  const opened: Side[] = [];
  const sites = new Map<Site, Side>();
  const paws = {
    signal: new AbortController().signal,
    browser: {
      async open(side: Side) {
        opened.push(side);
        const site = {} as Site;
        sites.set(site, side);
        return site;
      },
      async visit(site: Site, request: Visit) {
        const side = sites.get(site)!;
        visits.push({ ...request, side });
        return omit
          ? []
          : request.paths.map((path) => ({
              path,
              status: statuses[side === "base" ? 0 : 1],
              screenshot: side === "base" ? base : head,
              result: null,
              browser: "Google Chrome 156.0.8078.4",
            }));
      },
    },
    compare: { pictures: setup.compare ?? compareStageScreenshots },
    evidence: {
      async store(name: string, source: Blob) {
        saved.push({ name, source });
        return file(saved.length);
      },
    },
    progress: {
      async report(note: string) {
        progress.push(note);
      },
    },
  };
  const input = {
    config: { paths: pages, ignoreSelectors: [".clock"], approval },
  } as unknown as CheckInput;
  return { visits, saved, progress, opened, run: () => plugin().check.run(paws, input) };
}
const file = (id: number) => ({ id: String(id), sha256: "f".repeat(64) });

test("captures both viewports of both sides; identical and tiny differences ask nobody", async () => {
  for (const screenshot of [base, tiny]) {
    const f = fixture(screenshot);
    expect(await f.run()).toEqual({ kind: "pass", evidence: [] });
    expect(f.opened).toEqual(["base", "head"]);
    expect(f.visits.map((v) => `${v.side} ${v.viewport.width}x${v.viewport.height}`)).toEqual([
      "base 1440x900",
      "base 390x844",
      "head 1440x900",
      "head 390x844",
    ]);
    expect(
      f.visits.every(
        (v) => v.disableAnimations && v.fixedTime && v.ignoreSelectors?.includes(".clock"),
      ),
    ).toBe(true);
    expect(f.saved).toEqual([]);
    expect(f.progress).toEqual(["No listed pages look different."]);
  }
});

test("a changed page asks with one before and after for each size, the differences marked", async () => {
  const f = fixture(changed);
  expect(await f.run()).toEqual({
    kind: "needs_approval",
    question: "These pages look different. Is that right?",
    show: [
      {
        kind: "text",
        title: "What changed",
        text: "/ (desktop): 20.00% changed\n/ (phone): 20.00% changed",
      },
      {
        ...{ kind: "compare", title: "/ (desktop)" },
        ...{ before: file(1), after: file(2), difference: file(3) },
      },
      {
        ...{ kind: "compare", title: "/ (phone)" },
        ...{ before: file(4), after: file(5), difference: file(6) },
      },
    ],
    draw: true,
  });
  expect(f.saved.map(({ name }) => name)).toEqual([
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
});

test("report mode never asks, keeps the pictures and says what changed", async () => {
  for (const [f, files] of [
    [fixture(changed, { approval: "report" }), 6],
    [fixture(changed, { approval: "report", statuses: [404, 200] }), 2],
  ] as const) {
    expect(await f.run()).toEqual({
      kind: "pass",
      evidence: Array.from({ length: files }, (_, index) => file(index + 1)),
    });
    expect(f.progress).toHaveLength(1);
  }
});

test("a new page shows only its picture after, a deleted page only the one before", async () => {
  for (const [statuses, what, picture] of [
    [[404, 200], "new page", changed],
    [[200, 410], "deleted page", base],
  ] as const) {
    const f = fixture(changed, { statuses: [...statuses] });
    expect(await f.run()).toMatchObject({
      kind: "needs_approval",
      show: [
        { kind: "text", text: `/ (desktop): ${what}\n/ (phone): ${what}` },
        { kind: "image", title: `/ (desktop): ${what}`, file: file(1) },
        { kind: "image", title: `/ (phone): ${what}`, file: file(2) },
      ],
    });
    expect(f.saved.map(({ source }) => source)).toEqual([picture, picture]);
  }
});

test("a page that can't be opened, is missing or can't be compared blocks with the reason", async () => {
  for (const [setup, reason] of [
    [{ statuses: [200, 500] }, "Couldn't open / (desktop): HTTP 200 / 500"],
    [{ statuses: [302, 200] }, "Couldn't open / (desktop): HTTP 302 / 200"],
    [{ statuses: [404, 404] }, "Page does not exist on either commit: / (desktop)"],
    [{ omit: true }, "Missing screenshot for / (desktop)"],
    [{ compare: async () => null }, "Could not compare / (desktop)"],
    [
      { compare: async () => ({ same: false, changed: 1, total: 2 }) },
      "Could not mark differences for / (desktop)",
    ],
  ] as [Setup, string][])
    for (const approval of ["human", "report"] as const)
      expect(await fixture(changed, { ...setup, approval }).run()).toEqual({
        kind: "blocked",
        reason,
      });
});

test("the longest list of pages, with long paths, still fits one request", async () => {
  const pages = Array.from({ length: 20 }, (_, index) => `/${index}/${"x".repeat(1000)}`);
  const verdict = await fixture(changed, { pages }).run();
  if (verdict.kind !== "needs_approval") throw new Error(verdict.kind);
  expect(verdict.show).toHaveLength(41);
  expect(parseApproval(verdict)).toMatchObject({ draw: true });
});

test("large configured page lists are split into bounded browser output batches", async () => {
  const pages = Array.from({ length: 7 }, (_, index) => "/" + index);
  const f = fixture(base, { pages });
  expect(await f.run()).toEqual({ kind: "pass", evidence: [] });
  expect(f.visits.map((visit) => visit.paths.length)).toEqual([3, 3, 1, 3, 3, 1, 3, 3, 1, 3, 3, 1]);
  expect(f.visits.every((visit) => visit.script === "null")).toBe(true);
});

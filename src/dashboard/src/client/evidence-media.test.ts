import { expect, test } from "bun:test";
import type { StatusEvidence } from "../contract";
import { Window } from "happy-dom";
import { createEvidenceList, createEvidenceMedia, galleryHtml } from "./evidence-media";
import { evidencePageHref, renderEvidenceGallery, renderEvidencePage } from "./evidence";

const HEAD = "7439e989".padEnd(40, "0");
const SCREENS = [
  "Runner card with three sessions · desktop",
  "Runner card with three sessions · 390 px",
  "Idle runner card · desktop",
  "Idle runner card · 390 px",
];
const PUBLISHED = [
  "2026-10-23T15:35:00.000Z",
  "2026-10-23T16:15:00.000Z",
  "2026-10-23T17:56:00.000Z",
];

function shot(id: string, displayName: string, publishedAt: string, headCommit = HEAD) {
  return {
    id,
    itemId: "PAS-545",
    runId: "run",
    checkId: "visual-proof",
    attempt: 1,
    kind: "image",
    mediaType: "image/png",
    displayName,
    sizeBytes: 2048,
    headCommit,
    publishedAt,
    publisher: "Claude",
  } satisfies StatusEvidence;
}

const report: StatusEvidence = {
  ...shot("report", "accessibility-report.json", PUBLISHED[1]!),
  kind: "report",
  mediaType: "application/json",
};

function republished(): StatusEvidence[] {
  return PUBLISHED.flatMap((at, copy) =>
    SCREENS.map((name, index) => shot(`ev-${copy}-${index}`, name, at)),
  );
}

function tiles(html: string): string[] {
  return [...html.matchAll(/data-evidence-tile="([^"]+)"/g)].map((match) => match[1]!);
}

test("12 files that are 4 screens published 3 times show 4 tiles, each folding Earlier versions (2)", () => {
  const html = galleryHtml(republished(), new Map(), null);
  expect(tiles(html)).toEqual(["ev-2-0", "ev-2-1", "ev-2-2", "ev-2-3"]);
  expect(html.match(/<summary[^>]*>Earlier versions \(2\)<\/summary>/g)).toHaveLength(4);
  expect(html.match(/<details[ >]/g)).toHaveLength(4);
  expect(html).not.toMatch(/<details[^>]*\sopen/);
  expect(html).toContain(`href="${evidencePageHref("ev-0-0")}"`);
  expect(html).toContain(`href="${evidencePageHref("ev-1-3")}"`);
  expect(html).toMatch(/data-evidence-filter="all"[^>]*>All<span[^>]*>4<\/span>/);
});

test("a newer head shows its file and folds the earlier head's copy", () => {
  const html = galleryHtml(
    [
      shot("old", "Idle runner card · desktop", PUBLISHED[0]!),
      shot("new", "Idle runner card · desktop", PUBLISHED[1]!, "b".repeat(40)),
    ],
    new Map(),
    null,
  );
  expect(tiles(html)).toEqual(["new"]);
  expect(html).toContain("Earlier versions (1)");
  expect(html).toContain(">7439e98</span>");
});

test("a report is a link to its file, with no picture and no player", () => {
  const html = galleryHtml([report], new Map(), null);
  expect(html).toContain('href="/api/evidence/report" target="_blank"');
  expect(html).toContain('aria-label="Open report accessibility-report.json"');
  expect(html).toMatch(/>Reports<span[^>]*>1<\/span>/);
  expect(html).not.toMatch(/<(img|video)|data-evidence-open=/);
});

test("a copy that Paws deleted is never loaded, and its tile leads to the page of the file", () => {
  const gone: StatusEvidence = {
    ...shot("gone", "Idle runner card", PUBLISHED[0]!),
    upload: { id: "up-1", state: "confirmed", url: "https://files.example/1", error: null },
    copyDeletedAt: PUBLISHED[1]!,
  };
  const tile = galleryHtml([gone], new Map(), null);
  expect(tile).toContain("On the pull request");
  expect(tile).toContain(`href="${evidencePageHref("gone")}"`);
  expect(tile).toContain("https://files.example/1");
  expect(tile).not.toMatch(/<(img|video)|data-evidence-open=|\/api\/evidence\//);
});

test("a screen published once has no Earlier versions fold", () => {
  const html = galleryHtml(
    [shot("only", "Idle runner card · desktop", PUBLISHED[0]!)],
    new Map(),
    null,
  );
  expect(tiles(html)).toEqual(["only"]);
  expect(html).not.toContain("Earlier versions");
});

test("the list filters by kind and words, keeps them across a refresh, and moves with j and k", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/evidence" });
  const names = ["document", "Element", "HTMLInputElement"] as const;
  const globals = globalThis as Record<string, unknown>;
  const saved = names.map((name) => [name, globals[name]] as const);
  for (const name of names) globals[name] = window[name];
  try {
    const { document } = window;
    const evidenceList = createEvidenceList();
    let reports: StatusEvidence[] = [];
    const paint = () => {
      document.body.innerHTML = renderEvidenceGallery({
        source: "live",
        generatedAt: PUBLISHED[2]!,
        project: { name: "Paws", team: "ENG", repo: "acme/web", workspace: null },
        evidence: [
          shot("card", "Runner card", PUBLISHED[0]!),
          { ...shot("clip", "Runner clip", PUBLISHED[1]!), kind: "video" },
          { ...shot("idle", "Idle card", PUBLISHED[2]!), verdict: "accepted" },
          ...reports,
        ],
      });
      evidenceList.apply();
    };
    const shown = () =>
      [...document.querySelectorAll("[data-evidence-row]:not([hidden])")].map((row) =>
        row.getAttribute("data-evidence-row"),
      );
    const press = (key: string) =>
      (document.activeElement ?? document.body).dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    const focused = () =>
      document.activeElement?.closest("[data-evidence-row]")?.getAttribute("data-evidence-row");
    paint();
    expect(shown()).toEqual(["idle", "clip", "card"]);
    press("j");
    expect(focused()).toBe("idle");
    press("j");
    press("j");
    press("j");
    expect(focused()).toBe("card");
    press("k");
    expect(focused()).toBe("clip");

    document
      .querySelector<import("happy-dom").HTMLElement>('[data-evidence-list-filter="image"]')!
      .click();
    expect(shown()).toEqual(["idle", "card"]);
    const search = document.querySelector("[data-evidence-search]");
    if (!(search instanceof window.HTMLInputElement)) throw new Error("The filter is missing.");
    search.value = "card accepted";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(shown()).toEqual(["idle"]);

    paint();
    expect(shown()).toEqual(["idle"]);
    expect(
      document.querySelector('[data-evidence-list-filter="image"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    const next = document.querySelector("[data-evidence-search]");
    if (!(next instanceof window.HTMLInputElement)) throw new Error("The filter is missing.");
    expect(next.value).toBe("card accepted");
    next.value = "nothing like this";
    next.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(shown()).toEqual([]);
    expect(document.querySelector("[data-evidence-empty]")?.hasAttribute("hidden")).toBe(false);
  } finally {
    for (const [name, value] of saved) globals[name] = value;
    await window.happyDOM.close();
  }
});

test("the evidence checklist keeps personal marks across files and resets on workspace change", async () => {
  const { setWorkspaceReader, workspaceReader, standaloneWorkspace } =
    await import("./workspace-identity");
  const previous = workspaceReader();
  const standalone = standaloneWorkspace();
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/evidence/one" });
  const globals = globalThis as Record<string, unknown>;
  const names = [
    "document",
    "Element",
    "HTMLInputElement",
    "HTMLVideoElement",
    "HTMLImageElement",
  ] as const;
  const saved = names.map((name) => [name, globals[name]] as const);
  for (const name of names) globals[name] = window[name];
  try {
    const media = createEvidenceMedia(() => {});
    const one = shot("one", "First", PUBLISHED[0]!);
    const two = shot("two", "Second", PUBLISHED[0]!);
    const clip = { ...shot("movie", "Movie", PUBLISHED[0]!), kind: "video" as const };
    const open = (evidence: StatusEvidence) => {
      media.detach();
      document.querySelector("main")?.remove();
      const root = document.createElement("main");
      document.body.append(root);
      root.innerHTML = renderEvidencePage(
        {
          source: "live",
          generatedAt: PUBLISHED[1]!,
          project: { name: "Paws", team: "ENG", repo: "acme/web", workspace: null },
          evidence,
          related: [one, two, clip, report],
        },
        new Map(),
        null,
      );
      media.attach(null, null, evidence);
    };
    const click = (key: string) => document.querySelector<HTMLElement>(key)!.click();
    const count = () => document.querySelector("[data-review-count]")?.textContent;
    open(one);
    click("[data-proof-review]");
    expect(count()).toBe("1 of 4 reviewed");
    click('[data-proof-filter="image"]');
    expect(document.querySelector<HTMLElement>('[data-kind="video"]')?.hidden).toBe(true);
    open(two);
    expect(count()).toBe("1 of 4 reviewed");
    click("[data-proof-review]");
    expect(count()).toBe("2 of 4 reviewed");
    open(one);
    click("[data-proof-review]");
    expect(count()).toBe("1 of 4 reviewed");
    setWorkspaceReader("different");
    open(two);
    expect(count()).toBe("0 of 4 reviewed");
    open(report);
    expect(document.querySelector('[data-proof-file="report"] small')?.textContent).toBe(
      report.displayName,
    );
    const link = document.querySelector<HTMLAnchorElement>("#evidence-player a")!;
    expect([link.textContent, link.getAttribute("href")]).toEqual([
      "Open report",
      "/api/evidence/report",
    ]);
    expect(document.querySelector("#evidence-player :is(img, video)")).toBeNull();
    const url = "https://files.example/1";
    open({
      ...one,
      upload: { id: "up-1", state: "confirmed", url, error: null },
      copyDeletedAt: PUBLISHED[1]!,
    });
    expect(document.querySelector("#evidence-player")?.textContent).toContain(
      "Paws deleted its copy on",
    );
    expect(document.querySelector("#evidence-player a")?.getAttribute("href")).toBe(url);
    expect(document.querySelector("#evidence-player :is(img, video), a[download]")).toBeNull();
  } finally {
    setWorkspaceReader(previous, standalone);
    for (const [key, value] of saved) globals[key] = value;
    await window.happyDOM.close();
  }
});

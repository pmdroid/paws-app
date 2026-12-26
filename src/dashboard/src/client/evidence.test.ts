import { expect, test } from "bun:test";
import type { EvidenceMetadataResponse, StatusEvidence } from "../contract";
import {
  closeoutOutputHref,
  evidencePageHref,
  renderEvidenceGallery,
  renderEvidencePage,
} from "./evidence";

const PROJECT = { name: "Paws", team: "PAS", repo: "pmdroid/paws-app", workspace: null };

function entry(id: string, kind: "image" | "video", itemId = "PAS-7"): StatusEvidence {
  return {
    id,
    itemId,
    runId: "run",
    checkId: "visual-proof",
    attempt: 2,
    kind,
    mediaType: kind === "video" ? "video/webm" : "image/png",
    displayName: `${id}.${kind === "video" ? "webm" : "png"}`,
    sizeBytes: 4096,
    headCommit: "a".repeat(40),
    publishedAt: "2026-11-01T10:00:00.000Z",
    publisher: "Claude",
  };
}

function list(evidence: StatusEvidence[]): string {
  return renderEvidenceGallery({
    source: "live",
    generatedAt: "2026-11-02T00:00:00.000Z",
    project: PROJECT,
    evidence,
  });
}

test("the list shows each file newest first with its issue, check, attempt, commit, verdict and age", () => {
  const html = list([
    { ...entry("first", "image"), verdict: "accepted" },
    { ...entry("second", "video", "PAS-8"), verdict: "exhausted" },
    entry("third", "image"),
  ]);
  const rows = html.split("data-evidence-row=").slice(1);
  expect(rows.map((row) => row.slice(1, row.indexOf('"', 1)))).toEqual([
    "third",
    "second",
    "first",
  ]);
  expect(rows[2]).toContain(">PAS-7</a>");
  expect(rows[1]).toContain(">PAS-8</a>");
  expect(rows[2]).toContain(`href="${evidencePageHref("first")}"`);
  expect(rows[2]).toContain(`href="${closeoutOutputHref(entry("first", "image"))}"`);
  expect(rows[2]).toContain(">aaaaaaa</span>");
  expect(rows[2]).toContain(">14h</time>");
  expect(rows.map((row) => /<\/svg>([^<]+)</.exec(row)?.[1])).toEqual([
    "No verdict",
    "Out of attempts",
    "Accepted",
  ]);
  expect(html).not.toContain("exhausted");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<video");
});

test("the list's tabs count every kind and an empty list says so", () => {
  const html = list([entry("first", "image"), entry("second", "video")]);
  for (const [label, count] of [
    ["All", 2],
    ["Videos", 1],
    ["Images", 1],
  ])
    expect(html).toContain(`${label}<span class="ds-count">${count}</span>`);
  expect(html).toMatch(/data-evidence-empty hidden/);
  const empty = list([]);
  expect(empty).toContain("No evidence yet.");
  expect(empty).not.toMatch(/data-evidence-empty hidden/);
  expect(empty).not.toContain('role="table"');
});

test("the page names its issue, check and repository and lists the issue's other files", () => {
  const shown = entry("shown", "video");
  const page: EvidenceMetadataResponse = {
    source: "live",
    generatedAt: "2026-11-02T00:00:00.000Z",
    project: PROJECT,
    evidence: shown,
    related: [entry("before", "image"), shown],
  };
  const html = renderEvidencePage(page, new Map([["shown", { durationMs: 83_000 }]]), null);
  expect(html).toContain('id="evidence-player" data-evidence="shown"');
  const status = html.slice(html.indexOf('class="evidence-status'), html.indexOf("<figure"));
  expect(status).toContain(">PAS-7</a>");
  expect(status).toContain("Attempt 2");
  expect(status).toContain(">visual-proof</a>");
  expect(status).toContain("Video 1:23");
  expect(html).toContain('data-proof-file="before"');
  expect(html).toContain("data-proof-review");
  expect(html).toContain('data-proof-filter="video"');
  expect(html).not.toContain("<video");
  expect(html).toContain(`href="${closeoutOutputHref(shown)}"`);
  expect(html).toContain("pmdroid/paws-app");
  expect(html).toContain(`href="${evidencePageHref("before")}"`);
  expect(html).not.toContain(`href="${evidencePageHref("shown")}"`);
  expect(html).toContain('href="/api/evidence/shown" download="shown.webm"');
});

test("missing and forbidden evidence render the same page", () => {
  const html = renderEvidencePage(null, new Map(), null);
  expect(html).toContain("You don't have access to this evidence");
  expect(html).not.toContain("pmdroid/paws-app");
});

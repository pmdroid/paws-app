import type {
  EvidenceKind,
  EvidenceListResponse,
  EvidenceMetadataResponse,
  ItemState,
  StatusEvidence,
  StatusRun,
  VerdictDecision,
} from "../contract";

/** An issue's runs and the evidence they published. */
export type RunEvidenceSource = {
  runs: readonly StatusRun[];
  evidence?: readonly StatusEvidence[];
};
import { parseEngineUrl } from "./format";
import { checkHash } from "./closeout";
import { esc } from "./format";
import { routeHref } from "./route";
import { compactAge } from "./state-times";
import { filterField, filterTab, gridRow, statusGlyph, toolbar } from "./ui/design-markup";

/** What the browser learned from the loaded file. The store keeps neither. */
export interface MediaInfo {
  durationMs?: number;
  width?: number;
  height?: number;
}

export type EvidenceFilter = "all" | "video" | "image";

export const EVIDENCE_FILTERS: readonly { id: EvidenceFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "image", label: "Images" },
];

export function runEvidence(data: RunEvidenceSource, runId: string): StatusEvidence[] {
  const attempts = data.runs.find((run) => run.id === runId)?.attempts ?? [runId];
  return (data.evidence ?? []).filter((entry) => attempts.includes(entry.runId));
}

export type EvidenceVersions = { latest: StatusEvidence; earlier: StatusEvidence[] };

export function evidenceVersions(list: readonly StatusEvidence[]): EvidenceVersions[] {
  const pieces = new Map<string, StatusEvidence[]>();
  for (const entry of [...list].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))) {
    const key = JSON.stringify([entry.checkId, entry.displayName]);
    const copies = pieces.get(key) ?? [];
    pieces.set(key, [...copies, entry]);
  }
  return [...pieces.values()].map((copies) => ({
    latest: copies.at(-1)!,
    earlier: copies.slice(0, -1).reverse(),
  }));
}

export function filterEvidence(
  list: readonly StatusEvidence[],
  filter: EvidenceFilter,
): StatusEvidence[] {
  return filter === "all" ? [...list] : list.filter((entry) => entry.kind === filter);
}

/** `GET /api/evidence/<id>` on the engine that served the page. */
export function evidenceFileUrl(id: string, engineUrl: string | null): string {
  const path = `/api/evidence/${encodeURIComponent(id)}`;
  const engine = parseEngineUrl(engineUrl ?? "");
  return engine === null ? path : new URL(path, engine).href;
}

export function evidencePageHref(id: string): string {
  return routeHref({ view: "evidence", id });
}

/** The issue page, opened on the check that published the evidence. */
export function closeoutOutputHref(evidence: StatusEvidence): string {
  return `${routeHref({ view: "issues", id: evidence.itemId })}${checkHash(evidence.attempt, evidence.checkId)}`;
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function timeLabel(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Duration of a video or dimensions of an image, once the browser has read it. */
export function measureLabel(kind: EvidenceKind, info: MediaInfo | undefined): string {
  if (kind === "video") return info?.durationMs !== undefined ? timeLabel(info.durationMs) : "";
  return info?.width && info.height ? `${info.width}×${info.height}` : "";
}

export function kindLabel(kind: EvidenceKind): string {
  return kind === "video" ? "Video" : "Image";
}

/** "Video 0:42", or just "Video" until the browser has read the file. */
export function mediaSummary(kind: EvidenceKind, info: MediaInfo | undefined): string {
  const measure = measureLabel(kind, info);
  return measure ? `${kindLabel(kind)} ${measure}` : kindLabel(kind);
}

/** The media element of a thumbnail. Images carry their display name as alt text. */
export function thumbnailMedia(evidence: StatusEvidence, engineUrl: string | null): string {
  const src = esc(evidenceFileUrl(evidence.id, engineUrl));
  const fit = "block h-full w-full object-cover";
  if (evidence.kind === "image")
    return `<img src="${src}" alt="${esc(evidence.displayName)}" loading="lazy" decoding="async" class="${fit}" data-evidence-media="${esc(evidence.id)}" />`;
  return `<video src="${src}#t=0.1" preload="metadata" muted playsinline tabindex="-1" aria-hidden="true" class="${fit}" data-evidence-media="${esc(evidence.id)}"></video>`;
}

/** The run page placeholder. A run without evidence has no Evidence section at all. */
export function evidenceSlot(data: RunEvidenceSource, runId: string): string {
  return runEvidence(data, runId).length
    ? `<div id="evidence-gallery" data-run="${esc(runId)}"></div>`
    : "";
}

const VERDICTS: Record<VerdictDecision, [ItemState, string]> = {
  accepted: ["merged", "Accepted"],
  rejected: ["needs_human", "Rejected"],
  exhausted: ["needs_human", "Out of attempts"],
  blocked: ["needs_human", "Needs a person"],
  running: ["verifying", "Closeout running"],
};

function verdictGlyph(evidence: StatusEvidence): string {
  const [state, label] = evidence.verdict
    ? VERDICTS[evidence.verdict]
    : (["queued", "No verdict"] as const);
  return statusGlyph({ state, label });
}

function issueLink(evidence: StatusEvidence): string {
  return `<a class="evidence-mono" data-issue-link href="${esc(routeHref({ view: "issues", id: evidence.itemId }))}">${esc(evidence.itemId)}</a>`;
}

function checkLink(evidence: StatusEvidence): string {
  return `<a data-issue-link href="${esc(closeoutOutputHref(evidence))}" title="${esc(evidence.checkId)}">${esc(evidence.checkId)}</a>`;
}

function commitLabel(evidence: StatusEvidence): string {
  return `<span class="evidence-mono" title="${esc(evidence.headCommit)}">${esc(evidence.headCommit.slice(0, 7))}</span>`;
}

function publishedAge(evidence: StatusEvidence, generatedAt: string): string {
  return `<time datetime="${esc(evidence.publishedAt)}" title="${esc(new Date(evidence.publishedAt).toLocaleString())}">${esc(compactAge(Date.parse(generatedAt) - Date.parse(evidence.publishedAt)))}</time>`;
}

const EVIDENCE_COLUMNS = ["Issue", "File", "Kind", "Check", "Attempt", "Commit", "Verdict", "Age"];

function evidenceRow(entry: StatusEvidence, generatedAt: string): string {
  const cells = [
    issueLink(entry),
    `<a data-issue-link data-evidence-open-page href="${esc(evidencePageHref(entry.id))}" title="${esc(entry.displayName)}">${esc(entry.displayName)}</a>`,
    kindLabel(entry.kind),
    checkLink(entry),
    String(entry.attempt),
    commitLabel(entry),
    verdictGlyph(entry),
    publishedAge(entry, generatedAt),
  ];
  return gridRow(
    {
      className: "evidence-row",
      role: "row",
      ...{
        "data-evidence-row": entry.id,
        "data-evidence-kind": entry.kind,
        "data-evidence-text": [
          entry.itemId,
          entry.displayName,
          entry.checkId,
          entry.headCommit,
          entry.verdict ? VERDICTS[entry.verdict][1] : "",
        ]
          .join(" ")
          .toLowerCase(),
      },
    },
    cells.map((cell) => `<span role="cell">${cell}</span>`).join(""),
  );
}

export function renderEvidenceGallery(list: EvidenceListResponse): string {
  const entries = [...list.evidence].reverse();
  const tabs = EVIDENCE_FILTERS.map((filter) =>
    filterTab({
      label: filter.label,
      count: filterEvidence(entries, filter.id).length,
      active: filter.id === "all",
      ...{ "data-evidence-list-filter": filter.id },
    }),
  ).join("");
  const search = filterField({
    id: "evidence-search",
    label: "Filter evidence",
    autoComplete: "off",
    "aria-keyshortcuts": "/",
    ...{ "data-evidence-search": "" },
  });
  const columns = EVIDENCE_COLUMNS.map((label) => `<span role="columnheader">${label}</span>`).join(
    "",
  );
  const table = entries.length
    ? `<div class="evidence-table" role="table" aria-label="Evidence">${gridRow({ className: "evidence-row", columnHead: true, role: "row" }, columns)}${entries.map((entry) => evidenceRow(entry, list.generatedAt)).join("")}</div>`
    : "";
  return `<div class="evidence-list">${toolbar("Evidence", tabs, search)}${table}<p class="evidence-note" data-evidence-empty${entries.length ? " hidden" : ""}>${entries.length ? "No evidence matches this filter." : "No evidence yet. Screenshots and videos appear here when Closeout publishes them."}</p></div>`;
}

export function renderEvidencePage(
  page: EvidenceMetadataResponse | null,
  info: ReadonlyMap<string, MediaInfo>,
  engineUrl: string | null,
): string {
  if (page === null) return noEvidenceAccess();
  const evidence = page.evidence;
  const others = page.related.filter((entry) => entry.id !== evidence.id).reverse();
  const more = others.length
    ? `<ul class="evidence-more">${others.map((entry) => relatedFile(entry, info, engineUrl)).join("")}</ul>`
    : '<p class="evidence-note">No other evidence from this issue.</p>';
  const facts = [
    verdictGlyph(evidence),
    issueLink(evidence),
    `Attempt ${evidence.attempt}`,
    checkLink(evidence),
    commitLabel(evidence),
    `<span data-evidence-measure="${esc(evidence.id)}" data-evidence-kind="${evidence.kind}">${esc(mediaSummary(evidence.kind, info.get(evidence.id)))}</span>`,
    `<span title="${esc(evidence.mediaType)}">${esc(sizeLabel(evidence.sizeBytes))}</span>`,
    publishedAge(evidence, page.generatedAt),
  ];
  return `<article class="evidence-page"><header class="evidence-head"><h1>${esc(evidence.displayName)}</h1><div class="evidence-actions"><button class="btn" type="button" data-action="evidence-copy" data-evidence="${esc(evidence.id)}">Copy link</button><a class="btn" href="${esc(evidenceFileUrl(evidence.id, engineUrl))}" download="${esc(evidence.displayName)}">Download</a><a class="btn" href="${esc(closeoutOutputHref(evidence))}">Closeout output</a></div></header>
    <div class="evidence-status">${facts.map((fact) => `<span>${fact}</span>`).join("")}</div>
    <figure class="evidence-figure"><div class="evidence-frame"><div id="evidence-player" data-evidence="${esc(evidence.id)}"></div></div><figcaption>Published by ${esc(evidence.publisher)} from ${esc(page.project.repo)}. Anyone signed in to Paws with access to that repository can see it.</figcaption></figure>
    <section aria-label="More from this issue"><h2>More from this issue</h2>${more}</section></article>`;
}

function relatedFile(
  entry: StatusEvidence,
  info: ReadonlyMap<string, MediaInfo>,
  engineUrl: string | null,
): string {
  return `<li><a class="evidence-thumb" data-issue-link href="${esc(evidencePageHref(entry.id))}" aria-label="${esc(`${kindLabel(entry.kind)} ${entry.displayName}`)}">${thumbnailMedia(entry, engineUrl)}</a><span class="evidence-caption" title="${esc(entry.displayName)}">${esc(entry.displayName)}</span><span class="evidence-meta" data-evidence-measure="${esc(entry.id)}" data-evidence-kind="${entry.kind}">${esc(mediaSummary(entry.kind, info.get(entry.id)))}</span></li>`;
}

/**
 * Missing and forbidden look the same, so the page names no issue, repository or file.
 */
export function noEvidenceAccess(): string {
  return pageNotice(
    "You don't have access to this evidence",
    "Ask a workspace admin for access to the repository, or sign in with another account. Then open the link again.",
    `<a class="btn" href="${esc(routeHref({ view: "settings", page: "account" }))}">Switch account</a><a class="btn" href="${esc(routeHref({ view: "overview" }))}">Back to Overview</a>`,
  );
}

/** A page that has nothing to show: what happened, what to do, and where to go. */
export function pageNotice(title: string, detail: string, actions: string): string {
  return `<section class="page-notice"><h1>${title}</h1><p>${detail}</p><div class="evidence-actions">${actions}</div></section>`;
}

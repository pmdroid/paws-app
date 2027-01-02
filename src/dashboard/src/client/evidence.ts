import { ArrowLeft, ArrowRight, Check, Download, FileText, Image, Play } from "lucide-react";
import { actionStyle, heading, icon } from "./work-pages";
import type {
  EvidenceKind,
  EvidenceListResponse,
  EvidenceMetadataResponse,
  StatusEvidence,
  StatusEvidenceUpload,
  StatusRun,
  VerdictDecision,
} from "../contract";
import type { Mark } from "./ui/design";

export type RunEvidenceSource = {
  runs: readonly StatusRun[];
  evidence?: readonly StatusEvidence[];
};
import { parseEngineUrl } from "./format";
import { checkHash } from "./closeout";
import { esc } from "./format";
import { routeHref } from "./route";
import { compactAge } from "./state-times";
import { filterField, filterTab, gridRow, statusGlyph } from "./ui/design-markup";

export interface MediaInfo {
  durationMs?: number;
  width?: number;
  height?: number;
}

export type EvidenceFilter = "all" | EvidenceKind;

export const EVIDENCE_FILTERS: readonly { id: EvidenceFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "image", label: "Images" },
  { id: "report", label: "Reports" },
];

export const evidenceFilterOf = (id: string | null | undefined): EvidenceFilter | null =>
  EVIDENCE_FILTERS.find((filter) => filter.id === id)?.id ?? null;

const KINDS: Record<EvidenceKind, { label: string; image: typeof Image }> = {
  video: { label: "Video", image: Play },
  image: { label: "Image", image: Image },
  report: { label: "Report", image: FileText },
};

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

export function evidenceFileUrl(id: string, engineUrl: string | null): string {
  const path = `/api/evidence/${encodeURIComponent(id)}`;
  const engine = parseEngineUrl(engineUrl ?? "");
  return engine === null ? path : new URL(path, engine).href;
}

export function evidencePageHref(id: string): string {
  return routeHref({ view: "evidence", id });
}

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

export function measureLabel(kind: EvidenceKind, info: MediaInfo | undefined): string {
  if (kind === "video") return info?.durationMs !== undefined ? timeLabel(info.durationMs) : "";
  return info?.width && info.height ? `${info.width}×${info.height}` : "";
}

export function kindLabel(kind: EvidenceKind): string {
  return KINDS[kind].label;
}

/* Invariant: "Video 0:42", or just "Video" until the browser has read the file. */
export function mediaSummary(kind: EvidenceKind, info: MediaInfo | undefined): string {
  const measure = measureLabel(kind, info);
  return measure ? `${kindLabel(kind)} ${measure}` : kindLabel(kind);
}

const uploadedHref = ({ upload }: StatusEvidence): string | null =>
  upload?.url && /^https?:\/\//.test(upload.url) ? upload.url : null;

/* Why: Paws has no copy of this file any more, so nothing may try to load it from Paws. */
export function deletedCopyNote(evidence: StatusEvidence): string {
  if (!evidence.copyDeletedAt) return "";
  const href = uploadedHref(evidence);
  const place = href
    ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">on the pull request</a>`
    : "on the pull request";
  return `<p class="evidence-note">Paws deleted its copy on ${esc(new Date(evidence.copyDeletedAt).toLocaleDateString())}. The file is ${place}.</p>`;
}

export function thumbnailMedia(evidence: StatusEvidence, engineUrl: string | null): string {
  if (evidence.copyDeletedAt) return `${icon(KINDS[evidence.kind].image)}On the pull request`;
  const src = esc(evidenceFileUrl(evidence.id, engineUrl));
  const fit = "block h-full w-full object-cover";
  if (evidence.kind === "image")
    return `<img src="${src}" alt="${esc(evidence.displayName)}" loading="lazy" decoding="async" class="${fit}" data-evidence-media="${esc(evidence.id)}" />`;
  if (evidence.kind === "report") return `${icon(FileText)}Report`;
  return `<video src="${src}#t=0.1" preload="metadata" muted playsinline tabindex="-1" aria-hidden="true" class="${fit}" data-evidence-media="${esc(evidence.id)}"></video>`;
}

export function evidenceSlot(data: RunEvidenceSource, runId: string): string {
  return runEvidence(data, runId).length
    ? `<div id="evidence-gallery" data-run="${esc(runId)}"></div>`
    : "";
}

const VERDICTS: Record<VerdictDecision, [Mark, string]> = {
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

const UPLOADS: Record<StatusEvidenceUpload["state"], [Mark, string]> = {
  waiting: ["queued", "Waiting to upload"],
  sending: ["running", "Uploading"],
  confirmed: ["merged", "Uploaded"],
  failed: ["needs_human", "Upload failed"],
  unsupported: ["stopped", "Not supported"],
  uncertain: ["needs_human", "Upload uncertain"],
};

export function uploadStatus(evidence: StatusEvidence): string {
  const { upload } = evidence;
  if (!upload) return "";
  const [state, label] = UPLOADS[upload.state];
  const glyph = statusGlyph({ state, label });
  const href = uploadedHref(evidence);
  if (href)
    return `<a href="${esc(href)}" target="_blank" rel="noreferrer" title="In a private repository, only people with access to it can open this link.">${glyph}</a>`;
  const retry =
    upload.state === "failed"
      ? ` <button type="button" class="evidence-copy" data-action="evidence-upload-retry" data-upload="${esc(upload.id)}">Try again</button>`
      : "";
  return `<span title="${esc(upload.error ?? "")}">${glyph}</span>${retry}`;
}

export const uploadProblem = ({ upload }: StatusEvidence): string =>
  upload?.error ? `<p class="evidence-note">${esc(upload.error)}</p>` : "";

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

const EVIDENCE_COLUMNS = [
  "Issue",
  "File",
  "Kind",
  "Check",
  "Attempt",
  "Commit",
  "Verdict",
  "Pull request",
  "Age",
];

function evidenceRow(entry: StatusEvidence, generatedAt: string): string {
  const cells = [
    issueLink(entry),
    `<a data-issue-link data-evidence-open-page href="${esc(evidencePageHref(entry.id))}" title="${esc(entry.displayName)}">${esc(entry.displayName)}</a>`,
    kindLabel(entry.kind),
    checkLink(entry),
    String(entry.attempt),
    commitLabel(entry),
    verdictGlyph(entry),
    uploadStatus(entry),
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
          entry.upload ? UPLOADS[entry.upload.state][1] : "",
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
  return `<div data-design-primitive><div class="proof-list">${heading("Evidence", "Screenshots, videos and reports published by Closeout.", "")}</div></div><div class="evidence-list"><div data-design-primitive><div class="ov-top"><div class="line ov-tabs"><div class="ds-markup-slot">${tabs}</div></div><div class="ds-markup-slot">${search}</div></div></div>${table}<p class="evidence-note" data-evidence-empty${entries.length ? " hidden" : ""}>${entries.length ? "No evidence matches this filter." : "No evidence yet. Screenshots, videos and reports appear here when Closeout publishes them."}</p></div>`;
}

export function renderEvidencePage(
  page: EvidenceMetadataResponse | null,
  info: ReadonlyMap<string, MediaInfo>,
  engineUrl: string | null,
): string {
  if (page === null) return noEvidenceAccess();
  const evidence = page.evidence;
  const files = page.related.toReversed();
  if (!files.some((entry) => entry.id === evidence.id)) files.unshift(evidence);
  const tabs = EVIDENCE_FILTERS.map(({ id, label }) => {
    const count = filterEvidence(files, id).length;
    return `<button type="button" data-proof-filter="${id}" aria-pressed="${id === "all"}"${count ? "" : " disabled"}>${label}<span>${count}</span></button>`;
  }).join("");
  const issue = esc(routeHref({ view: "issues", id: evidence.itemId }));
  const download = evidence.copyDeletedAt
    ? ""
    : `<a class="line ml-auto" href="${esc(evidenceFileUrl(evidence.id, engineUrl))}" download="${esc(evidence.displayName)}">${icon(Download)}Download</a>`;
  const title = (file: StatusEvidence) => esc(file.displayName.replace(/\.\w+$/, ""));
  const related = files
    .map((file) => {
      const current = file.id === evidence.id;
      const tag = current ? "div" : "a";
      return `<${tag} class="line proof-thumb" data-proof-file="${esc(file.id)}" data-kind="${file.kind}" ${current ? 'aria-current="page"' : `data-issue-link href="${esc(evidencePageHref(file.id))}"`}>${icon(KINDS[file.kind].image)}<span>${title(file)}<small>${esc(file.displayName)}</small></span><span class="ml-auto good" hidden data-mark>${icon(Check)}</span></${tag}>`;
    })
    .join("");
  const facts = [
    verdictGlyph(evidence),
    issueLink(evidence),
    `Attempt ${evidence.attempt}`,
    checkLink(evidence),
    commitLabel(evidence),
    `<span data-evidence-measure="${esc(evidence.id)}" data-evidence-kind="${evidence.kind}">${esc(mediaSummary(evidence.kind, info.get(evidence.id)))}</span>`,
    `<span title="${esc(evidence.mediaType)}">${esc(sizeLabel(evidence.sizeBytes))}</span>`,
    publishedAge(evidence, page.generatedAt),
    ...(evidence.upload ? [uploadStatus(evidence)] : []),
  ];
  return `<div data-design-primitive><article class="proof-page" data-proof-item="${esc(evidence.itemId)}">
  ${heading("Evidence", evidence.itemId + " · " + page.project.repo, `<a ${actionStyle("outline")} data-issue-link href="${issue}">${icon(ArrowLeft)}Back to issue</a>`)}
  <div class="ov-top"><div class="line ov-tabs">${tabs}</div><small data-review-count role="status"></small></div>
  <div class="proof-body"><div>
   <div class="line proof-head"><h2>${title(evidence)}</h2>${download}</div>
   <details id="proof-details" class="proof-details"><summary>File details</summary><div class="evidence-status">${facts.map((fact) => `<span>${fact}</span>`).join("")}</div>${uploadProblem(evidence)}<p>Published by ${esc(evidence.publisher)} from ${esc(page.project.repo)}. Anyone signed in to Paws with access to that repository can see it.</p>
   <div class="line"><button ${actionStyle("outline")} type="button" data-action="evidence-copy" data-evidence="${esc(evidence.id)}">Copy link</button><a ${actionStyle("outline")} href="${esc(closeoutOutputHref(evidence))}">Closeout output</a></div></details>
   <figure class="proof-media"><div id="evidence-player" data-evidence="${esc(evidence.id)}"></div></figure>
   <div class="line proof-foot"><small>${esc(evidence.displayName)} · <span data-evidence-measure="${esc(evidence.id)}" data-evidence-kind="${evidence.kind}">${esc(mediaSummary(evidence.kind, info.get(evidence.id)))}</span></small>
    <button ${actionStyle()} type="button" data-proof-review title="Personal checklist for this session. Does not approve a change.">${icon(Check)}<span>Mark reviewed</span></button>
   </div>
  </div><aside aria-label="More from this issue"><h2>${checkLink(evidence)}</h2><p>Attempt ${evidence.attempt} · ${commitLabel(evidence)}</p>
    ${related}
    <a class="adm-link" href="${esc(routeHref({ view: "notebooks" }))}">Open Notebooks ${icon(ArrowRight)}</a>
  </aside></div></article></div>`;
}

// Why: Missing and forbidden look the same, so the page names no issue, repository or file.
export function noEvidenceAccess(): string {
  return pageNotice(
    "You don't have access to this evidence",
    "Ask a workspace admin for access to the repository, or sign in with another account. Then open the link again.",
    `<a class="btn" href="${esc(routeHref({ view: "settings", page: "account" }))}">Switch account</a><a class="btn" href="${esc(routeHref({ view: "overview" }))}">Back to Overview</a>`,
  );
}

export function pageNotice(title: string, detail: string, actions: string): string {
  return `<section class="page-notice"><h1>${title}</h1><p>${detail}</p><div class="evidence-actions">${actions}</div></section>`;
}

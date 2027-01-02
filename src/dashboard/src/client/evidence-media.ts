import { workspaceReader } from "./workspace-identity";
import { journalCaught } from "../journal";
import type { StatusEvidence } from "../contract";
import {
  EVIDENCE_FILTERS,
  deletedCopyNote,
  evidenceFileUrl,
  evidenceFilterOf,
  evidenceVersions,
  evidencePageHref,
  filterEvidence,
  kindLabel,
  mediaSummary,
  sizeLabel,
  runEvidence,
  thumbnailMedia,
  uploadProblem,
  uploadStatus,
  type EvidenceFilter,
  type MediaInfo,
  type RunEvidenceSource,
} from "./evidence";
import { esc } from "./format";
import { typing } from "./shortcuts";
import { buttonVariants } from "./ui/button";
import { filterTab } from "./ui/design-markup";

type VideoJs = typeof import("video.js").default;
type Player = ReturnType<VideoJs>;

let videojs: Promise<VideoJs> | null = null;

function loadVideoJs(): Promise<VideoJs> {
  videojs ??= import("video.js").then((module) => module.default);
  return videojs;
}

const BUTTON = buttonVariants({ variant: "neutral", size: "sm" });
const PRESSED = buttonVariants({ variant: "default", size: "sm" });

export interface EvidenceMedia {
  readonly info: ReadonlyMap<string, MediaInfo>;
  detach(): void;
  attach(
    data: RunEvidenceSource | null,
    engineUrl: string | null,
    shown?: StatusEvidence | null,
  ): void;
  copyLink(id: string, button: HTMLButtonElement | null): void;
  play(evidence: StatusEvidence, engineUrl: string | null): void;
}

type Gallery = { key: string; root: HTMLElement; list: StatusEvidence[]; filter: EvidenceFilter };
type Shown = { id: string; root: HTMLElement; dispose(): void };

export function createEvidenceMedia(changed: () => void): EvidenceMedia {
  const info = new Map<string, MediaInfo>();
  let gallery: Gallery | null = null;
  let player: Shown | null = null;
  const lightbox = createLightbox(info);
  const evidenceList = createEvidenceList();
  const checklist = createEvidenceChecklist();

  document.addEventListener("loadedmetadata", (event) => learn(event.target), true);
  document.addEventListener("load", (event) => learn(event.target), true);

  function learn(target: EventTarget | null): void {
    if (!(target instanceof HTMLVideoElement || target instanceof HTMLImageElement)) return;
    const id = target.closest("[data-evidence-media]")?.getAttribute("data-evidence-media");
    if (!id || info.has(id)) return;
    if (target instanceof HTMLVideoElement && Number.isFinite(target.duration))
      info.set(id, { durationMs: target.duration * 1000 });
    else if (target instanceof HTMLImageElement && target.naturalWidth > 0)
      info.set(id, { width: target.naturalWidth, height: target.naturalHeight });
    else return;
    for (const label of document.querySelectorAll(`[data-evidence-measure="${CSS.escape(id)}"]`))
      label.textContent = mediaSummary(
        label.getAttribute("data-evidence-kind") === "video" ? "video" : "image",
        info.get(id),
      );
    changed();
  }

  function copyLink(id: string, button: HTMLButtonElement | null): void {
    const href = new URL(evidencePageHref(id), location.href).href;
    void navigator.clipboard?.writeText(href).then(
      () => flash(button, "Copied"),
      (caughtError1) => {
        journalCaught(caughtError1, "evidence-media.copyLink.writeText", null);
        return flash(button, "Copy failed");
      },
    );
  }

  return {
    info,
    copyLink,
    play: (evidence, engineUrl) => lightbox.open([evidence], 0, engineUrl),
    detach() {
      gallery?.root.remove();
      player?.root.remove();
    },
    attach(data, engineUrl, shown = null) {
      evidenceList.apply();
      const slot = document.querySelector<HTMLElement>("#evidence-gallery[data-run]");
      const runId = slot?.dataset.run;
      if (slot && runId && data) {
        const list = runEvidence(data, runId);
        const key = `${engineUrl ?? ""}\n${runId}\n${list.map(({ id, upload, copyDeletedAt }) => `${id} ${upload?.id} ${upload?.state} ${copyDeletedAt}`).join(",")}`;
        if (gallery?.key !== key) gallery = buildGallery(key, list, engineUrl);
        if (gallery.root.parentElement !== slot) slot.append(gallery.root);
      } else if (!slot && !document.querySelector("[data-review-video]")) {
        lightbox.close();
      }
      const stage = document.querySelector<HTMLElement>("#evidence-player[data-evidence]");
      const id = stage?.dataset.evidence;
      const evidence = id && shown?.id === id ? shown : undefined;
      if (player && player.id !== evidence?.id) {
        player.dispose();
        player = null;
      }
      if (!stage || !evidence) return;
      checklist(stage, evidence);
      player ??= showMedia(evidence, engineUrl);
      if (player.root.parentElement !== stage) stage.append(player.root);
    },
  };

  function buildGallery(key: string, list: StatusEvidence[], engineUrl: string | null): Gallery {
    const root = document.createElement("section");
    root.className = "evidence-gallery";
    root.setAttribute("aria-label", "Evidence");
    const built: Gallery = {
      key,
      root,
      list: evidenceVersions(list).map((version) => version.latest),
      filter: gallery && filterEvidence(list, gallery.filter).length ? gallery.filter : "all",
    };
    root.innerHTML = galleryHtml(list, info, engineUrl);
    root.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const filter = target
        ?.closest("[data-evidence-filter]")
        ?.getAttribute("data-evidence-filter");
      const kind = evidenceFilterOf(filter);
      if (kind) {
        built.filter = kind;
        applyFilter(built);
      }
      const open = target?.closest("[data-evidence-open]")?.getAttribute("data-evidence-open");
      if (open) {
        const shown = filterEvidence(built.list, built.filter).filter(
          (entry) => entry.kind !== "report",
        );
        lightbox.open(
          shown,
          shown.findIndex((entry) => entry.id === open),
          engineUrl,
        );
      }
      const copy = target?.closest("button[data-evidence-copy]");
      if (copy instanceof HTMLButtonElement) copyLink(copy.dataset.evidenceCopy ?? "", copy);
    });
    applyFilter(built);
    return built;
  }
}

export function galleryHtml(
  list: readonly StatusEvidence[],
  info: ReadonlyMap<string, MediaInfo>,
  engineUrl: string | null,
): string {
  const versions = evidenceVersions(list);
  const latest = versions.map((version) => version.latest);
  const filters = EVIDENCE_FILTERS.map((entry) =>
    filterTab({
      label: entry.label,
      count: filterEvidence(latest, entry.id).length,
      active: entry.id === "all",
      ...{ "data-evidence-filter": entry.id },
    }),
  ).join("");
  const first = latest[0];
  const common =
    first &&
    latest.every((entry) => entry.attempt === first.attempt && entry.checkId === first.checkId)
      ? `<span class="evidence-meta">${esc(first.checkId)} · Attempt ${first.attempt}</span>`
      : "";
  const tiles = versions
    .map(
      ({ latest: entry, earlier }) =>
        `<li data-evidence-tile="${esc(entry.id)}" data-evidence-kind="${entry.kind}">
          ${thumbnail(entry, engineUrl)}
          <span class="evidence-caption" title="${esc(entry.displayName)}">${esc(entry.displayName)}</span>
          <span class="evidence-meta"><span data-evidence-measure="${esc(entry.id)}" data-evidence-kind="${entry.kind}">${esc(mediaSummary(entry.kind, info.get(entry.id)))}</span>${common ? "" : `<span>${esc(entry.checkId)} · Attempt ${entry.attempt}</span>`}<button type="button" class="evidence-copy" data-evidence-copy="${esc(entry.id)}">Copy link</button>${uploadStatus(entry)}</span>${uploadProblem(entry)}${earlierVersions(earlier)}
        </li>`,
    )
    .join("");
  return `<div class="evidence-gallery-head"><h2>Run artifacts</h2>${common}<div class="ds-tabs" role="group" aria-label="Filter evidence"${new Set(latest.map((entry) => entry.kind)).size > 1 ? "" : " hidden"}>${filters}</div></div><ul class="evidence-more">${tiles}</ul>`;
}

function thumbnail(entry: StatusEvidence, engineUrl: string | null): string {
  const label = esc(`Open ${kindLabel(entry.kind).toLowerCase()} ${entry.displayName}`);
  const media = thumbnailMedia(entry, engineUrl);
  if (entry.copyDeletedAt)
    return `<a class="evidence-thumb evidence-report" data-issue-link href="${esc(evidencePageHref(entry.id))}" aria-label="${label}">${media}</a>`;
  return entry.kind === "report"
    ? `<a class="evidence-thumb evidence-report" href="${esc(evidenceFileUrl(entry.id, engineUrl))}" target="_blank" rel="noopener" aria-label="${label}">${media}</a>`
    : `<button type="button" class="evidence-thumb" data-evidence-open="${esc(entry.id)}" aria-label="${label}">${media}</button>`;
}

function earlierVersions(earlier: readonly StatusEvidence[]): string {
  if (earlier.length === 0) return "";
  const items = earlier
    .map(
      (entry) =>
        `<li><a href="${esc(evidencePageHref(entry.id))}">${esc(new Date(entry.publishedAt).toLocaleString())}</a><span class="evidence-mono">${esc(entry.headCommit.slice(0, 7))}</span><span>Attempt ${entry.attempt}</span></li>`,
    )
    .join("");
  return `<details class="evidence-earlier"><summary>Earlier versions (${earlier.length})</summary><ul>${items}</ul></details>`;
}

function applyFilter(gallery: Gallery): void {
  for (const tile of gallery.root.querySelectorAll<HTMLElement>("[data-evidence-tile]"))
    tile.hidden = gallery.filter !== "all" && tile.dataset.evidenceKind !== gallery.filter;
  for (const button of gallery.root.querySelectorAll<HTMLButtonElement>("[data-evidence-filter]"))
    button.setAttribute("aria-pressed", String(button.dataset.evidenceFilter === gallery.filter));
}

export function createEvidenceList(): { apply(): void } {
  let kind: EvidenceFilter = "all";
  let query = "";

  function apply(): void {
    const list = document.querySelector<HTMLElement>(".evidence-list");
    if (!list) return;
    const input = list.querySelector<HTMLInputElement>("[data-evidence-search]");
    if (input && input.value !== query) input.value = query;
    for (const tab of list.querySelectorAll<HTMLElement>("[data-evidence-list-filter]"))
      tab.setAttribute("aria-pressed", String(tab.dataset.evidenceListFilter === kind));
    const words = query.trim().toLowerCase().split(/\s+/);
    const rows = [...list.querySelectorAll<HTMLElement>("[data-evidence-row]")];
    for (const row of rows)
      row.hidden =
        (kind !== "all" && row.dataset.evidenceKind !== kind) ||
        !words.every((word) => row.dataset.evidenceText?.includes(word));
    const empty = list.querySelector<HTMLElement>("[data-evidence-empty]");
    if (empty) empty.hidden = rows.some((row) => !row.hidden);
  }

  document.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement)) return;
    if (!event.target.matches("[data-evidence-search]")) return;
    query = event.target.value;
    apply();
  });
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const next = evidenceFilterOf(
      target?.closest<HTMLElement>("[data-evidence-list-filter]")?.dataset.evidenceListFilter,
    );
    if (!next) return;
    kind = next;
    apply();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "j" && event.key !== "k") return;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (typing(event.target) || document.querySelector('dialog[open], [role="dialog"]')) return;
    const links = [
      ...document.querySelectorAll<HTMLElement>(
        "[data-evidence-row]:not([hidden]) [data-evidence-open-page]",
      ),
    ];
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest("[data-evidence-row]");
    const index = links.findIndex((link) => row?.contains(link));
    const next = index < 0 ? 0 : index + (event.key === "j" ? 1 : -1);
    const link = links[Math.min(links.length - 1, Math.max(0, next))];
    if (!link) return;
    event.preventDefault();
    link.focus({ preventScroll: true });
    link.closest("[data-evidence-row]")?.scrollIntoView({ block: "nearest" });
  });

  return { apply };
}

function flash(button: HTMLButtonElement | null, label: string): void {
  if (!button) return;
  const before = button.textContent;
  button.textContent = label;
  window.setTimeout(() => {
    button.textContent = before;
  }, 1500);
}

function showMedia(evidence: StatusEvidence, engineUrl: string | null): Shown {
  const root = document.createElement("div");
  root.className = "evidence-media";
  root.dataset.evidenceMedia = evidence.id;
  if (evidence.copyDeletedAt) {
    root.innerHTML = deletedCopyNote(evidence);
    return { id: evidence.id, root, dispose: () => root.remove() };
  }
  const src = evidenceFileUrl(evidence.id, engineUrl);
  if (evidence.kind === "report") {
    const link = document.createElement("a");
    link.className = BUTTON;
    link.href = src;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Open report";
    root.append(link);
    return { id: evidence.id, root, dispose: () => root.remove() };
  }
  if (evidence.kind === "image") {
    const image = document.createElement("img");
    image.src = src;
    image.alt = evidence.displayName;
    root.append(image);
    return { id: evidence.id, root, dispose: () => root.remove() };
  }
  const video = document.createElement("video");
  video.className = "video-js vjs-big-play-centered";
  video.setAttribute("playsinline", "");
  video.setAttribute("aria-label", evidence.displayName);
  root.append(video);
  let instance: Player | null = null;
  let disposed = false;
  void loadVideoJs().then((create) => {
    if (disposed) return;
    instance = create(video, {
      controls: true,
      preload: "metadata",
      fluid: true,
      playbackRates: [0.5, 1, 1.5, 2],
      sources: [{ src, type: evidence.mediaType }],
    });
  });
  return {
    id: evidence.id,
    root,
    dispose() {
      disposed = true;
      instance?.dispose();
      root.remove();
    },
  };
}

type Lightbox = {
  open(list: StatusEvidence[], index: number, engineUrl: string | null): void;
  close(): void;
};

function createLightbox(info: ReadonlyMap<string, MediaInfo>): Lightbox {
  const dialog = document.createElement("dialog");
  dialog.className = "evidence-lightbox";
  dialog.setAttribute("aria-label", "Evidence");
  document.body.append(dialog);
  let list: StatusEvidence[] = [];
  let index = 0;
  let engine: string | null = null;
  let shown: Shown | null = null;

  function show(): void {
    shown?.dispose();
    const evidence = list[index];
    if (!evidence) return;
    const download = evidence.copyDeletedAt
      ? ""
      : `<a class="${BUTTON}" href="${esc(evidenceFileUrl(evidence.id, engine))}" download="${esc(evidence.displayName)}">Download</a>`;
    dialog.innerHTML = `<header class="evidence-head"><h2>${esc(evidence.displayName)}</h2><div class="evidence-actions">
        <span class="evidence-meta" aria-live="polite">${index + 1} of ${list.length}</span>
        <button type="button" class="${BUTTON}" data-lightbox-step="-1"${index === 0 ? " disabled" : ""}>Previous</button>
        <button type="button" class="${BUTTON}" data-lightbox-step="1"${index === list.length - 1 ? " disabled" : ""}>Next</button>
        <a class="${BUTTON}" href="${esc(evidencePageHref(evidence.id))}" data-lightbox-page>Open page</a>
        <button type="button" class="${BUTTON}" data-lightbox-close>Close</button>
      </div></header>
      <div class="evidence-status"><span>${esc(evidence.checkId)}</span><span>Attempt ${evidence.attempt}</span><span>${esc(mediaSummary(evidence.kind, info.get(evidence.id)))}</span><span>${esc(evidence.mediaType)}</span><span>${esc(sizeLabel(evidence.sizeBytes))}</span><span>Published by ${esc(evidence.publisher)}</span></div>
      <div class="evidence-frame" data-lightbox-stage></div>
      <div class="evidence-actions"><input id="evidence-link" aria-label="Evidence link" readonly value="${esc(new URL(evidencePageHref(evidence.id), location.href).href)}"><button type="button" class="${PRESSED}" data-lightbox-copy>Copy link</button>${download}</div>`;
    shown = showMedia(evidence, engine);
    dialog.querySelector("[data-lightbox-stage]")?.append(shown.root);
  }

  function step(delta: number): void {
    const next = index + delta;
    if (next < 0 || next >= list.length) return;
    index = next;
    show();
    dialog.querySelector<HTMLElement>(`[data-lightbox-step="${delta}"]:not([disabled])`)?.focus();
  }

  function close(): void {
    if (dialog.open) dialog.close();
  }

  dialog.addEventListener("close", () => {
    shown?.dispose();
    shown = null;
    dialog.replaceChildren();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) return close();
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("[data-lightbox-close], [data-lightbox-page]")) return close();
    const copy = target?.closest<HTMLButtonElement>("[data-lightbox-copy]");
    if (copy && list[index])
      void navigator.clipboard
        ?.writeText(new URL(evidencePageHref(list[index]!.id), location.href).href)
        .then(
          () => flash(copy, "Copied"),
          (caughtError2) => {
            journalCaught(caughtError2, "evidence-media.createLightbox.writeText", null);
            return flash(copy, "Copy failed");
          },
        );
    const delta = Number(
      target?.closest("[data-lightbox-step]")?.getAttribute("data-lightbox-step"),
    );
    if (delta === 1 || delta === -1) step(delta);
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") step(-1);
    else if (event.key === "ArrowRight") step(1);
    else return;
    event.preventDefault();
  });

  return {
    open(next, at, engineUrl) {
      if (at < 0 || next.length === 0) return;
      list = next;
      index = at;
      engine = engineUrl;
      show();
      if (!dialog.open) dialog.showModal();
    },
    close,
  };
}

function createEvidenceChecklist() {
  let reader = "";
  let item = "";
  let filter = "all";
  const reviewed = new Set<string>();
  return (stage: HTMLElement, evidence: StatusEvidence) => {
    const root = stage.closest<HTMLElement>("[data-proof-item]");
    if (!root) return;
    if (reader !== workspaceReader()) {
      reader = workspaceReader();
      reviewed.clear();
      item = "";
    }
    if (item !== evidence.itemId || (filter !== "all" && filter !== evidence.kind)) {
      item = evidence.itemId;
      filter = "all";
    }
    const files = [...root.querySelectorAll<HTMLElement>("[data-proof-file]")];
    const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-proof-filter]")];
    const button = root.querySelector<HTMLButtonElement>("[data-proof-review]")!;
    const sync = () => {
      let count = 0;
      for (const file of files) {
        file.hidden = filter !== "all" && file.dataset.kind !== filter;
        const marked = reviewed.has(file.dataset.proofFile!);
        file.querySelector<HTMLElement>("[data-mark]")!.hidden = !marked;
        if (marked) count++;
      }
      for (const tab of tabs)
        tab.setAttribute("aria-pressed", String(tab.dataset.proofFilter === filter));
      root.querySelector("[data-review-count]")!.textContent =
        `${count} of ${files.length} reviewed`;
      const done = reviewed.has(evidence.id);
      button.className = buttonVariants({ variant: done ? "outline" : "default" });
      button.querySelector("span")!.textContent = done ? "Undo review" : "Mark reviewed";
    };
    button.onclick = () => {
      if (!reviewed.delete(evidence.id)) reviewed.add(evidence.id);
      sync();
    };
    for (const tab of tabs)
      tab.onclick = () => {
        filter = tab.dataset.proofFilter!;
        if (filter !== "all" && filter !== evidence.kind)
          files.find((f) => f.dataset.kind === filter)?.click();
        else sync();
      };
    sync();
  };
}

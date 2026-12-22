import { journalCaught } from "../journal";
import { esc } from "./format";
import {
  paintSettingsActions,
  settingsStatus,
  settingsTable,
  settingsTag,
} from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

const PATH = "/api/settings/closeout-summary";

type Select = { runner: string; always?: string[]; full_on?: string[]; max_selected?: number };
type Check = { id: string; ci?: string; since?: string[]; select?: Select };
type Rerun = {
  conflict?: { run?: string[]; reviews: boolean };
  ci?: { run: "all" | "failed" };
};
export type CloseoutSummaryEntry =
  | { repository: string; commit: string; rerun: Rerun | null; checks: Check[] }
  | { repository: string; commit?: string; error: string };

const SELECTS_BY: Record<string, string> = {
  bun: "Test file",
  vitest: "Test file",
  jest: "Test file",
  pytest: "Test file",
  go: "Package",
  cargo: "Crate",
  nextest: "Crate",
};

const FILE = ".agents/closeout.yaml";
const COUNTS = [
  "No",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
];

const mono = (value: string) => `<span class="mono">${esc(value)}</span>`;
const text = (value: string) => `<div>${esc(value)}</div>`;
const hint = (html: string) => `<p class="ds-hint">${html}</p>`;

/** Built by hand because the hint of a settings row is plain text and this one links to GitHub. */
function sourceRow(repository: string, commit: string): string {
  const link = `https://github.com/${esc(repository)}/blob/${esc(commit)}/${FILE}`;
  return `<div data-design-primitive><div class="ds-setting"><div><span>Source</span><p class="ds-hint">Commit ${esc(commit.slice(0, 7))} · <a href="${link}" target="_blank" rel="noreferrer">open closeout.yaml on GitHub</a>.</p></div><div class="ds-controls"><div class="ds-markup-slot"><div>${mono(FILE)}</div></div></div></div></div>`;
}

function rerunRows({ rerun, checks }: Exclude<CloseoutSummaryEntry, { error: string }>): string {
  const label = "Re-run after a failed check";
  if (!rerun?.conflict && rerun?.ci?.run !== "failed")
    return settingsRow(
      { label, hint: "How Closeout re-runs work when a check fails or a conflict is fixed." },
      text("Every check runs again."),
    );
  const failed = rerun.ci?.run === "failed";
  const since = failed ? checks.filter((check) => check.ci !== undefined && check.since) : [];
  return `${settingsRow(
    { label, hint: "How Closeout re-runs work when a check fails on CI." },
    failed
      ? `${text("Only the check that failed on CI runs again.")}${since.map((check) => hint(`For ${esc(check.id)}, on what changed since the failed commit: ${mono(check.since!.join(" "))}`)).join("")}`
      : text("Every check runs again."),
  )}${conflictRow(rerun.conflict, checks)}`;
}

function conflictRow(conflict: Rerun["conflict"], checks: Check[]): string {
  const run = conflict?.run;
  const kept = run ? checks.map((check) => check.id).filter((id) => !run.includes(id)) : [];
  const checksRun = !run
    ? "Every check runs again."
    : run.length
      ? `${run.join(", ")} ${run.length === 1 ? "runs" : "run"} again.`
      : "No check runs again.";
  return settingsRow(
    {
      label: "Re-run after a conflict fix",
      hint: "What runs again when a restart only resolved a merge conflict.",
    },
    `${text(checksRun)}${kept.length ? hint(`Kept from the accepted commit: ${esc(kept.join(", "))}.`) : ""}${conflict && !conflict.reviews ? hint("Reviews are skipped when the fix is not high risk and only touches files the pull request already changed.") : ""}`,
  );
}

function selection({ select }: Check): string {
  if (!select) return "Always";
  const parts = [
    SELECTS_BY[select.runner] ?? "Test file",
    ...(select.max_selected ? [`max ${select.max_selected}`] : []),
    ...(select.always?.length ? [`always ${select.always.join(", ")}`] : []),
  ];
  const full = select.full_on?.length
    ? hint(`Full suite when one of these changes: ${esc(select.full_on.join(", "))}`)
    : "";
  return `${esc(parts.join(" · "))}${full}`;
}

function checksHint(checks: Check[]): string {
  const count = `${COUNTS[checks.length] ?? checks.length} ${checks.length === 1 ? "check" : "checks"}.`;
  const selecting = checks.filter((check) => check.select).map((check) => check.id);
  return selecting.length
    ? `${count} ${selecting.join(", ")} ${selecting.length === 1 ? "runs" : "run"} a selected subset. CI runs the full suite.`
    : count;
}

function checksRow(checks: Check[]): string {
  return settingsRow(
    { label: "Checks", hint: checksHint(checks) },
    settingsTable({
      label: "Checks",
      columns: [{ label: "Check" }, { label: "Selection" }, { label: "CI" }],
      rows: checks.map((check) => ({
        cells: [mono(check.id), selection(check), check.ci ? esc(check.ci) : "—"],
      })),
      empty: "The policy has no command checks.",
    }),
  );
}

export function renderCloseoutEntry(entry: CloseoutSummaryEntry): string {
  const heading = settingsSection(entry.repository);
  const source = entry.commit ? sourceRow(entry.repository, entry.commit) : "";
  if ("error" in entry)
    return `<section data-closeout-error="${esc(entry.repository)}">${heading}${source}${settingsRow(
      { label: "Policy", hint: "Paws applies the policy once it has read it." },
      `<div role="status">${settingsStatus(entry.commit ? "bad" : "attention", entry.commit ? "The policy can't be used" : "Not read yet")}</div>${text(entry.error)}`,
    )}</section>`;
  return `<section data-closeout-repo="${esc(entry.repository)}">${heading}${source}${rerunRows(entry)}${checksRow(entry.checks)}</section>`;
}

export function createCloseoutSettings() {
  let root: HTMLElement | undefined;
  let engine: string | null = null;
  const paint = (html: string) => {
    if (!root?.isConnected) return;
    renderMarkup(root, html);
    paintSettingsActions(settingsTag("From the repository"));
  };
  const load = async () => {
    const target = root;
    try {
      if (!engine) throw new Error("Connect to your Paws dashboard to load settings.");
      const response = await fetch(new URL(PATH, engine), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const data = (await response.json()) as {
        repositories?: CloseoutSummaryEntry[];
        error?: string;
      };
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      if (target !== root) return;
      const entries = data.repositories ?? [];
      paint(
        entries.length
          ? entries.map(renderCloseoutEntry).join("")
          : '<p class="settings-empty">No repositories are connected yet.</p>',
      );
    } catch (error) {
      journalCaught(error, "closeout-settings.load", null);
      if (target !== root) return;
      paint(
        settingsRow(
          { label: "Closeout policies" },
          `<p role="alert">${esc(error instanceof Error ? error.message : "Closeout settings are unavailable.")}</p><button class="btn" type="button" data-closeout-retry>Try again</button>`,
        ),
      );
    }
  };
  const start = () => {
    paint('<p class="settings-empty" role="status">Loading Closeout settings…</p>');
    void load();
  };
  const click = (event: Event) => {
    if ((event.target as Element | null)?.closest("[data-closeout-retry]")) start();
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      start();
    },
  };
}

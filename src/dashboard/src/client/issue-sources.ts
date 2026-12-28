import { journalCaught } from "../journal";
import { esc } from "./format";
import { pluginHref } from "./plugin-requests";
import { settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

type SourceState = "disconnected" | "connecting" | "connected";

export type IssueSource = {
  source: string;
  label: string;
  state: SourceState;
  account: { id: string; name: string | null } | null;
  problem: string | null;
};

const PATH = "/api/settings/issue-sources";

const STATE: Record<SourceState, readonly [Parameters<typeof settingsStatus>[0], string]> = {
  connected: ["ok", "Connected"],
  connecting: ["attention", "Connecting…"],
  disconnected: ["off", "Not connected"],
};

const BROKEN = ["bad", "Not taking new work"] as const;

function sourceRow({ source, label, state, account, problem }: IssueSource): string {
  const connected = state === "connected";
  const [glyph, word] = connected && problem ? BROKEN : STATE[state];
  const name = connected && account ? (account.name ?? account.id) : "";
  return settingsRow(
    { label, ...(problem ? { hint: problem } : {}) },
    `<div data-issue-source="${esc(source)}" data-source-state="${state}">${settingsStatus(glyph, name ? `${word} · ${name}` : word)} <a href="${esc(pluginHref(`issue-provider:${source}`))}">${esc(label)} settings</a></div>`,
  );
}

/* Why: Each tracker is connected on its plugin's page. This page only leads there. */
export function renderIssueSources(sources: readonly IssueSource[] | null, error = ""): string {
  if (error === "" && !sources?.length) return "";
  const rows = error
    ? settingsRow(
        { label: "Connections" },
        `<div role="alert">${settingsStatus("bad", error)}</div>`,
      )
    : sources!.map(sourceRow).join("");
  return `<div data-settings-page="integrations" data-issue-sources>${settingsSection("Trackers")}${rows}</div>`;
}

export function createIssueSources() {
  let root: HTMLElement | undefined;
  let engine: string | null = null;
  let generation = 0;

  const load = async () => {
    const current = ++generation;
    const target = root!;
    let sources: IssueSource[] | null = null;
    let error = "";
    try {
      const response = await fetch(new URL(PATH, engine!), { cache: "no-store" });
      const data = (await response.json().catch(() => ({}))) as {
        sources?: IssueSource[];
        error?: string;
      };
      if (response.ok) sources = data.sources ?? [];
      else if (response.status !== 404)
        throw new Error(data.error ?? `Request failed (${response.status}).`);
    } catch (caught) {
      journalCaught(caught, "issue-sources.load", null);
      error = caught instanceof Error ? caught.message : String(caught);
    }
    if (current !== generation || root !== target) return;
    renderMarkup(target, renderIssueSources(sources, error), { preserveEdits: false });
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root = next;
      engine = nextEngine;
      if (engine) void load();
    },
  };
}

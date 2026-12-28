import {
  issuePath,
  OVERVIEW_API_PATH,
  parseOverviewResponse,
  parseIssueDetailResponse,
  type IssueDetailResponse,
} from "../contract";
import { journalCaught } from "../journal";
import { loadAgents, pastAgentName } from "./agents";
import { accountState, type CentralAccount } from "./agent-account-settings";
import { esc } from "./format";
import { providerKeyState, type ProviderKey } from "./provider-keys";
import { createRunnerPresence } from "./runner-presence";
import { settingsAreEditable, type WorkspacePage } from "./settings-pages";
import { settingsTime } from "./settings-time";
import type { AuditEntry } from "./workspace-audit";
import { workspaceReader, workspaceUserId } from "./workspace-identity";
import {
  contextFacts,
  contextLink,
  contextMeter,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";

async function read<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return (await response.json()) as T;
}

async function audit() {
  const { entries } = await read<{ entries: AuditEntry[] }>("/api/workspaces/audit");
  const last = entries[0];
  return contextSection(
    "Latest change",
    (last
      ? `<p>${esc(last.action.replaceAll(/[._]/g, " "))} · ${esc(last.subject)}</p><small>${esc(last.actorName ?? last.actorId ?? "Paws")} · ${settingsTime(last.createdAt)}</small>`
      : "<p>No changes recorded yet.</p>") +
      contextLink("View audit history", { view: "workspace", page: "audit" }),
  );
}

async function accountSummary() {
  const [{ accounts, providers = [] }] = await Promise.all([
    read<{ accounts: CentralAccount[]; providers?: ProviderKey[] }>("/api/runners/agent-accounts"),
    loadAgents(location.href),
  ]);
  const line = (name: string, detail: string, state: string, label: string) =>
    `<div class="ws-account"><div><b>${esc(name)}</b><small>${esc(detail)}</small></div><span data-state="${state}">${esc(label)}</span></div>`;
  const lines = accounts.map((account) => {
    const [state, label] = accountState(account);
    return line(
      pastAgentName(account.agent),
      account.oldKey ? "API key" : "Your sign-in",
      state,
      label,
    );
  });
  for (const key of providers)
    if (key.saved) lines.push(line(key.label, "Provider key", ...providerKeyState(key)));
  return lines.join("") || "<p>No accounts connected.</p>";
}

function itemUsage(root: Element, issue: IssueDetailResponse) {
  const agent = issue.timeCost?.issue.agent;
  const spend = issue.questions.find((q) => q.linkAsk?.spend)?.linkAsk?.spend;
  const amount = agent?.amounts.length === 1 ? agent.amounts[0] : null;
  const turns = spend?.turns?.count ?? agent?.turns;
  const dollars =
    spend?.spentUsd ?? (amount?.currency === "USD" ? amount.micros / 1_000_000 : null);
  const usage = (
    label: string,
    value: number | null | undefined,
    field: string,
    format: (n: number) => string,
  ) => {
    if (value == null) return "";
    const input = root.querySelector<HTMLInputElement>(field);
    const limit = Number(input?.value);
    return (
      contextFacts([[label, format(value) + (limit > 0 ? " / " + format(limit) : "")]]) +
      contextMeter(label, value, limit)
    );
  };
  return (
    usage("Turns used", turns, "#item-limit-turns", String) +
    usage("Agent spend", dollars, "#item-limit-spend", (n) => "$" + n.toFixed(2))
  );
}

export function createWorkspaceRelated() {
  let last: HTMLElement | null = null;
  let identity = "";
  let admin = false;
  return () => {
    const root = document.querySelector<HTMLElement>(".ws-layout[data-ws-page]");
    const reader = workspaceReader();
    const editable = settingsAreEditable();
    if (!root || (last === root && identity === reader && admin === editable)) return;
    last = root;
    identity = reader;
    admin = editable;
    const page = root.dataset.wsPage as WorkspacePage;
    const current = () =>
      root.isConnected && reader === workspaceReader() && editable === settingsAreEditable();
    const show = (html: string) => {
      if (current()) workspaceContext(root, html, "related");
    };
    workspaceContext(root, "", "audit");
    show("");
    if (page !== "audit" && editable && workspaceUserId()) {
      void audit()
        .then((html) => {
          if (current()) workspaceContext(root, html, "audit");
        })
        .catch((error) => {
          journalCaught(error, "workspace-related.audit", null);
          if (current())
            workspaceContext(
              root,
              contextLink("View audit history", { view: "workspace", page: "audit" }),
              "audit",
            );
        });
    }
    if (page === "required-accounts") {
      const title = "Workspace accounts";
      const link = contextLink("Manage accounts", { view: "settings", page: "agent-accounts" });
      show(contextSection(title, link));
      void accountSummary()
        .then((content) => show(contextSection(title, content + link)))
        .catch((error) => journalCaught(error, "workspace-related.accounts", null));
    }
    if (page === "limits") {
      const link = contextLink("View runners", { view: "runners", id: null });
      show(contextSection("Available capacity", link));
      void createRunnerPresence((presence) => {
        const count = presence?.rows?.filter((row) => row.state === "Available").length ?? 0;
        const summary = presence
          ? contextTotal(count, `of ${presence.total} runners`) +
            contextMeter("Available runners", count, presence.total) +
            "<p>Idle runners can take work when a queue slot opens.</p>"
          : "<p>No runner metrics available.</p>";
        show(contextSection("Available capacity", summary + link));
      }).refresh();
    }
    if (page === "integrations") {
      const providers = contextSection(
        "Providers",
        contextLink("Plugins", { view: "workspace", page: "plugins" }),
      );
      show(providers);
      void read<{ status: string; repositoryCount?: number } | null>(
        "/api/workspaces/github-connect",
      )
        .then((data) => {
          if (!data?.status) return;
          const count = data.repositoryCount;
          show(
            contextSection(
              "GitHub App",
              `<p>${esc(data.status.replaceAll("_", " "))}</p>` +
                (count == null ? "" : contextFacts([["Repositories", count]])),
            ) + providers,
          );
        })
        .catch((error) => journalCaught(error, "workspace-related.github", null));
    }
    if (page === "plugins")
      show(
        contextSection(
          "Plugin access",
          "<p>Review package permissions before installing a plugin in this workspace.</p>" +
            (editable
              ? contextLink("Integrations", { view: "workspace", page: "integrations" })
              : ""),
        ),
      );
    if (page === "brief" || page === "item-limits") {
      const heading = page === "brief" ? "Preview context" : "Example issue";
      const link =
        page === "brief"
          ? contextLink("View issues", { view: "issues", id: null })
          : contextLink("View costs", { view: "costs" });
      show(contextSection(heading, link));
      void read<unknown>(OVERVIEW_API_PATH)
        .then(async (body) => {
          const data = parseOverviewResponse(body);
          if (!data.ok) throw new Error(data.error);
          const issues = data.response.issues;
          const example = issues.find((issue) => issue.state === "running") ?? issues[0];
          if (!example || !current()) return;
          const about = contextFacts([
            ["Issue", example.id],
            ["Repository", example.repository ?? "—"],
            ["Title", example.title],
          ]);
          if (page === "brief") {
            show(
              contextSection(
                heading,
                about + "<p>Placeholders are filled when an agent starts work.</p>" + link,
              ),
            );
            return;
          }
          show(contextSection(heading, about + link));
          const detail = parseIssueDetailResponse(await read(issuePath(example.id)));
          if (!current() || !detail.ok || detail.response.issue.id !== example.id) return;
          const update = () =>
            show(
              contextSection(
                heading,
                about +
                  itemUsage(root, detail.response) +
                  "<p>Repository overrides and approved increases can change the effective limits.</p>" +
                  link,
              ),
            );
          update();
          root.addEventListener("input", update);
          root.addEventListener("reset", () => queueMicrotask(update));
        })
        .catch((error) => journalCaught(error, "workspace-related.issue", null));
    }
  };
}

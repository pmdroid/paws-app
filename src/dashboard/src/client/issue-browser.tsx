import { isAt } from "../work-place";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowUpRight,
  ArrowDownUp,
  BookMarked,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CopyPlus,
  Copy,
  Plus,
  Folder,
  FolderOpen,
  ListFilter,
  PanelRightOpen,
  PanelRightClose,
  Pause,
  Play,
  RotateCcw,
  Search,
  Server,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import { pastAgentName } from "./agents";
import { StatusGlyph } from "./ui/design";
import { Button } from "./ui/button";

import {
  issuePath,
  parseIssueDetailResponse,
  type IssueListItem,
  type IssueListResponse,
  type IssueDetailResponse,
  type MergeQueueResponse,
  type Means,
  type WorkStatus,
} from "../contract";
import { freezeBulkArchive, runBulkArchive, type BulkArchiveTarget } from "../bulk-archive";
import { bulkArchiveSummary, sendArchive } from "./bulk-archive";
import { sendExecutionControl } from "./execution-controls";
import { issueQuestions } from "./issue-questions";
import {
  issueFilterFromSearch,
  issueFilterSearch,
  NO_PROJECT_FILTER,
  type IssueStateFilter,
} from "./issue-filter";
import { showsCancelled, shownTab } from "./board-view";
import { themedMarkup } from "./theme";
import { ISSUE_START_PANEL, NEW_WORK_PANEL } from "./work-panel";
import { flowHref, waitText } from "./issue-flow";
import { startLabel, type createNewWork, type ProposedWork } from "./new-work";
import { journalCaught } from "../journal";
import {
  LANES,
  MEANING,
  laneName,
  laneOf,
  statusNotes,
  statusLine,
  statusText,
  statusTime,
} from "./meaning";

type Work = {
  key: string;
  title: string;
  means: Means | "draft";
  status?: WorkStatus;
  control?: "pause" | "resume" | "restart_failed" | undefined;
  agent: string;
  owner?: string | null;
  mine: boolean;
  repo: string;
  project?: string;
  detail: string;
  age: string;
  time?: string;
  elapsed: number;
  row?: IssueListItem;
  proposal?: ProposedWork;
  runner?: string;
  brief?: string;
  criteria?: string;
  result?: string;
  primary?: boolean;
  check?: boolean;
  blocker?: string;
  canControl?: boolean;
  canArchive?: boolean;
};
type Props = {
  list: IssueListResponse;
  merge?: MergeQueueResponse | null;
  newWork: ReturnType<typeof createNewWork>;
  viewer: string | null;
  local: boolean;
  reload: () => Promise<void>;
  search: string;
  savedOwner: "mine" | "all";
  open: (id: string, hash: string) => void;
  updateSearch: (search: string, owner: "mine" | "all") => void;
};

function duration(ms: number) {
  if (!Number.isFinite(ms)) return "—";
  const mins = Math.floor(ms / 60000);
  return mins < 1
    ? "Now"
    : mins < 60
      ? mins + "m"
      : mins < 1440
        ? Math.floor(mins / 60) + "h"
        : mins < 2880
          ? "Yesterday"
          : Math.floor(mins / 1440) + "d";
}

function controlOf(row: IssueListItem): Work["control"] {
  if (isAt(row, "resume")) return "resume";
  if (isAt(row, "retry")) return "restart_failed";
  return isAt(row, "agent", "interrupted") ? "pause" : undefined;
}

function workRows({ list, merge, newWork, viewer, local }: Props): Work[] {
  const now = Date.parse(list.generatedAt);
  const repositories = new Map(merge?.entries.map((e) => [e.itemId, e.repository]));
  const rows: Work[] = list.issues.map((row) => {
    const { status } = row;
    const { means } = status;
    const since = row.finishedAt ?? status.since;
    const elapsed = since ? Math.max(0, now - Date.parse(since)) : Infinity;
    const blockers = row.held?.reason === "blocked" ? row.held.blockers : row.blockers;
    const detail = statusText(status);
    return {
      key: row.id,
      blocker: isAt(row, "slot") ? blockers[0] : undefined,
      title: row.title,
      ...{ means, status },
      row,
      detail,
      owner: row.owner,
      mine: viewer !== null && row.ownerId === viewer,
      project: row.project?.name,
      agent: row.agent ? pastAgentName(row.agent) : "Unassigned",
      repo: row.repository ?? repositories.get(row.id) ?? list.project.repo,
      elapsed,
      age: duration(elapsed),
      time: statusTime(status, list.generatedAt),
      check: isAt(row, "closeout"),
      result: row.finishedAt ? detail : undefined,
      canArchive: local && row.archivable && row.version !== undefined,
      control: controlOf(row),
      canControl:
        local && row.version !== undefined && isAt(row, "agent", "interrupted", "resume", "retry"),
    };
  });
  const saved: Work[] = (newWork.saved ?? []).map((proposal) => ({
    key: proposal.key,
    title: proposal.title,
    proposal,
    means: "draft",
    agent: "Unassigned",
    owner: proposal.proposedByName ?? undefined,
    mine: viewer !== null && proposal.proposedBy === viewer,
    repo: proposal.repository ? newWork.repositoryName(proposal.repository) : "Unassigned",
    detail: proposal.brief,
    brief: proposal.brief,
    criteria: proposal.acceptanceCriteria ?? undefined,
    elapsed: proposal.proposedAt === undefined ? Infinity : now - proposal.proposedAt,
    age:
      proposal.proposedAt === undefined
        ? "—"
        : new Date(proposal.proposedAt).toDateString() === new Date(now).toDateString()
          ? "Today"
          : duration(now - proposal.proposedAt),
  }));
  return rows.concat(saved);
}

function usePreview(key: string | undefined, refresh: IssueListResponse) {
  const [result, set] = useState<{ key: string; detail?: IssueDetailResponse }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(id: string) {
      try {
        const response = await fetch(issuePath(id), {
          signal,
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) throw new Error("Could not load issue preview");
        const parsed = parseIssueDetailResponse(await response.json());
        if (!parsed.ok || parsed.response.issue.id !== id)
          throw new Error("Unexpected issue preview");
        if (!signal.aborted) set({ key: id, detail: parsed.response });
      } catch (error) {
        if (signal.aborted) return;
        journalCaught(error, "issueBrowser.preview", id);
        set({ key: id });
      }
    }
    void load(key);
    return () => controller.abort();
  }, [key, refresh]);
  return key && result?.key === key ? result : undefined;
}
function IconButton({ label, ...rest }: ComponentProps<typeof Button> & { label: string }) {
  return <Button variant="ghost" size="icon" title={label} aria-label={label} {...rest} />;
}
function Modal({
  title,
  close,
  children: body,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={ref}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div>
        <header className="line">
          <h2>{title}</h2>
          <IconButton className="ml-auto" label="Close" onClick={close}>
            <X />
          </IconButton>
        </header>
        <div className="dialogbody">{body}</div>
      </div>
    </dialog>
  );
}
function Menu({
  label,
  trigger,
  children: content,
  align = "right",
}: {
  label: string;
  trigger: ReactNode;
  children: (close: () => void) => ReactNode;
  align?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, set] = useState(false);
  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!ref.current?.contains(e.target as Node)) set(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        set(false);
        ref.current?.querySelector("button")?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <Button
        variant="outline"
        aria-label={label}
        aria-expanded={open}
        onClick={() => set(!open)}
        className="trigger"
      >
        {trigger}
      </Button>
      {open && <div className={"popup " + align}>{content(() => set(false))}</div>}
    </div>
  );
}
const tabs: readonly (readonly [IssueStateFilter, string])[] = [
  ["all", "All"],
  ...LANES,
  ["archived", "Archived"],
];
const lane = (w: Work) => (w.status ? laneOf(w.status) : "backlog");
const status = (w: Work) => (w.means === "draft" ? "Backlog" : MEANING[w.means].label);
const glyph = (w: Work) => (w.means === "draft" ? "not_started" : w.means);
const ownerLabel = (w: Work) => w.owner || "Unassigned";
const agent = (w: Work) => w.agent;
const groups = ["Status", "Repository", "None"];
const defaults = {
  query: "",
  status: "",
  repo: "",
  project: "",
  agent: "",
  mine: false,
  group: "Status",
  sort: "Recently updated",
  tab: "all" as IssueStateFilter,
};

function initialFilters({ search, savedOwner, list }: Props) {
  const parsed = issueFilterFromSearch(search, savedOwner);
  const params = new URLSearchParams(search);
  return {
    ...defaults,
    tab: shownTab(parsed.state),
    query: parsed.query,
    mine: parsed.owner === "mine",
    project:
      parsed.project === NO_PROJECT_FILTER
        ? "No project"
        : (list.issues.find((i) => i.project?.id === parsed.project)?.project?.name ??
          parsed.project),
    agent: parsed.agent,
    status: params.get("status") ?? "",
    repo: params.get("repo") ?? "",
    group: groups.find((group) => group === params.get("group")) ?? defaults.group,
    sort: params.get("sort") ?? defaults.sort,
  };
}

type PreviewActions = {
  decision: ReactNode;
  action: (w: Work) => void;
  inspect: (w: Work) => void;
  duplicate?: (w: Work) => void;
};
function State({ w }: { w: Work }) {
  return (
    <span
      className="line il-state"
      data-tone={w.means === "draft" ? "mute" : MEANING[w.means].tone}
    >
      <StatusGlyph state={glyph(w)} glyphOnly />
      {status(w)}
    </span>
  );
}
function Preview({
  w,
  decision,
  action,
  inspect,
  duplicate,
  archive,
  archived,
  close,
}: {
  w: Work;
  archive: () => void;
  archived: boolean;
  close?: () => void;
} & PreviewActions) {
  const notes = w.status ? [...statusNotes(w.status), w.time].filter(Boolean) : [];
  const controls: Record<NonNullable<Work["control"]>, [string, typeof Play]> = {
    resume: ["Resume", Play],
    pause: ["Pause", Pause],
    restart_failed: ["Retry", RotateCcw],
  };
  const press = w.proposal
    ? w.proposal.flow
      ? undefined
      : ([w.proposal.newIssue ? startLabel(w.proposal.newIssue) : "Start work", Play] as const)
    : w.blocker
      ? (["View blocker", ArrowRight] as const)
      : w.control && w.canControl
        ? controls[w.control]
        : undefined;
  const shortcut = !w.primary && press;
  const act = w.primary ? null : w.status?.act;
  const Icon = shortcut ? shortcut[1] : ArrowUpRight;
  const direct = w.primary
    ? "Open issue"
    : w.means === "draft"
      ? "Edit backlog item"
      : w.check
        ? "View checks"
        : w.result
          ? "View result"
          : "View details";
  return (
    <div className="issue-inspector">
      <header className="line">
        <code>{w.key}</code>
        <button type="button" aria-label="Copy issue ID" data-copy-issue={w.key}>
          <Copy size={13} />
        </button>
        <div className="line ml-auto">
          <button className="line il-open" onClick={() => inspect(w)}>
            {direct}
            <ArrowUpRight />
          </button>
          {close && (
            <IconButton label="Close preview" onClick={close}>
              <X />
            </IconButton>
          )}
        </div>
      </header>
      <h2>{w.title}</h2>
      <div className="line il-current">
        <State w={w} />
        <small>·</small>
        <small>{w.age}</small>
      </div>
      <p className="il-brief">{w.brief}</p>
      {w.primary && decision ? (
        <div className="il-decision">
          <div className="line">
            <Sparkles />
            Agent
          </div>
          {decision}
        </div>
      ) : (
        <div className="il-update">
          <h3>{w.result ? "Result" : "Now"}</h3>
          <p>{w.status ? statusLine(w.status) : w.detail}</p>
          {notes.length > 0 && <small>{notes.join(" · ")}</small>}
          {w.proposal?.newIssue && <p>{w.proposal.newIssue.line}</p>}
          {w.proposal?.flow && <a href={flowHref(w.proposal.flow)}>{waitText(w.proposal.flow)}</a>}
          {shortcut && (
            <Button variant="outline" onClick={() => action(w)}>
              <Icon />
              {shortcut[0]}
            </Button>
          )}
          {act && <a href={act.href}>{act.label}</a>}
        </div>
      )}
      {w.criteria && (
        <details>
          <summary>
            <ChevronDown />
            Acceptance criteria
          </summary>
          <p>{w.criteria}</p>
        </details>
      )}
      <dl>
        {[
          [BookMarked, "Repository", w.repo],
          [Folder, "Project", w.project || "No project"],
          [UserRound, "Owner", ownerLabel(w)],
          [Bot, "Agent", agent(w)],
          [Server, "Runner", w.runner],
        ].map(([icon, label, value]) => {
          const Symbol = icon as typeof Bot;
          return value ? (
            <div key={String(label)} className="fact">
              <dt>
                <Symbol />
                {String(label)}
              </dt>
              <dd>{String(value)}</dd>
            </div>
          ) : null;
        })}
      </dl>
      <div className="il-options">
        {duplicate && (
          <button className="line" onClick={() => duplicate(w)}>
            <CopyPlus />
            Use as new work
          </button>
        )}
        {w.canArchive && (
          <button className="line" onClick={archive}>
            {archived ? <ArchiveRestore /> : <Archive />}
            {archived ? "Restore issue" : "Archive issue"}
          </button>
        )}
      </div>
    </div>
  );
}

export function IssueBrowser(props: Props) {
  const { list, newWork, open, local, updateSearch, reload } = props;
  const cancelled = showsCancelled();
  const work = workRows(props).filter((w) => cancelled || lane(w) !== "cancelled");
  const shownTabs = tabs.filter(([tab]) => cancelled || tab !== "cancelled");
  const [filters, set] = useState(() => initialFilters(props));
  // Why: A link can hold an agent's ID, and its label may arrive after the first paint.
  const f = { ...filters, agent: pastAgentName(filters.agent) };
  const [selected, select] = useState(() => new URLSearchParams(props.search).get("preview") ?? "");
  const [preview, show] = useState(true);
  const [notice, notify] = useState("");
  const [busy, setBusy] = useState(false);
  function patch(changes: Partial<typeof defaults>) {
    const next = { ...filters, ...changes };
    // Why: A label only works in a link while its agent is installed; the ID always does.
    next.agent =
      list.issues.find((i) => i.agent && pastAgentName(i.agent) === pastAgentName(next.agent))
        ?.agent ?? next.agent;
    set(next);
    const owner = next.mine ? "mine" : "all";
    const search = issueFilterSearch(props.search, {
      state: next.tab,
      query: next.query,
      owner,
      agent: next.agent,
      project:
        next.project === "No project"
          ? NO_PROJECT_FILTER
          : (list.issues.find((i) => i.project?.name === next.project)?.project?.id ??
            next.project),
    });
    const params = new URLSearchParams(search);
    for (const k of ["repo", "status", "group", "sort"] as const) {
      if (next[k] === defaults[k]) params.delete(k);
      else params.set(k, next[k]);
    }
    params.delete("preview");
    updateSearch(params.size ? "?" + params.toString() : "", owner);
  }
  const [folded, fold] = useState<string[]>([]);
  const [marked, mark] = useState<string[]>([]);

  const [small, setSmall] = useState(() => matchMedia("(max-width: 980px)").matches);
  const [sheet, showSheet] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const [lastChange, undoable] = useState<BulkArchiveTarget[]>([]);
  useEffect(() => {
    const mq = matchMedia("(max-width: 980px)");
    const change = () => {
      setSmall(mq.matches);
      showSheet(false);
    };
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);
  const matches = work.filter(
    (w) =>
      (!f.status || f.status === status(w)) &&
      (!f.repo || f.repo === w.repo) &&
      (!f.project || f.project === (w.project || "No project")) &&
      (!f.agent || f.agent === agent(w)) &&
      (!f.mine || w.mine) &&
      [
        w.title,
        w.key,
        w.detail,
        w.proposal && !w.proposal.repository ? undefined : w.repo,
        w.project,
        w.row?.agent ? agent(w) : undefined,
        w.owner,
        status(w),
        w.runner,
        w.brief,
      ]
        .join(" ")
        .toLowerCase()
        .includes(f.query.trim().toLowerCase()),
  );
  const rows = (tab: IssueStateFilter) =>
    matches.filter((w) =>
      w.row?.archivedAt !== undefined ? tab === "archived" : tab === "all" || tab === lane(w),
    );
  const filtered = rows(f.tab).sort((a, b) =>
    f.sort === "Title"
      ? a.title.localeCompare(b.title)
      : f.sort === "Issue ID"
        ? b.key.localeCompare(a.key)
        : f.sort === "Oldest first"
          ? b.elapsed - a.elapsed
          : a.elapsed - b.elapsed,
  );
  const keyOf = (w: Work) =>
    f.group === "Repository" ? w.repo : f.group === "None" ? "All issues" : laneName(lane(w));
  const titles: readonly string[] =
    f.group === "Status" ? LANES.map(([, name]) => name) : [...new Set(filtered.map(keyOf))].sort();
  const sections = titles
    .map((name) => ({ name, items: filtered.filter((w) => keyOf(w) === name) }))
    .filter((g) => g.items.length);
  const visible = sections.flatMap((g) => (folded.includes(g.name) ? [] : g.items));
  const current = visible.find((w) => w.key === selected) || visible[0];
  useEffect(() => {
    if (current && current.key !== selected) select(current.key);
  }, [current?.key, selected, select]);
  const opts = {
    status: [...work.map(status), ...(f.status ? [f.status] : [])],
    repo: work.map((w) => w.repo),
    project: work.map((w) => w.project || "No project"),
    agent: [...work.map(agent), ...(f.agent ? [f.agent] : [])],
  };
  const labels = {
    status: "Status",
    repo: "Repository",
    project: "Project",
    agent: "Agent",
  };
  const filterKeys = Object.keys(opts) as (keyof typeof opts)[];
  const count = filterKeys.filter((k) => f[k]).length + Number(f.mine);
  const restore = f.tab === "archived";
  const eligible = visible.filter((w) => w.canArchive);
  const selectedDone = eligible.filter((w) => marked.includes(w.key)).map((w) => w.key);

  const result = usePreview((preview && !small) || sheet ? current?.row?.id : undefined, list);
  const detail = result?.detail;
  const questions = detail?.questions.filter((q) => q.itemId === detail.issue.id) ?? [];
  const decision =
    detail && questions.length ? (
      <div className="issue-page issue-transcript">
        {themedMarkup(
          issueQuestions(
            detail.issue.id,
            questions.map((q) => (local ? q : { ...q, answerable: false })),
            { tracker: null, inline: true },
          ),
        )}
      </div>
    ) : null;
  const runInfo = detail?.runs.find((r) => r.id === detail.issue.runId);
  const shown: Work | undefined = current && {
    ...current,
    primary: !!decision,
    owner: detail?.issue.owner ?? current.owner,
    runner: runInfo?.runner ?? undefined,
    brief: current.proposal
      ? current.brief
      : (detail?.request?.description ??
        (result && !detail ? "Could not load preview. Open the issue to view details." : "")),
    criteria: detail?.request?.acceptanceCriteria ?? current.criteria,
  };
  async function updateArchive(keys: string[], reverse = false) {
    if (busy || !local) return;
    const archived = reverse ? restore : !restore;
    const targets = reverse ? lastChange : freezeBulkArchive(list.issues, keys, archived);
    if (!targets.length) return;
    setBusy(true);
    try {
      const outcome = await runBulkArchive(targets, archived, sendArchive);
      const n = outcome.succeeded.length;
      notify(
        n === targets.length
          ? n + (n === 1 ? " issue" : " issues") + (archived ? " archived" : " restored")
          : bulkArchiveSummary(outcome),
      );
      mark([...outcome.stale, ...outcome.failed].map((t) => t.itemId));
      showSheet(false);
      // Invariant: Undo must not act on a newer revision than the one our operation created.
      undoable(
        reverse
          ? []
          : targets
              .filter((t) => outcome.succeeded.includes(t.itemId))
              .map((t) => ({ ...t, version: t.version + 1 })),
      );
      await reload();
    } finally {
      setBusy(false);
    }
  }
  function inspect(w: Work) {
    if (w.proposal) newWork.openProposal(w.proposal.itemId, "edit");
    else open(w.key, w.check ? "#issue-closeout" : w.primary ? "#issue-questions" : "");
  }
  async function action(w: Work) {
    if (busy || !local) return;
    if (w.proposal) return newWork.openProposal(w.proposal.itemId, "start");
    if (w.blocker) return open(w.blocker, "");
    if (
      !detail ||
      detail.issue.id !== w.key ||
      detail.issue.noControls ||
      !w.canControl ||
      !w.control
    )
      return;
    setBusy(true);
    try {
      const queued = await sendExecutionControl(w.key, w.control, {
        workItemId: detail.issue.workItemId,
        version: w.row?.version,
      });
      notify(queued ? "Action queued." : "Issue updated.");
      await reload();
      if (w.control === "resume" && f.tab === "paused") patch({ tab: "all" });
    } catch (error) {
      notify(error instanceof Error ? error.message : "The action failed.");
    } finally {
      setBusy(false);
    }
  }
  function duplicate(w: Work) {
    showSheet(false);
    newWork.reuse({
      title: w.title,
      brief: w.brief ?? "",
      acceptanceCriteria: w.criteria ?? "",
      repository: w.repo,
    });
  }
  function reset() {
    patch(defaults);
    fold([]);
    mark([]);
    notify("");
    undoable([]);
  }
  function pick(w: Work) {
    select(w.key);
    show(true);
    if (small) showSheet(true);
  }
  function run(w: Work) {
    showSheet(false);
    void action(w);
  }
  function view(w: Work) {
    showSheet(false);
    inspect(w);
  }
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        document.querySelector("dialog[open],.popup,.work-panel:popover-open") ||
        (e.target as HTMLElement)?.matches("input,textarea,select,[contenteditable=true]")
      )
        return;
      if (e.key === "/") {
        e.preventDefault();
        search.current?.focus();
        return;
      }
      if (small || !current) return;
      if (e.key === "j" || e.key === "k") {
        const i = visible.indexOf(current) + (e.key === "j" ? 1 : -1);
        const next = visible[i];
        if (next) {
          pick(next);
          document.getElementById("row-" + next.key)?.scrollIntoView({ block: "nearest" });
        }
      }
      if (e.key === "Enter" && e.target === document.body) view(current);
    }
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  const inspector = shown && (
    <Preview
      key={shown.key}
      w={{
        ...shown,
        canControl:
          !busy &&
          !!detail &&
          !!detail.issue.workItemId &&
          !detail.issue.noControls &&
          shown.canControl,
      }}
      decision={decision}
      action={run}
      inspect={view}
      duplicate={newWork.saved && (detail || shown.proposal) ? duplicate : undefined}
      archived={restore}
      archive={() => void updateArchive([shown.key])}
      close={small ? undefined : () => show(false)}
    />
  );
  return (
    <div className="issue-browser" aria-busy={busy}>
      <h1 className="sr-only">Issues</h1>
      <div className="ov-top">
        <div className="line ov-tabs">
          {shownTabs.map(([tab, name]) => (
            <button
              key={tab}
              aria-pressed={f.tab === tab}
              onClick={() => {
                patch({ tab });
                fold([]);
                mark([]);
                notify("");
                undoable([]);
              }}
            >
              {name} <span>{rows(tab).length}</span>
            </button>
          ))}
        </div>
        <div className="line il-tools">
          <label className="line il-search">
            <Search />
            <input
              type="search"
              aria-label="Search issues"
              placeholder={small ? "Search…" : "Search issues…"}
              ref={search}
              value={f.query}
              onChange={(e) => {
                patch({ query: e.target.value });
                fold([]);
              }}
            />
            {!f.query && <kbd>/</kbd>}
          </label>
          <Menu
            label="Filter issues"
            trigger={
              <>
                <ListFilter />
                Filters{count > 0 && <b>{count}</b>}
              </>
            }
          >
            {(close) => (
              <div className="il-settings">
                <h3>Filter issues</h3>
                {filterKeys.map((k) => (
                  <label key={k}>
                    {labels[k]}
                    <select
                      value={f[k]}
                      onChange={(e) => {
                        patch({ [k]: e.target.value });
                        fold([]);
                      }}
                    >
                      <option value="">All</option>
                      {[...new Set(opts[k])].sort().map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </label>
                ))}
                <label className="line">
                  <input
                    type="checkbox"
                    checked={f.mine}
                    onChange={() => patch({ mine: !f.mine })}
                  />
                  Only my issues
                </label>
                <div className="line">
                  <button
                    onClick={() =>
                      patch({
                        mine: false,
                        status: "",
                        agent: "",
                        repo: "",
                        project: "",
                      })
                    }
                  >
                    Clear
                  </button>
                  <button onClick={close}>Done</button>
                </div>
              </div>
            )}
          </Menu>
          <Menu
            label="List display"
            trigger={
              <>
                <ArrowDownUp />
                <span>Display</span>
              </>
            }
          >
            {(close) => (
              <div className="il-settings">
                <label>
                  Group by
                  <select
                    value={f.group}
                    onChange={(e) => {
                      patch({ group: e.target.value });
                      fold([]);
                    }}
                  >
                    {groups.map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Sort by
                  <select value={f.sort} onChange={(e) => patch({ sort: e.target.value })}>
                    {["Recently updated", "Oldest first", "Issue ID", "Title"].map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
                <div className="line">
                  <button
                    onClick={() => {
                      patch({ sort: defaults.sort, group: defaults.group });
                      fold([]);
                    }}
                  >
                    Reset
                  </button>
                  <button onClick={close}>Done</button>
                </div>
              </div>
            )}
          </Menu>
        </div>
        <div className="line ov-heading">
          <div className="line">
            {!small && (
              <IconButton
                label={preview ? "Hide preview" : "Show preview"}
                onClick={() => show(!preview)}
              >
                {preview ? <PanelRightClose /> : <PanelRightOpen />}
              </IconButton>
            )}
            <button
              className="btn work-panel-open start-button"
              popoverTarget={ISSUE_START_PANEL}
              data-panel-open={ISSUE_START_PANEL}
              hidden
            >
              Start from an issue
            </button>
            <button
              className="btn primary work-panel-open new-button"
              popoverTarget={NEW_WORK_PANEL}
              data-panel-open={NEW_WORK_PANEL}
              aria-keyshortcuts="c"
              hidden
            >
              <Plus /> New work
            </button>
          </div>
        </div>
      </div>
      {count > 0 && (
        <div className="line il-filters">
          {filterKeys.map(
            (k) =>
              f[k] && (
                <button className="line" key={k} onClick={() => patch({ [k]: "" })}>
                  {f[k]}
                  <X />
                </button>
              ),
          )}
          {f.mine && (
            <button className="line" onClick={() => patch({ mine: false })}>
              Mine
              <X />
            </button>
          )}
        </div>
      )}
      {notice && (
        <div role="status" className="line ov-notice">
          <Check />
          {notice}
          {lastChange.length > 0 && / (archived|restored)$/.test(notice) && (
            <button className="il-open" onClick={() => void updateArchive([], true)}>
              Undo
            </button>
          )}
          <IconButton label="Dismiss" className="ml-auto" onClick={() => notify("")}>
            <X />
          </IconButton>
        </div>
      )}
      <div className={"il-layout " + (preview && !small && current ? "with-inspector" : "")}>
        <div className="il-table" aria-label="Issue list">
          {filtered.length > 0 && (
            <div className="il-grid il-labels">
              <span>ID</span>
              <span>Issue</span>
              <span className="il-repo">Repository</span>
              <span className="il-agent">Agent</span>
              <span className="il-status">Status</span>
              <span className="il-age">Age</span>
              <span />
            </div>
          )}
          {sections.map(({ name, items }) => (
            <section key={name}>
              {f.group !== "None" && (
                <div className="line il-group">
                  <button
                    className="line ov-group-head"
                    aria-expanded={!folded.includes(name)}
                    onClick={() =>
                      fold((old) =>
                        old.includes(name) ? old.filter((n) => n !== name) : [...old, name],
                      )
                    }
                  >
                    <ChevronDown />
                    {name}
                    <span>{items.length}</span>
                  </button>
                  {items.every((w) => w.canArchive) && !folded.includes(name) && (
                    <button
                      className="il-select"
                      onClick={() =>
                        mark(
                          items.every((w) => marked.includes(w.key))
                            ? marked.filter((k) => !items.some((w) => w.key === k))
                            : [...marked, ...items.map((w) => w.key)],
                        )
                      }
                    >
                      {items.every((w) => marked.includes(w.key)) ? "Deselect all" : "Select all"}
                    </button>
                  )}
                </div>
              )}
              {!folded.includes(name) &&
                items.map((w) => {
                  const chosen = ((preview && !small) || sheet) && current?.key === w.key;
                  return (
                    <div
                      className="il-row"
                      data-issue-id={w.key}
                      key={w.key}
                      id={"row-" + w.key}
                      data-picked={chosen}
                    >
                      <button
                        className="il-grid"
                        aria-label={
                          "Preview " + w.key + " " + w.title + " · " + status(w) + " · " + w.detail
                        }
                        aria-pressed={chosen}
                        onClick={() => pick(w)}
                      >
                        <code className="il-key">{w.key}</code>
                        <span className="il-title">
                          <b>{w.title}</b>
                          <small>{w.detail}</small>
                        </span>
                        <span className="il-repo" title={w.repo}>
                          {w.repo.split("/").at(-1)}
                        </span>
                        <span className="il-agent">{agent(w)}</span>
                        <span className="il-status">
                          <State w={w} />
                        </span>
                        <small className="il-age">{w.age.replace(" ago", "")}</small>
                        <ChevronRight className="il-arrow" />
                      </button>
                      {w.canArchive && (
                        <input
                          aria-label={"Select " + w.key}
                          type="checkbox"
                          checked={marked.includes(w.key)}
                          onChange={() =>
                            mark((old) =>
                              old.includes(w.key)
                                ? old.filter((k) => k !== w.key)
                                : [...old, w.key],
                            )
                          }
                        />
                      )}
                    </div>
                  );
                })}
            </section>
          ))}
          {!filtered.length && (
            <div className="ov-empty">
              <FolderOpen />
              <h2>
                {f.tab === "backlog" && !count && !f.query
                  ? "No backlog items"
                  : restore && !count && !f.query
                    ? "No archived issues"
                    : "No matching issues"}
              </h2>
              {f.tab === "backlog" && !count && !f.query && (
                <p>Choose New work and select Add to backlog.</p>
              )}
              <Button variant="outline" onClick={reset}>
                Show all issues
              </Button>
            </div>
          )}
          {selectedDone.length > 0 && (
            <div className="line il-bulk">
              {selectedDone.length} selected
              <Button
                size="compact"
                disabled={busy}
                onClick={() => void updateArchive(selectedDone)}
              >
                {restore ? <ArchiveRestore /> : <Archive />}
                {restore ? "Restore selected" : "Archive selected"}
              </Button>
              <IconButton label="Clear selection" onClick={() => mark([])}>
                <X />
              </IconButton>
            </div>
          )}
        </div>
        {preview && !small && current && (
          <aside className="il-rail" aria-label="Issue preview">
            {inspector}
          </aside>
        )}
      </div>
      {small && sheet && current && (
        <Modal title="Issue preview" close={() => showSheet(false)}>
          {inspector}
        </Modal>
      )}
    </div>
  );
}

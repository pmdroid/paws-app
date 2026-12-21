import { createElement, Fragment } from "react";
import {
  compactAge,
  controls,
  dismissForm,
  findingGroupsRequest,
  findingPlace,
  findingsColumns,
  findingsFacts,
  findingsRow,
  groupingRun,
  plain,
  renderFindingGroups,
  utcDate,
  type FindingsPosition,
} from "./finding-groups";
import type { FindingGroupAction, FindingGroupsResponse } from "../finding-groups";
import { journalCaught } from "../journal";
import {
  DEFAULT_FINDING_FILTER,
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FINDINGS_API_PATH,
  findingQuery,
  parseFindingQuery,
  type FindingAction,
  type FindingFilter,
  type FindingStatus,
  type FindingView,
  type FindingsResponse,
} from "../findings";
import { readCsrfToken } from "./csrf";
import { findingSettingsRequest, renderGrouping } from "./finding-settings";
import { esc } from "./format";
import { routeHref } from "./route";
import { renderMarkup, themedMarkup } from "./theme";
import { filterChip, keyboardFooter, toolbar } from "./ui/design-markup";

export type FindingsView = {
  data: FindingsResponse | null;
  groups?: FindingGroupsResponse | null;
  groupingTime?: string;
  groupsError?: string | null;
  mode?: "findings" | "groups";
  filter: FindingFilter;
  busy: boolean;
  error: string | null;
  /** The last change's outcome, read out to screen readers. */
  message: string;
  /** Whether this page can change findings: it reads a live engine on its own origin. */
  local: boolean;
  /** The time ages are counted to; the current time when absent. */
  now?: number;
} & Partial<FindingsPosition>;

const STATUS_LABEL: Record<FindingStatus, string> = {
  open: "Open",
  filed: "Filed",
  dismissed: "Dismissed",
  gone: "Gone",
};

const WHY_LABEL: Record<FindingView["why"], string> = {
  "pre-existing": "In code the change did not touch",
  "below failOn": "Below the review's fail-on level",
  "meets failOn": "Meets the review's fail-on level",
};

const FINDINGS_KEYS = [
  ["j/k", "move"],
  ["enter", "open"],
  ["f", "filter"],
  ["?", "all shortcuts"],
] as const;

/** The Findings page: a toolbar, a filter bar, then one row per finding or per group. */
export function renderFindings(view: FindingsView): string {
  const groups = view.mode === "groups";
  const bars = `${toolbar("Findings", modeTabs(view), renderGrouping(view.groups, view.local, view.busy, view.groupingTime))}${groups ? groupsBar(view) : filterBar(view)}`;
  const body = groups ? groupsBody(view) : findingsBody(view);
  const keys = keyboardFooter({
    shortcuts: groups ? FINDINGS_KEYS.filter(([key]) => key !== "f") : FINDINGS_KEYS,
  });
  return `<div class="findings-list">${bars}<div class="findings-body">${body}</div>${keys}</div>`;
}

function severityTotal(data: FindingsResponse): number {
  return FINDING_SEVERITIES.reduce((sum, severity) => sum + (data.counts[severity] ?? 0), 0);
}

/** A tab that shows no count until its data is here. */
function tab(attributes: string, label: string, count: number | undefined, active: boolean) {
  return `<button class="ds-tab" type="button" ${attributes} aria-pressed="${active}">${label}${count === undefined ? "" : `<span class="ds-count">${count}</span>`}</button>`;
}

function modeTabs(view: FindingsView): string {
  const findings = view.data ? severityTotal(view.data) : undefined;
  return plain(
    tab('data-findings-mode="findings"', "Findings", findings, view.mode !== "groups") +
      tab(
        'data-findings-mode="groups"',
        "Groups",
        view.groups?.groups.length,
        view.mode === "groups",
      ),
  );
}

function message(view: FindingsView): string {
  return `<p class="findings-message" role="status" data-findings-message="">${esc(view.message)}</p>`;
}

function groupsBar(view: FindingsView): string {
  const run =
    view.local && view.groups?.canRun
      ? controls(
          `<button class="btn" type="button" data-group-action="run"${view.busy ? " disabled" : ""}>Run now</button>`,
        )
      : "";
  return plain(
    `<div class="ds-toolbar findings-bar"><p class="findings-tally" role="status">${view.groups ? esc(groupingRun(view.groups)) : ""}</p>${message(view)}${run}</div>`,
  );
}

function filterBar(view: FindingsView): string {
  const { data, filter } = view;
  const kind = filter.status === "all" ? "" : `${STATUS_LABEL[filter.status].toLowerCase()} `;
  const severities = [
    ["", "All", data ? severityTotal(data) : undefined] as const,
    ...FINDING_SEVERITIES.map((name) => [name, name, data?.counts[name]] as const),
  ]
    .map(([value, label, count]) =>
      tab(
        `data-findings-severity="${value}" aria-label="${label}: ${count ?? 0} ${kind}finding${count === 1 ? "" : "s"}"`,
        label,
        count,
        filter.severity === value,
      ),
    )
    .join("");
  const names = (any: string, values: readonly string[]) => [
    ["", any] as const,
    ...values.map((value) => [value, value] as const),
  ];
  const repositories = withSelected(data?.repositories ?? [], filter.repository);
  const reviews = withSelected(data?.reviews ?? [], filter.review);
  const status = filter.status === "all" ? "Any status" : STATUS_LABEL[filter.status];
  return plain(`<div class="ds-toolbar findings-bar" role="search" aria-label="Filter findings">
    <div class="ds-tabs" role="group" aria-label="Findings per severity">${severities}</div>
    <div class="findings-chips">
      ${chip("status", "Status", status, filter.status !== DEFAULT_FINDING_FILTER.status)}
      ${options("status", filter.status, [
        ...FINDING_STATUSES.map((value) => [value, STATUS_LABEL[value]] as const),
        ["all", "Any status"],
      ])}
      ${chip("repository", "Repository", filter.repository || "Repository", filter.repository !== "")}
      ${options("repository", filter.repository, names("Any repository", repositories))}
      ${chip("review", "Review", filter.review || "Review", filter.review !== "")}
      ${options("review", filter.review, names("Any review", reviews))}
      ${chip("path", "Path starts with", filter.path || "Path starts with…", filter.path !== "")}
      <div class="findings-picker" id="findings-path" popover>
        <form data-findings-path="">${controls(`<input name="path" type="search" value="${esc(filter.path)}" aria-label="Path starts with" placeholder="src/" autocomplete="off" spellcheck="false" /><button class="btn" type="submit">Apply</button>`)}</form>
      </div>
    </div>
    ${message(view)}
  </div>`);
}

type PickedFilter = "status" | "repository" | "review";

function chip(name: PickedFilter | "path", label: string, value: string, set: boolean): string {
  return controls(
    filterChip(value, {
      popoverTarget: `findings-${name}`,
      "aria-label": value.startsWith(label) ? undefined : `${label}: ${value}`,
      ...{ "data-findings-chip": name, "data-set": set || undefined },
    }),
  );
}

function options(
  name: PickedFilter,
  current: string,
  choices: readonly (readonly [string, string])[],
): string {
  return `<div class="findings-picker" id="findings-${name}" popover>${choices
    .map(
      ([value, label]) =>
        `<button type="button" data-findings-pick="${name}" value="${esc(value)}" aria-pressed="${value === current}">${esc(label)}</button>`,
    )
    .join("")}</div>`;
}

/** A filter value the list no longer offers stays selectable, so the choices show what is applied. */
function withSelected(values: readonly string[], selected: string): string[] {
  return selected && !values.includes(selected) ? [...values, selected] : [...values];
}

function failure(text: string): string {
  return plain(
    `<div class="findings-error" role="alert">${esc(text)}${controls('<button class="btn" type="button" data-findings-action="reload">Retry</button>')}</div>`,
  );
}

function groupsBody(view: FindingsView): string {
  const error = view.groupsError ?? view.error;
  return `${error ? failure(error) : ""}${error && !view.groups ? "" : renderFindingGroups(view.groups ?? null, view)}`;
}

function findingsBody(view: FindingsView): string {
  const { data, filter } = view;
  if (!data)
    return view.error
      ? failure(view.error)
      : plain('<p class="findings-empty" role="status">Loading findings…</p>');
  const error = view.error ? failure(view.error) : "";
  if (!data.findings.length)
    return error + plain(`<p class="findings-empty" role="status">${emptyLine(filter)}</p>`);
  const at = { open: view.open ?? null, selected: view.selected ?? null };
  const now = view.now ?? Date.now();
  const rows = data.findings.map((finding) => row(finding, view, at, now)).join("");
  const cut =
    data.total > data.findings.length
      ? ` Showing the ${data.findings.length} seen last of ${data.total}. Narrow the filters to see the rest.`
      : "";
  return `${error}<div role="table" aria-label="Findings">${findingsColumns(["Sev", "Location", "Finding", "Repository", "Issues", "Age"])}${rows}</div>${plain(`<p class="findings-note">Findings that did not block a merge: in code the change did not touch, or below the review’s fail-on level. Each is listed once.${cut}</p>`)}`;
}

function emptyLine(filter: FindingFilter): string {
  const filtered = Object.entries(filter).some(
    ([key, value]) => value !== DEFAULT_FINDING_FILTER[key as keyof FindingFilter],
  );
  if (filtered) return "No findings match these filters.";
  return "No open findings. They appear when Closeout accepts a change whose review found something minor or pre-existing.";
}

function row(finding: FindingView, view: FindingsView, at: FindingsPosition, now: number): string {
  return findingsRow(
    {
      key: `finding-${finding.id}`,
      attributes: ` data-finding="${finding.id}" data-finding-status="${finding.status}"`,
      severity: finding.severity,
      title: findingPlace(finding),
      mono: true,
      text: finding.text,
      outcome:
        finding.status === "open"
          ? ""
          : finding.filedIssue
            ? `Filed as ${finding.filedIssue}`
            : STATUS_LABEL[finding.status],
      repository: finding.repository,
      count: finding.itemCount,
      age: compactAge(Date.parse(finding.firstSeenAt), now),
      detail: () => detail(finding, view),
    },
    at,
  );
}

function detail(finding: FindingView, view: FindingsView): string {
  const hidden = finding.itemCount - finding.items.length;
  const items = [
    ...finding.items.map(
      (item) =>
        `<a href="${routeHref({ view: "issues", id: item.id })}"><span class="findings-mono">${esc(item.id)}</span> ${esc(item.title)}</a>`,
    ),
    ...(hidden > 0 ? [`${hidden} more you cannot open`] : []),
  ];
  const facts: [string, string][] = [
    ["Why listed", WHY_LABEL[finding.why]],
    ["Review", `<span class="findings-mono">${esc(finding.review)}</span>`],
    ["Issues", items.map((item) => `<span>${item}</span>`).join("")],
    ["First seen", `${utcDate(finding.firstSeenAt)} UTC`],
    ["Last seen", `${utcDate(finding.lastSeenAt)} UTC`],
  ];
  const status = statusLine(finding);
  if (status) facts.push(["Status", status]);
  return `<p class="findings-full">${esc(finding.text)}</p>${findingsFacts(facts)}${view.local ? actions(finding, view.busy) : ""}`;
}

function statusLine(finding: FindingView): string {
  if (finding.status === "open" && finding.statusAt === null) return "";
  const when = finding.statusAt ? ` ${utcDate(finding.statusAt)} UTC` : "";
  const who = finding.statusBy ? ` by ${esc(finding.statusBy)}` : " by Paws";
  if (finding.status === "filed")
    return `Filed as <span class="findings-mono">${esc(finding.filedIssue ?? "")}</span>${who}${when}.`;
  if (finding.status === "dismissed")
    return `Dismissed${who}${when}: ${esc(finding.statusReason ?? "")}`;
  if (finding.status === "gone") return `Gone${when}: ${esc(finding.statusReason ?? "")}`;
  return `Reopened${who}${when}.`;
}

function actions(finding: FindingView, busy: boolean): string {
  if (finding.status === "filed") return "";
  const body =
    finding.status === "dismissed"
      ? controls(
          `<button class="btn" type="button" data-findings-action="reopen" data-finding-id="${finding.id}"${busy ? " disabled" : ""}>Reopen</button>`,
        )
      : dismissForm(
          `data-finding-dismiss="${finding.id}"`,
          "Why dismiss it?",
          "Dismiss finding",
          busy,
        );
  return `<div class="findings-actions">${body}</div>`;
}

/** `GET /api/findings` with the filter, or a dismiss or reopen with the CSRF token. */
export async function findingsRequest(
  engine: string,
  request: { filter: FindingFilter } | { action: FindingAction; csrf: string },
  fetchImpl: typeof fetch = fetch,
): Promise<FindingsResponse | { finding: FindingView }> {
  const read = "filter" in request;
  const response = await fetchImpl(
    new URL(`${FINDINGS_API_PATH}${read ? findingQuery(request.filter) : ""}`, engine),
    read
      ? { cache: "no-store", headers: { Accept: "application/json" } }
      : {
          method: "POST",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "x-paws-csrf": request.csrf,
          },
          body: JSON.stringify(request.action),
        },
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof body === "object" && body && "error" in body && typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`,
      { cause: response.status },
    );
  return body as FindingsResponse | { finding: FindingView };
}

/** Mounts the Findings page into `#findings-page` and keeps its filters in the address bar. */
export function createFindings(): {
  mount(root: HTMLElement, engine: string | null, source: string | undefined): void;
  /** Handles a key pressed on the page and says whether it did something. */
  key(key: string): boolean;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let groupsGeneration = 0;
  let view: FindingsView = {
    data: null,
    filter: DEFAULT_FINDING_FILTER,
    busy: false,
    error: null,
    message: "",
    local: false,
  };
  const paint = () => {
    if (!root) return;
    renderMarkup(root, createElement(Fragment, null, themedMarkup(renderFindings(view))));
    const grouping = root.querySelector<HTMLInputElement>('[name="finding-grouping"]');
    if (grouping) grouping.checked = view.groups?.enabled === true;
  };
  const closePicker = () => {
    const picker = root?.querySelector<HTMLElement>("[popover]:popover-open");
    if (!picker) return;
    picker.hidePopover();
    root?.querySelector<HTMLElement>(`[popovertarget="${picker.id}"]`)?.focus();
  };
  const openRow = (key: string) => {
    view.open = view.open === key ? null : key;
    view.selected = key;
    paint();
  };
  const load = async () => {
    if (!engine) return;
    const started = ++generation;
    view.busy = true;
    try {
      const data = (await findingsRequest(engine, { filter: view.filter })) as FindingsResponse;
      if (started !== generation) return;
      view.data = data;
      view.error = null;
    } catch (error) {
      journalCaught(error, "findings.createFindings.load", null);
      if (started === generation)
        view.error = error instanceof Error ? error.message : "Could not load findings.";
    } finally {
      if (started === generation) {
        view.busy = false;
        paint();
      }
    }
  };
  const loadGroups = async () => {
    if (!engine) return;
    const mounted = root;
    const started = ++groupsGeneration;
    try {
      const groups = (await findingGroupsRequest(engine)) as FindingGroupsResponse;
      const settings =
        view.local && groups.canChange
          ? await findingSettingsRequest(engine).catch(() => null)
          : null;
      if (root !== mounted || started !== groupsGeneration) return;
      view.groups = groups as FindingGroupsResponse;
      view.groupingTime = settings?.groupingTime;
      view.groupsError = null;
    } catch (error) {
      journalCaught(error, "findings.loadGroups", null);
      if (root === mounted && started === groupsGeneration)
        view.groupsError = "Could not load groups. Retry to refresh groups.";
    }
    if (root === mounted && started === groupsGeneration) paint();
  };
  const filterTo = async (filter: FindingFilter) => {
    view.filter = filter;
    view.message = "";
    const url = new URL(location.href);
    url.search = findingQuery(filter);
    history.replaceState(history.state, "", url);
    paint();
    await load();
  };
  const act = async (action: FindingAction) => {
    if (!engine || view.busy) return;
    view.busy = true;
    try {
      await findingsRequest(engine, { action, csrf: readCsrfToken(document) });
      view.message = action.action === "dismiss" ? "Finding dismissed." : "Finding reopened.";
      view.error = null;
    } catch (error) {
      journalCaught(error, "findings.createFindings.act", null);
      view.error = error instanceof Error ? error.message : "The change failed. Try again.";
    } finally {
      view.busy = false;
    }
    await load();
    await loadGroups();
  };
  const groupAct = async (action: FindingGroupAction) => {
    if (!engine || view.busy) return;
    view.busy = true;
    paint();
    try {
      await findingGroupsRequest(engine, action, readCsrfToken(document));
      view.message =
        action.action === "run" ? "Grouping queued. Refresh to see the result." : "Group updated.";
      view.error = null;
    } catch (error) {
      journalCaught(error, "findings.groupAct", null);
      view.error = error instanceof Error ? error.message : "The group action failed.";
    } finally {
      view.busy = false;
      paint();
    }
    await loadGroups();
    if (!view.error) await load();
  };
  const setGrouping = async (grouping: boolean) => {
    if (!engine || view.busy) return;
    view.busy = true;
    paint();
    try {
      await findingSettingsRequest(engine, { grouping });
      view.message = grouping ? "Daily grouping is on." : "Daily grouping is off.";
      view.error = null;
      closePicker();
    } catch (error) {
      journalCaught(error, "findings.setGrouping", null);
      view.error = error instanceof Error ? error.message : "Could not change grouping.";
    } finally {
      view.busy = false;
    }
    await loadGroups();
    paint();
  };
  const click = (event: Event) => {
    const target = event.target as Element;
    const mode = target.closest<HTMLButtonElement>("[data-findings-mode]");
    if (mode) {
      view.mode = mode.dataset.findingsMode as "findings" | "groups";
      view.message = "";
      paint();
      return;
    }
    const finding = target.closest<HTMLAnchorElement>("[data-group-finding]");
    if (finding) {
      event.preventDefault();
      view.mode = "findings";
      view.open = `finding-${finding.dataset.groupFinding}`;
      view.selected = view.open;
      void filterTo({ ...DEFAULT_FINDING_FILTER, status: "all" }).then(() =>
        root?.querySelector(`#${view.selected}`)?.scrollIntoView({ block: "center" }),
      );
      return;
    }
    const opener = target.closest<HTMLButtonElement>("[data-findings-open]");
    if (opener) {
      openRow(opener.dataset.findingsOpen!);
      return;
    }
    const pick = target.closest<HTMLButtonElement>("[data-findings-pick]");
    if (pick) {
      closePicker();
      const query = new URLSearchParams(findingQuery(view.filter));
      query.set(pick.dataset.findingsPick!, pick.value);
      void filterTo(parseFindingQuery(query));
      return;
    }
    const group = target.closest<HTMLButtonElement>("[data-group-action]");
    if (group) {
      const action = group.dataset.groupAction as "run" | "file" | "add";
      void groupAct(action === "run" ? { action } : { action, id: group.dataset.groupId! });
      return;
    }
    const severity = target.closest<HTMLButtonElement>("[data-findings-severity]");
    if (severity) {
      const value = severity.dataset.findingsSeverity as FindingFilter["severity"];
      void filterTo({ ...view.filter, severity: view.filter.severity === value ? "" : value });
      return;
    }
    const button = target.closest<HTMLButtonElement>("[data-findings-action]");
    if (!button) return;
    if (button.dataset.findingsAction === "reload") {
      void load();
      void loadGroups();
    }
    if (button.dataset.findingsAction === "reopen")
      void act({ id: Number(button.dataset.findingId), action: "reopen" });
  };
  const change = (event: Event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.name === "finding-grouping")
      void setGrouping(target.checked);
  };
  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (form.dataset.groupingTime !== undefined) {
      event.preventDefault();
      const groupingTime = form.querySelector<HTMLInputElement>('[name="groupingTime"]')!.value;
      if (!engine || view.busy || !view.groups?.canChange) return;
      view.groupingTime = groupingTime;
      view.busy = true;
      paint();
      void findingSettingsRequest(engine, { groupingTime })
        .then(
          (settings) => {
            view.groupingTime = settings.groupingTime;
            view.error = null;
            view.message = "Grouping time saved.";
            closePicker();
          },
          (error: unknown) => {
            view.error = error instanceof Error ? error.message : "Could not save grouping time.";
          },
        )
        .finally(() => {
          view.busy = false;
          paint();
        });
      return;
    }
    if (form.dataset.findingsPath !== undefined) {
      event.preventDefault();
      closePicker();
      void filterTo({ ...view.filter, path: String(new FormData(form).get("path") ?? "").trim() });
      return;
    }
    if (form.dataset.groupDismiss !== undefined) {
      event.preventDefault();
      void groupAct({
        action: "dismiss",
        id: form.dataset.groupDismiss,
        reason: String(new FormData(form).get("reason") ?? "").trim(),
      });
      return;
    }
    const id = form.dataset.findingDismiss;
    if (id === undefined) return;
    event.preventDefault();
    const reason = String(new FormData(form).get("reason") ?? "").trim();
    if (!reason) {
      view.error = "Say why the finding is dismissed.";
      paint();
      return;
    }
    void act({ id: Number(id), action: "dismiss", reason });
  };
  const toggle = (event: Event) => {
    const picker = event.target as HTMLElement;
    if (picker.matches("[popover]:popover-open"))
      picker
        .querySelector<HTMLElement>('input:not([type="checkbox"]), [aria-pressed="true"]')
        ?.focus();
  };
  const move = (step: 1 | -1): boolean => {
    const openers = [...(root?.querySelectorAll<HTMLElement>("[data-findings-open]") ?? [])];
    const at = openers.findIndex((opener) => opener.dataset.findingsOpen === view.selected);
    const next = openers[at < 0 ? 0 : Math.min(openers.length - 1, Math.max(0, at + step))];
    if (!next) return false;
    view.selected = next.dataset.findingsOpen!;
    paint();
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
    return true;
  };
  return {
    key(key) {
      if (!root?.isConnected || root.querySelector("[popover]:popover-open")) return false;
      if (key === "j") return move(1);
      if (key === "k") return move(-1);
      if (key === "f") {
        const first = root.querySelector<HTMLElement>("[data-findings-chip]");
        first?.focus();
        return first !== null;
      }
      if (key !== "Enter" || !view.selected || document.activeElement?.closest("a, button"))
        return false;
      openRow(view.selected);
      return true;
    },
    mount(next, nextEngine, source) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("toggle", toggle, true);
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      root.addEventListener("submit", submit);
      root.addEventListener("toggle", toggle, true);
      groupsGeneration++;
      view = {
        data: null,
        filter: parseFindingQuery(location.search),
        busy: false,
        error: engine ? null : "Connect to your Paws dashboard to see findings.",
        message: "",
        local: engine !== null && new URL(engine).origin === location.origin && source === "live",
      };
      paint();
      void load();
      void loadGroups();
    },
  };
}

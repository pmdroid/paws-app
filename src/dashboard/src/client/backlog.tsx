import { boardSetting, saveBoardSetting, SHOW_CANCELLED, showsCancelled } from "./board-view";
import { useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, Inbox, Play, SlidersHorizontal } from "lucide-react";
import { startLabel, type ProposedWork, type createNewWork } from "./new-work";
import { workContext } from "./overview-rail";
import { GridRow } from "./ui/design";
import { gridRow, statusGlyph } from "./ui/design-markup";
import { esc } from "./format";
import { flowHref, waitText } from "./issue-flow";

type Controller = ReturnType<typeof createNewWork>;
type Entry = ProposedWork & { repo: string };

function DisplayChoice({
  label,
  checked,
  change,
}: {
  label: string;
  checked: boolean;
  change: (value: boolean) => void;
}) {
  return (
    <Menu.CheckboxItem checked={checked} onCheckedChange={change} className="backlog-choice">
      <span>
        <Menu.CheckboxItemIndicator>
          <Check size={13} />
        </Menu.CheckboxItemIndicator>
      </span>
      {label}
    </Menu.CheckboxItem>
  );
}

export function useBacklog() {
  const key = "paws.issues.showBacklog";
  const [visible, setVisible] = useState(() => boardSetting(key) !== "no");
  const [cancelled, setCancelled] = useState(showsCancelled);
  return {
    visible,
    cancelled,
    display: (
      <Menu.Root modal={false}>
        <Menu.Trigger
          className="backlog-display"
          type="button"
          aria-label="Display options"
          title="Display options"
        >
          <SlidersHorizontal size={15} />
          <span>Display</span>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="kb-position" align="end" sideOffset={6}>
            <Menu.Popup className="kb-menu">
              <DisplayChoice
                label="Show backlog"
                checked={visible}
                change={(value) => {
                  setVisible(value);
                  saveBoardSetting(key, value ? "yes" : "no");
                }}
              />
              <DisplayChoice
                label="Show cancelled"
                checked={cancelled}
                change={(value) => {
                  setCancelled(value);
                  saveBoardSetting(SHOW_CANCELLED, value ? "yes" : "no");
                }}
              />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    ),
  };
}

export function backlogEntries(work?: Controller) {
  const entries = new Map<string, Entry>();
  if (work)
    for (const item of work.saved ?? []) {
      const repo = item.repository ? work.repositoryName(item.repository) : "Unassigned";
      entries.set(item.key, { ...item, repo });
    }
  return entries;
}
export function matchesBacklog(item: Entry, repo: string, term: string) {
  return (
    (!repo || item.repo === repo) &&
    [
      item.key,
      item.title,
      item.repo,
      item.brief,
      item.proposedByName,
      item.proposedPriority,
      "Backlog",
    ]
      .join(" ")
      .toLowerCase()
      .includes(term)
  );
}

export function BacklogRow({
  entry,
  work,
  selected,
  focus,
}: {
  entry: Entry;
  work: Controller;
  selected: boolean;
  focus: (key: string) => void;
}) {
  const edit = () => work.openProposal(entry.itemId, "edit");
  const priority = entry.proposedPriority ?? "normal";
  return (
    <GridRow className="overview-grid backlog-row" selected={selected}>
      <Inbox className="ds-glyph" size={15} aria-label="Backlog" />
      <button
        type="button"
        data-overview-open={entry.key}
        aria-label={"Edit " + entry.key}
        className="overview-id"
        onFocus={() => focus(entry.key)}
        onClick={edit}
      >
        {entry.key}
      </button>
      <button
        type="button"
        tabIndex={-1}
        className="overview-title"
        title={"Edit " + entry.key}
        onClick={edit}
      >
        <span>{entry.title}</span>
        <small>{workContext({ repository: entry.repo })}</small>
      </button>
      <span className="overview-detail" title={entry.brief}>
        {entry.newIssue?.line ?? priority.charAt(0).toUpperCase() + priority.slice(1) + " priority"}
      </span>
      <span className="overview-action">
        {entry.flow ? (
          <a className="overview-wait-link" href={flowHref(entry.flow)}>
            {waitText(entry.flow)}
          </a>
        ) : (
          <button
            type="button"
            aria-label={startLabel(entry.newIssue) + " " + entry.key}
            className="overview-wait-link"
            onClick={() => work.openProposal(entry.itemId, "start")}
          >
            <Play size={12} /> {startLabel(entry.newIssue)}
          </button>
        )}
      </span>
      <button
        type="button"
        className="overview-age"
        onClick={edit}
        aria-label={"Edit backlog item " + entry.key}
      >
        Edit
      </button>
    </GridRow>
  );
}

/* Invariant: The rows alone. The list puts them into its group for the work that has not started. */
export function listBacklog(work: Controller) {
  const entries = backlogEntries(work);
  return Array.from(entries.values(), (entry) => {
    const item = esc(entry.itemId),
      id = esc(entry.key);
    const button = 'type="button" data-item="' + item + '" ';
    const detail = entry.newIssue?.line ?? workContext({ repository: entry.repo });
    const start = esc(startLabel(entry.newIssue));
    return gridRow(
      {
        className: "issue-columns issue-row backlog-issue",
        role: "row",
        ...{
          "data-issue-state": "backlog",
          "data-issue-id": entry.key,
          "data-issue-project": "none",
          "data-issue-owner-id": entry.proposedBy ?? "",
          "data-issue-search": [
            entry.key,
            entry.title,
            entry.repo,
            entry.brief,
            entry.proposedByName,
            "Backlog",
          ].join(" "),
        },
      },
      [
        '<span role="cell">' + statusGlyph({ state: "queued", glyphOnly: true }) + "</span>",
        '<span role="cell" class="issue-id"><button ' +
          button +
          'data-action="backlog-edit" data-issue-open aria-label="Edit ' +
          id +
          '">' +
          id +
          "</button></span>",
        '<span role="cell" class="issue-title"><button ' +
          button +
          'data-action="backlog-edit" title="' +
          esc(entry.title) +
          '">' +
          esc(entry.title) +
          "</button></span>",
        '<span role="cell" class="issue-meta">—</span><span role="cell" class="issue-meta">—</span>',
        '<span role="cell" class="issue-detail" title="' +
          esc(detail) +
          '">' +
          esc(detail) +
          "</span>",
        '<span role="cell" class="issue-action">' +
          (entry.flow
            ? '<a href="' + esc(flowHref(entry.flow)) + '">' + esc(waitText(entry.flow)) + "</a>"
            : "<button " +
              button +
              'class="btn sm" aria-label="' +
              start +
              " " +
              id +
              '" data-action="backlog-start">' +
              start +
              "</button>") +
          "</span>",
        '<span role="cell" class="issue-age"><button ' +
          button +
          'data-action="backlog-edit" aria-label="Edit backlog item ' +
          id +
          '">Edit</button></span>',
      ].join(""),
    );
  }).join("");
}

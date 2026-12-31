import type { ItemState } from "../contract";
import { esc } from "./format";
import {
  issueVmPhaseLabel,
  issueVmProviderLabel,
  recoveryNote,
  type IssueVmRow,
} from "./issue-vms";
import { routeHref } from "./route";
import { settingsTable } from "./settings-markup";
import { statusGlyph } from "./ui/design-markup";

const VM_STATES: Record<IssueVmRow["state"], [ItemState, string]> = {
  creating: ["awaiting_input", "Creating"],
  awake: ["running", "Running"],
  asleep: ["queued", "Asleep"],
  unknown: ["stopped", "Status unknown"],
  deleting: ["verifying", "Removing"],
  failed: ["needs_human", "Failed"],
};

function since(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 2880 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

function vmRow(vm: IssueVmRow, now: number) {
  const [glyph, name] =
    vm.installed === false
      ? (["needs_human", "Plugin not installed"] as const)
      : VM_STATES[vm.state];
  const label =
    vm.installed === false || vm.phase === undefined ? name : issueVmPhaseLabel(vm.phase);
  const failure =
    vm.installed === false
      ? recoveryNote(vm)
      : vm.state === "failed"
        ? (vm.detail ?? vm.failure?.split(/\r?\n/, 1)[0])
        : null;
  return {
    cells: [
      `<span title="${esc(label)}">${statusGlyph({ state: glyph, label, glyphOnly: true })}</span>`,
      vm.identifier === null
        ? "Workflow"
        : `<a href="${esc(routeHref({ view: "issues", id: vm.identifier }))}" data-issue-link>${esc(vm.identifier)}</a>`,
      `<span title="${esc(vm.title)}">${esc(vm.title)}</span>${failure ? `<small title="${esc(failure)}">${esc(failure)}</small>` : ""}`,
      esc(vm.hostRunnerName ?? issueVmProviderLabel(vm)),
      vm.spec ? `${vm.spec.vcpus} vCPU / ${vm.spec.memoryGb} GB` : "Not known",
      since(now - vm.stateSince),
    ],
  };
}

export function issueVmTable(vms: readonly IssueVmRow[], label: string, now = Date.now()): string {
  return `<div class="settings-vm-list">${settingsTable({
    label,
    columns: [
      { label: "State", hidden: true },
      { label: "Issue" },
      { label: "Title" },
      { label: "Where" },
      { label: "Size" },
      { label: "Since", end: true },
    ],
    rows: vms.map((vm) => vmRow(vm, now)),
    empty: "No issue VMs right now.",
  })}</div>`;
}

import type { ItemState, StatusIssueVm } from "../contract";
import { durationLabel, esc } from "./format";
import { detailGlyph } from "./issue-detail";
import { routeHref } from "./route";

const PROVIDERS: Readonly<Record<string, string>> = {
  "exe-dev": "exe.dev",
  boat: "boat",
  hetzner: "Hetzner Cloud",
  host: "VM host",
};

const STATES = {
  creating: ["running", "Creating"],
  awake: ["running", "Running"],
  asleep: ["stopped", "Asleep"],
  unknown: ["awaiting_input", "Unknown"],
  deleting: ["verifying", "Removing"],
  failed: ["needs_human", "Failed"],
} satisfies Record<StatusIssueVm["state"], [ItemState, string]>;

const PHASES = {
  waiting: ["queued", "Waiting"],
  requested: [STATES.creating[0], "Requested"],
  creating: STATES.creating,
  securing: [STATES.creating[0], "Checking network protection"],
  booting: [STATES.creating[0], "Starting VM"],
  packages: [STATES.creating[0], "Installing packages"],
  installing: [STATES.creating[0], "Installing runner"],
  connecting: [STATES.creating[0], "Connecting"],
  online: ["queued", "Online"],
  ready: [STATES.awake[0], "Ready"],
  waking: [STATES.creating[0], "Waking"],
  sleeping: [STATES.creating[0], "Going to sleep"],
  asleep: STATES.asleep,
  failed: STATES.failed,
  removing: STATES.deleting,
} satisfies Record<NonNullable<StatusIssueVm["phase"]>, [ItemState, string]>;

export function issueVmStatus({ phase, state }: Pick<StatusIssueVm, "phase" | "state">) {
  return phase === undefined ? STATES[state] : PHASES[phase];
}

export function issueVmPhaseLabel(phase: string): string {
  const known: Readonly<Record<string, [ItemState, string]>> = PHASES;
  return Object.hasOwn(known, phase) ? (known[phase]?.[1] ?? "Status unknown") : "Status unknown";
}

export function issueVmProviderLabel(provider: string): string {
  return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider]! : provider;
}

export function issueVmProperty(vm: StatusIssueVm, generatedAt: string): string {
  const [tone, label] = issueVmStatus(vm);
  const provider = vm.phase === "waiting" ? "" : ` (${issueVmProviderLabel(vm.provider)})`;
  const name = `Issue VM${provider} · ${label}`;
  if (vm.phase === undefined) return esc(name);
  const elapsed = vm.since
    ? ` · ${durationLabel(Date.parse(generatedAt) - Date.parse(vm.since))}`
    : "";
  return `<span class="inline-block align-middle" aria-hidden="true">${detailGlyph(tone)}</span> ${esc(name + elapsed)}${vm.detail ? `<p class="muted">${esc(vm.detail)}</p>` : ""}`;
}

export type IssueVmRow = Pick<StatusIssueVm, "provider" | "state" | "phase" | "detail"> & {
  providerLabel?: string;
  installed?: boolean;
  providerVmId?: string | null;
  stateSince: number;
  failure: string | null;
  identifier: string;
  title: string;
  memberName: string | null;
  hostRunnerName: string | null;
  runnerId?: string | null;
  spec: { vcpus: number; memoryGb: number } | null;
};

export function recoveryNote(vm: { providerVmId?: string | null }) {
  return vm.providerVmId
    ? `Reinstall the plugin or check VM ${vm.providerVmId} at the provider and remove it there if unused.`
    : "Ask an admin to reinstall the plugin or check the VM at the provider.";
}

export function issueVmsMarkup(
  vms: readonly IssueVmRow[] | null,
  needsSetup: boolean,
  now: number,
  agentNotes?: (runnerId: string) => string,
): string {
  const settings = routeHref({ view: "workspace", page: "runner-vms" });
  const message =
    vms === null
      ? "Issue VMs could not be loaded."
      : needsSetup
        ? `Issue VMs aren't set up. Enable a provider plugin in <a href="${settings}">Workspace › Runner VMs</a> or <a href="#runner-add-dialog" data-add-vm-host>add a VM host</a>.`
        : "";
  const rows = vms
    ?.map((vm) => {
      const [glyph, state] =
        vm.installed === false
          ? (["needs_human", "Plugin not installed"] as const)
          : issueVmStatus(vm);
      const label =
        (vm.phase ?? vm.state) === "creating"
          ? `${state} · ${durationLabel(now - vm.stateSince)}`
          : state;
      const issue = routeHref({ view: "issues", id: vm.identifier });
      const provider = vm.providerLabel ?? issueVmProviderLabel(vm.provider);
      const details = [
        vm.memberName ?? "Unknown member",
        vm.hostRunnerName ? `${provider} · ${vm.hostRunnerName}` : provider,
        vm.spec ? `${vm.spec.vcpus} vCPU / ${vm.spec.memoryGb} GB` : "Size unavailable",
      ];
      const notes = vm.runnerId ? (agentNotes?.(vm.runnerId) ?? "") : "";
      const failed = glyph === "needs_human";
      const detail =
        vm.installed === false
          ? recoveryNote(vm)
          : (vm.detail ?? (failed ? vm.failure?.split(/\r?\n/, 1)[0] : null));
      return `<li class="ds-row runner-vm">${detailGlyph(glyph)}<div class="runner-row-name"><a class="work-title" href="${esc(issue)}"><span class="lin-id">${esc(vm.identifier)}</span> ${esc(vm.title)}</a><span class="runner-facts">${esc(details.join(" · "))}${vm.runnerId ? ` · <a href="${esc(routeHref({ view: "runners", id: vm.runnerId }))}">Runner</a>` : ""}</span>${notes}${detail ? `<span class="runner-note${failed ? " bad" : ""}">${esc(detail)}</span>` : ""}</div><span class="runner-state${failed ? " bad" : ""}">${esc(label)}</span></li>`;
    })
    .join("");
  if (!rows && !message) return "";
  const body = rows
    ? `<ul role="list" aria-labelledby="issue-vms-heading">${rows}</ul>`
    : `<p class="runner-line-note">${message}</p>`;
  return `<section aria-labelledby="issue-vms-heading" data-runners-section="issue-vms"><h2 class="ds-group" id="issue-vms-heading">Issue VMs<span class="ds-count">${vms?.length ?? 0}</span></h2>${body}</section>`;
}

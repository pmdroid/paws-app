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

function issueVmStatus({ phase, state }: Pick<StatusIssueVm, "phase" | "state">) {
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
  stateSince: number;
  failure: string | null;
  identifier: string;
  title: string;
  memberName: string | null;
  hostRunnerName: string | null;
  runnerId?: string | null;
  spec: { vcpus: number; memoryGb: number } | null;
};

export function issueVmsMarkup(
  vms: readonly IssueVmRow[] | null,
  needsSetup: boolean,
  now: number,
  agentTags?: (runnerId: string) => string,
): string {
  const settings = routeHref({ view: "workspace", page: "runner-vms" });
  const message =
    vms === null
      ? "Issue VMs could not be loaded."
      : needsSetup
        ? `Issue VMs aren't set up. Enable a provider plugin in <a href="${settings}">Workspace › Runner VMs</a> or <a href="#runner-add-dialog" data-add-vm-host>add a VM host</a>.`
        : "No issue VMs right now.";
  const rows = vms
    ?.map((vm) => {
      const [glyph, state] = issueVmStatus(vm);
      const label =
        (vm.phase ?? vm.state) === "creating"
          ? `${state} · ${durationLabel(now - vm.stateSince)}`
          : state;
      const issue = routeHref({ view: "issues", id: vm.identifier });
      const provider = issueVmProviderLabel(vm.provider);
      const details = [
        vm.memberName ?? "Unknown member",
        vm.hostRunnerName ? `${provider} · ${vm.hostRunnerName}` : provider,
        vm.spec ? `${vm.spec.vcpus} vCPU / ${vm.spec.memoryGb} GB` : "Size unavailable",
      ];
      const tags = vm.runnerId ? agentTags?.(vm.runnerId) : "";
      const failed = glyph === "needs_human";
      const detail = vm.detail ?? (failed ? vm.failure?.split(/\r?\n/, 1)[0] : null);
      return `<li class="grid min-w-0 items-start gap-1 border-b border-border py-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_9rem] sm:gap-x-4">
      <a class="work-title wrap-anywhere" href="${esc(issue)}"><span class="lin-id mr-1">${esc(vm.identifier)}</span> ${esc(vm.title)}</a>
      <span class="tag justify-self-start sm:col-start-3 sm:row-start-1 ${failed ? "text-state-failed" : ""}"><span aria-hidden="true">${detailGlyph(glyph)}</span>${esc(label)}</span>
      <span class="muted wrap-anywhere sm:col-start-2 sm:row-start-1">${esc(details.join(" · "))}</span>
      ${tags ? `<div class="flex flex-wrap gap-1.5 sm:col-span-full">${tags}</div>` : ""}
      ${detail ? `<p class="${failed ? "text-state-failed" : "muted"} wrap-anywhere sm:col-span-full">${esc(detail)}</p>` : ""}
    </li>`;
    })
    .join("");
  const body = rows ? `<ul role="list">${rows}</ul>` : `<p class="muted">${message}</p>`;
  return `<section class="flex min-w-0 flex-col gap-3" aria-labelledby="issue-vms-heading" data-runners-section="issue-vms"><h2 id="issue-vms-heading">Issue VMs</h2>${body}</section>`;
}

import type { ItemState, StatusIssueVm } from "../contract";
import { durationLabel, esc } from "./format";
import { detailGlyph } from "./issue-detail";
import { routeHref } from "./route";

const PROVIDERS: Readonly<Record<string, string>> = {
  "exe-dev": "exe.dev",
  boat: "boat",
  instabox: "InstaBox",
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

export function issueVmLabel(state: StatusIssueVm["state"]): string {
  return STATES[state][1];
}

export function issueVmProviderLabel(provider: string): string {
  return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider]! : provider;
}

export type IssueVmRow = Pick<StatusIssueVm, "provider" | "state"> & {
  stateSince: number;
  failure: string | null;
  identifier: string;
  title: string;
  memberName: string | null;
  hostRunnerName: string | null;
  spec: { vcpus: number; memoryGb: number } | null;
};

export function issueVmsMarkup(
  vms: readonly IssueVmRow[] | null,
  needsSetup: boolean,
  now: number,
): string {
  const settings = routeHref({ view: "workspace", page: "issue-vms" });
  const message =
    vms === null
      ? "Issue VMs could not be loaded."
      : needsSetup
        ? `Issue VMs aren't set up. Add a provider in <a href="${settings}">Workspace › Issue VMs</a> or <a href="#runner-add-dialog" data-add-vm-host>add a VM host</a>.`
        : "No issue VMs right now.";
  const rows = vms
    ?.map((vm) => {
      const [glyph, state] = STATES[vm.state];
      const label =
        vm.state === "creating" ? `${state} · ${durationLabel(now - vm.stateSince)}` : state;
      const issue = routeHref({ view: "issues", id: vm.identifier });
      const provider = issueVmProviderLabel(vm.provider);
      const details = [
        vm.memberName ?? "Unknown member",
        vm.hostRunnerName ? `${provider} · ${vm.hostRunnerName}` : provider,
        vm.spec ? `${vm.spec.vcpus} vCPU / ${vm.spec.memoryGb} GB` : "Size unavailable",
      ];
      const failure = vm.state === "failed" ? vm.failure?.split(/\r?\n/, 1)[0] : null;
      return `<li class="grid min-w-0 items-start gap-1 border-b border-border py-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_9rem] sm:gap-x-4">
      <a class="work-title wrap-anywhere" href="${esc(issue)}"><span class="lin-id mr-1">${esc(vm.identifier)}</span> ${esc(vm.title)}</a>
      <span class="tag justify-self-start sm:col-start-3 sm:row-start-1 ${vm.state === "failed" ? "text-state-failed" : ""}"><span aria-hidden="true">${detailGlyph(glyph)}</span>${esc(label)}</span>
      <span class="muted wrap-anywhere sm:col-start-2 sm:row-start-1">${esc(details.join(" · "))}</span>
      ${failure ? `<p class="text-state-failed wrap-anywhere sm:col-span-full">${esc(failure)}</p>` : ""}
    </li>`;
    })
    .join("");
  const body = rows ? `<ul role="list">${rows}</ul>` : `<p class="muted">${message}</p>`;
  return `<section class="flex min-w-0 flex-col gap-3" aria-labelledby="issue-vms-heading" data-runners-section="issue-vms"><h2 id="issue-vms-heading">Issue VMs</h2>${body}</section>`;
}

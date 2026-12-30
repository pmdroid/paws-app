import { request, ResourceFeedback, useResource } from "./costs-settings";
import { routeHref } from "./route";
import type { IssueVmRow } from "./issue-vms";
import { settingsTime } from "./settings-time";
import { renderMarkup } from "./theme";
import { SettingsRow, SettingsSection } from "./ui/design";
import { slot } from "./ui/design-markup";
import { vmSpendUsage, type VmSpend } from "./vm-spend";
import { workspaceReader } from "./workspace-identity";

const loadSpend = (signal: AbortSignal) =>
  request<VmSpend>("/api/settings/issue-vm/own-spend", { signal });

function OwnSpend({ spend }: { spend: VmSpend }) {
  return (
    <SettingsRow label="This month" hint="Only cloud VMs count towards this UTC monthly limit.">
      {slot(
        vmSpendUsage(
          spend,
          "You reached your monthly limit: no new cloud VMs start for your work this month. A workspace admin can raise it.",
        ),
      )}
    </SettingsRow>
  );
}

export type PersonalVm = Pick<
  IssueVmRow,
  "identifier" | "title" | "own" | "state" | "stateSince" | "phase" | "installed"
>;
type OwnVms = {
  vms: PersonalVm[];
  allowance: { inUse: number; limit: number; grantEndsAt: number | null };
};
const loadVms = (signal: AbortSignal) =>
  request<OwnVms>("/api/runners/issue-vms?own=1", { signal });

function personalState(vm: PersonalVm) {
  if (vm.installed === false) return "Ask an admin to restore the VM plugin";
  if (vm.phase === "waiting") return "Waiting for capacity";
  if (vm.state === "failed" || vm.phase === "failed") return "Failed · Open issue for help";
  if (vm.phase === "waking") return "Starting";
  return {
    creating: "Starting",
    awake: "Running",
    asleep: "Sleeping",
    unknown: "Status unknown",
    deleting: "Removing",
  }[vm.state];
}

function YourVms({ vms, allowance: { inUse, limit, grantEndsAt } }: OwnVms) {
  return (
    <>
      <SettingsRow label="In use" hint="Sleeping VMs count until the issue is finished.">
        <p data-vm-allowance="">
          {inUse} of {limit} in use
        </p>
        {limit === 0 ? (
          <p className="ds-hint">A workspace admin must give you a VM before your work can run.</p>
        ) : grantEndsAt !== null ? (
          slot(
            `<p class="ds-hint">A workspace admin gave you this limit until ${settingsTime(grantEndsAt)}.</p>`,
          )
        ) : null}
      </SettingsRow>
      <SettingsRow label="Live and recent">
        {vms.some((vm) => vm.own) ? (
          <table className="w-full text-left" aria-label="Your issue VMs">
            <thead className="sr-only">
              <tr>
                <th>Issue</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {vms
                .filter((vm) => vm.own)
                .map((vm) => (
                  <tr key={vm.identifier + "-" + vm.stateSince} className="border-b last:border-0">
                    <td className="py-3 pr-3 [overflow-wrap:anywhere]">
                      <a data-issue-link="" href={routeHref({ view: "issues", id: vm.identifier })}>
                        {vm.identifier}
                      </a>{" "}
                      · {vm.title}
                    </td>
                    <td className="py-3 text-right">{personalState(vm)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        ) : (
          <p>No recent VMs.</p>
        )}
      </SettingsRow>
    </>
  );
}

function VmCosts() {
  const vms = useResource(loadVms);
  const spend = useResource(loadSpend);
  return (
    <>
      <section aria-label="Your VMs" data-design-primitive="">
        <SettingsSection>Your VMs</SettingsSection>
        {vms.data ? (
          <YourVms {...vms.data} />
        ) : (
          <ResourceFeedback message={vms.message} retry={vms.retry} />
        )}
      </section>
      <section aria-label="What your cloud VMs cost" data-design-primitive="">
        <SettingsSection>What your cloud VMs cost</SettingsSection>
        {spend.data ? (
          <OwnSpend spend={spend.data} />
        ) : (
          <ResourceFeedback message={spend.message} retry={spend.retry} />
        )}
      </section>
    </>
  );
}

export function mountVmCosts(root: HTMLElement): void {
  renderMarkup(root, <VmCosts key={workspaceReader()} />, { preserveEdits: false });
}

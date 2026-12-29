import { request, ResourceFeedback, useResource } from "./costs-settings";
import { issueVmTable } from "./issue-vm-table";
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
    <SettingsRow
      label="This month"
      hint="What the cloud VMs of your work cost this UTC month, against the limit your admins set for each member. VMs on your workspace's own hosts aren't counted."
    >
      {slot(
        vmSpendUsage(
          spend,
          "You reached your monthly limit: no new cloud VMs start for your work this month. A workspace admin can raise it.",
        ),
      )}
    </SettingsRow>
  );
}

type OwnVms = {
  vms: IssueVmRow[];
  allowance: { inUse: number; limit: number; grantEndsAt: number | null };
};
const loadVms = (signal: AbortSignal) => request<OwnVms>("/api/runners/issue-vms", { signal });

function YourVms({ vms, allowance: { inUse, limit, grantEndsAt } }: OwnVms) {
  return (
    <>
      <SettingsRow
        label="In use"
        hint="How many issue VMs you have, and how many you can have at once. A sleeping VM counts until its issue is finished."
      >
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
      <SettingsRow label="Live and recent" hint="Your VMs, plus failures from the last day.">
        {slot(
          issueVmTable(
            vms.filter((vm) => vm.own),
            "Your issue VMs",
          ),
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

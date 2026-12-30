import { useEffect } from "react";
import { CheckCircle2, CircleAlert, ChevronRight, Info, TriangleAlert } from "lucide-react";
import { vmSummary } from "./account-summary";
import type { ViewStatus } from "./issue-tracker";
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
    <SettingsRow label="This month" hint="Only cloud VMs count toward this UTC month’s limit.">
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
        ) : grantEndsAt != null ? (
          slot(
            `<p class="ds-hint">A workspace admin gave you this limit until ${settingsTime(grantEndsAt)}.</p>`,
          )
        ) : null}
      </SettingsRow>
      {vms.some((vm) => vm.own) ? (
        <ul className="own-vms" aria-label="My VMs">
          {vms
            .filter((vm) => vm.own)
            .map((vm) => {
              const label = personalState(vm);
              const tone =
                vm.installed === false || vm.state === "failed" || vm.phase === "failed"
                  ? "bad"
                  : vm.phase === "waiting" || vm.state === "unknown"
                    ? "warn"
                    : vm.state === "creating" || vm.phase === "waking"
                      ? "accent"
                      : vm.state === "awake"
                        ? "ok"
                        : "mute";
              const Icon =
                tone === "ok"
                  ? CheckCircle2
                  : tone === "bad"
                    ? CircleAlert
                    : tone === "warn"
                      ? TriangleAlert
                      : Info;
              return (
                <li key={vm.identifier + "-" + vm.stateSince}>
                  <a
                    className="adm-row"
                    data-own-vm={vm.identifier}
                    data-issue-link=""
                    href={routeHref({ view: "issues", id: vm.identifier })}
                  >
                    <span className="adm-copy">
                      <b>{vm.title}</b>
                      <small>{vm.identifier}</small>
                    </span>
                    <span className={"flag " + tone}>
                      <Icon size={14} />
                      {label}
                    </span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </a>
                </li>
              );
            })}
        </ul>
      ) : (
        <p className="empty">No VMs in use.</p>
      )}
    </>
  );
}

type Report = (status: ViewStatus) => void;
function VmCosts({ report }: { report?: Report }) {
  const vms = useResource(loadVms);
  const spend = useResource(loadSpend);
  useEffect(() => {
    if (!report) return;
    const status: ViewStatus =
      spend.data && vms.data
        ? vmSummary(spend.data, vms.data)
        : spend.message || vms.message
          ? { tone: "warn", label: "Usage unavailable" }
          : { tone: "mute", label: "Checking usage" };
    let active = true;
    queueMicrotask(() => {
      if (active) report(status);
    });
    return () => {
      active = false;
    };
  }, [report, spend.data, spend.message, vms.data, vms.message]);
  return (
    <>
      <section aria-label="Your VMs" data-design-primitive="">
        <SettingsSection>Your issue VMs</SettingsSection>
        {vms.data ? (
          <YourVms {...vms.data} />
        ) : (
          <ResourceFeedback message={vms.message} retry={vms.retry} />
        )}
      </section>
      <section aria-label="What your cloud VMs cost" data-design-primitive="">
        <SettingsSection>Your cloud VM spend</SettingsSection>
        {spend.data ? (
          <OwnSpend spend={spend.data} />
        ) : (
          <ResourceFeedback message={spend.message} retry={spend.retry} />
        )}
      </section>
    </>
  );
}

export function mountVmCosts(root: HTMLElement, report?: Report): void {
  renderMarkup(root, <VmCosts key={workspaceReader()} report={report} />, { preserveEdits: false });
}

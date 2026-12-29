import { useState, type FormEvent } from "react";
import { ISSUE_VM_DEFAULTS } from "../issue-vm-settings";
import {
  failure,
  Feedback,
  request,
  ResourceFeedback,
  useResource,
  write,
  type Message,
} from "./costs-settings";
import { renderMarkup } from "./theme";
import { Button } from "./ui/button";
import { SettingsRow, SettingsSection } from "./ui/design";
import { slot } from "./ui/design-markup";
import { Input } from "./ui/input";
import { vmSpendUsage, type VmSpend } from "./vm-spend";
import { workspaceReader } from "./workspace-identity";

const OWN_SPEND = "/api/settings/issue-vm/own-spend";
const loadSpend = (signal: AbortSignal) => request<VmSpend>(OWN_SPEND, { signal });

function OwnSpend({ initial }: { initial: VmSpend }) {
  const [spend, setSpend] = useState(initial);
  const [limit, setLimit] = useState(initial.monthlyLimitUsd.toFixed(2));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const body = { monthlyLimitUsd: Number(limit) };
      const saved = await request<VmSpend>(OWN_SPEND, write("PUT", body));
      setSpend(saved);
      setLimit(saved.monthlyLimitUsd.toFixed(2));
      setMessage({ text: "Limit saved." });
    } catch (cause) {
      setMessage(failure(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SettingsRow
        label="This month"
        hint="What the cloud VMs of your work cost this UTC month. VMs on your workspace's own hosts aren't counted."
      >
        {slot(
          vmSpendUsage(
            spend,
            "You reached your monthly limit: no new cloud VMs start for your work this month.",
          ),
        )}
      </SettingsRow>
      <form aria-label="Monthly limit" onSubmit={(event) => void save(event)}>
        <SettingsRow
          label="Monthly limit (USD)"
          controlId="vm-cost-limit"
          hint="Paws holds your work that needs a cloud VM when your spend reaches this. Your admins also set one limit for the whole workspace."
        >
          <div className="flex w-full items-center gap-2">
            <Input
              id="vm-cost-limit"
              type="number"
              min="0"
              max="1000000"
              step="0.01"
              required
              aria-describedby="vm-cost-limit-hint vm-cost-limit-default"
              value={limit}
              disabled={busy}
              onChange={(event) => setLimit(event.target.value)}
            />
            <Button type="submit" variant="neutral" size="sm" disabled={busy}>
              Save
            </Button>
          </div>
          <p className="ds-hint" id="vm-cost-limit-default">
            Default {ISSUE_VM_DEFAULTS.monthlyLimitUsd}
          </p>
          <Feedback message={message} />
        </SettingsRow>
      </form>
    </>
  );
}

function VmCosts() {
  const { data, message, retry } = useResource(loadSpend);
  return (
    <section aria-label="Your cloud VMs" data-design-primitive="">
      <SettingsSection>Your cloud VMs</SettingsSection>
      {data ? <OwnSpend initial={data} /> : <ResourceFeedback message={message} retry={retry} />}
    </section>
  );
}

export function mountVmCosts(root: HTMLElement): void {
  renderMarkup(root, <VmCosts key={workspaceReader()} />, { preserveEdits: false });
}

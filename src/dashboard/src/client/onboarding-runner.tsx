import { issueVmManual as manual } from "./github-url";
import { Server } from "lucide-react";
import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { hostEnrollmentCommand } from "./host-command";
import { routeHref } from "./route";
import type { HostEnrollment, VmHost } from "./runners";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/native-select";
import type { VmProviderStatus } from "./vm-provider-catalogue";

type Local = {
  host: {
    version: string | null;
    problem: string | null;
    checks: { label: string; detail: string }[];
  };
  dashboard: string;
  activeRunner: string | null;
  problem: string | null;
  restart: boolean;
};
const localPath = "/api/settings/network-setup?host=1";
const orderPath = "/api/settings/issue-vm/provider-order";
const runners = routeHref({ view: "runners", id: null });
const settings = routeHref({ view: "workspace", page: "virtual-machines" });

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
          body: JSON.stringify(body),
        }),
  });
  if (!response.ok) throw new Error("Runner setup request failed (" + response.status + ")");
  return response.json() as Promise<T>;
}

function endpoint(local: Local) {
  const url = local.activeRunner ?? local.dashboard;
  if (local.problem || local.restart || !url.startsWith("https://")) return null;
  return new URL(url).origin;
}

function PrepareHost({ local, refresh }: { local: Local; refresh: () => void }) {
  const [stage, change] = useState<"initial" | "confirm" | "creating" | "failed" | "expired">(
    "initial",
  );
  const [issued, show] = useState<{ command: string; expiresAt: number }>();
  const [copied, copy] = useState(false);
  const origin = endpoint(local);
  const { version, checks, problem } = local.host;
  useEffect(() => {
    if (!issued) return;
    const timer = setTimeout(
      () => {
        show(undefined);
        change("expired");
      },
      Math.max(0, issued.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [issued]);
  async function approve() {
    if (!version || !origin || stage !== "confirm") return;
    change("creating");
    try {
      const current = await request<Local>(localPath);
      if (current.host.version !== version || current.host.problem || endpoint(current) !== origin)
        throw new Error("Host settings changed");
      const created = await request<HostEnrollment>("/api/runners/enrollments", {
        name: "Paws VM host",
        kind: "vm_host",
        vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30, slotCap: 1 },
      });
      if (
        !created.config ||
        created.config.controlPlaneUrl !== origin ||
        created.expiresAt <= Date.now()
      )
        throw new Error("Enrollment is unavailable");
      show({
        command: hostEnrollmentCommand({ ...created, config: created.config }, false, version),
        expiresAt: created.expiresAt,
      });
    } catch (error) {
      journalCaught(error, "runnerSetup.approve", null);
      change("failed");
    }
  }
  return (
    <>
      <div className="guide-row">
        <Server size={18} />
        <div>
          <strong>Local VM host</strong>
          <small>
            {problem ??
              (!origin
                ? "Configure a private HTTPS runner endpoint and restart Paws first."
                : "Ubuntu 24.04 · KVM available · 1 VM")}
          </small>
        </div>
        {stage === "initial" && (
          <Button disabled={!version || !origin || !!problem} onClick={() => change("confirm")}>
            Prepare host
          </Button>
        )}
      </div>
      {stage === "confirm" && (
        <div className="grid gap-2">
          <strong>Approve host preparation?</strong>
          <p>
            Generate a one-time command for the Paws server. Running it with sudo installs runner{" "}
            {version}, enrolls it at {origin}, starts its service and builds the base image. This
            reserves up to one VM with 2 vCPUs, 4 GB memory and 30 GB disk.
          </p>
          <p>
            Confirm the{" "}
            <a href={manual + "#network-for-microvms"} target="_blank" rel="noreferrer">
              VM network and firewall
            </a>{" "}
            are configured before proceeding. The command leaves the runner paused for review.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => change("initial")}>
              Cancel
            </Button>
            <Button onClick={() => void approve()}>Approve and create command</Button>
          </div>
        </div>
      )}
      {issued ? (
        <div className="grid gap-2">
          <p>
            Run once in a private terminal on the Paws server with shell history disabled. The
            command includes a secret that expires at{" "}
            {new Date(issued.expiresAt).toLocaleTimeString()}.
          </p>
          <Button
            variant="outline"
            onClick={() =>
              void navigator.clipboard.writeText(issued.command).then(
                () => copy(true),
                () => copy(false),
              )
            }
          >
            {copied ? "Copied" : "Copy one-time command"}
          </Button>
          <p>
            Check VM networking and the base disk, then enable the paused host in{" "}
            <a href={runners}>Runners</a>. If interrupted, resume with the{" "}
            <a href={manual}>host guide</a> before creating another enrollment.
          </p>
        </div>
      ) : stage === "creating" ? (
        <p>Creating command…</p>
      ) : stage === "failed" || stage === "expired" ? (
        <p role="alert">
          {stage === "expired" ? "Command expired." : "Could not prepare a command."} Check{" "}
          <a href={runners}>Runners</a> for an existing enrollment before trying again.
        </p>
      ) : null}
      <details>
        <summary>Host checks</summary>
        <div className="guide-row">
          <strong>Runner endpoint</strong>
          <span>{origin ?? "Unavailable"}</span>
        </div>
        {checks.map(({ label, detail }) => (
          <div key={label} className="guide-row">
            <strong>{label}</strong>
            <span>{detail}</span>
          </div>
        ))}
        <a href={manual} target="_blank" rel="noreferrer">
          Installation and recovery guide
        </a>
      </details>
      {(stage !== "creating" || issued) && (
        <Button variant="outline" onClick={refresh}>
          Check again
        </Button>
      )}
    </>
  );
}

type Capacity = { hosts: VmHost[]; allowance?: { inUse: number; limit: number } };
export function RunnerSetup({
  options = [],
  onProvider,
}: {
  options?: { id: string; label: string }[];
  onProvider?: (id: string) => void;
} = {}) {
  const providers = new Map(options.map(({ id, label }) => [id.slice(id.indexOf(":") + 1), label]));
  const [choice, choose] = useState("later");
  const [attempt, retry] = useState(0);
  const [local, setLocal] = useState<Local>();
  const [capacity, setCapacity] = useState<Capacity>();
  const [catalog, setCatalog] = useState<VmProviderStatus>();
  const [order, setOrder] = useState<string[]>([]);
  const [problem, fail] = useState(false);
  const [saving, save] = useState(false);
  const refresh = () => retry((x) => x + 1);
  useEffect(() => {
    let active = true;
    fail(false);
    setLocal(undefined);
    setCapacity(undefined);
    const load = <T,>(path: string, receive: (data: T) => void) => {
      void request<T>(path).then(
        (data) => {
          if (active) receive(data);
        },
        (error) => {
          journalCaught(error, "runnerSetup.load", null);
          if (active) fail(true);
        },
      );
    };
    load<VmProviderStatus>("/api/settings/vm-providers", setCatalog);
    if (choice !== "later") {
      load<string[]>(orderPath, setOrder);
      load<{ hosts: VmHost[] }>("/api/vm-hosts", ({ hosts }) =>
        setCapacity((previous) => ({ ...previous, hosts })),
      );
      load<Capacity>("/api/runners/issue-vms", ({ allowance }) =>
        setCapacity((previous) => ({
          hosts: previous?.hosts ?? [],
          ...(allowance ? { allowance } : {}),
        })),
      );
      if (choice === "host") load<Local>(localPath, setLocal);
    }
    return () => {
      active = false;
    };
  }, [choice, attempt]);
  for (const item of catalog?.plugins ?? []) providers.set(item.id, item.label);
  const selected = catalog?.plugins?.find((item) => choice === "provider:" + item.id);
  const network = catalog?.network;
  const slots = capacity?.hosts
    .filter((h) => h.online && h.status === "active")
    .reduce((total, h) => total + Math.max(0, h.slots.total - h.slots.used), 0);
  const allowance = capacity?.allowance;
  async function prioritize(id: string) {
    save(true);
    fail(false);
    try {
      const response = await fetch(orderPath, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify([id, ...order.filter((x) => x !== id)]),
      });
      if (!response.ok) throw new Error("Unable to change provider order");
      setOrder((await response.json()) as string[]);
    } catch (error) {
      journalCaught(error, "runnerSetup.order", null);
      fail(true);
    } finally {
      save(false);
    }
  }
  return (
    <div className="grid gap-2 text-sm">
      <label className="grid gap-1">
        Default runner
        <NativeSelect
          value={choice}
          disabled={saving}
          onChange={(event) => {
            const value = event.target.value;
            choose(value);
            onProvider?.(value.startsWith("provider:") ? "vm-provider:" + value.slice(9) : "");
          }}
        >
          <option value="later">Set up later</option>
          <option value="host">This Linux machine</option>
          {Array.from(providers, ([id, label]) => (
            <option key={id} value={"provider:" + id}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </label>
      {choice === "later" ? (
        <div className="guide-note">
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="3" width="18" height="7" rx="1" />
            <rect x="3" y="14" width="18" height="7" rx="1" />
            <path d="M7 6.5h1M7 17.5h1" />
          </svg>
          You can add a runner from Projects when you’re ready to run a task.
        </div>
      ) : (
        <>
          {choice === "host" && local && <PrepareHost local={local} refresh={refresh} />}
          {selected && (
            <>
              <div className="guide-row">
                <Server size={18} />
                <div>
                  <strong>{selected.label}</strong>
                  <small>
                    {!selected.status.set || selected.status.off
                      ? "Configure the VM provider."
                      : (selected.status.check?.message ??
                        "Check provider credentials in Virtual machines.")}
                  </small>
                  <small>
                    {network?.check.detail ?? "Network not checked"} ·{" "}
                    {network?.reach?.ok ? "Last VM reached Paws" : "VM connectivity unconfirmed"}
                  </small>
                </div>
                <Button variant="outline" onClick={refresh}>
                  Check provider
                </Button>
              </div>
              {order[0] === selected.id ? (
                <span>First cloud provider</span>
              ) : (
                <Button
                  disabled={
                    saving ||
                    !order.includes(selected.id) ||
                    !selected.canPlace ||
                    !selected.status.set ||
                    selected.status.off ||
                    selected.status.check?.state !== "working" ||
                    !network?.check.ok ||
                    !network.reach?.ok
                  }
                  onClick={() => void prioritize(selected.id)}
                >
                  Use first for cloud VMs
                </Button>
              )}
              <p>Running cloud VMs can incur charges. These checks create no resources.</p>
            </>
          )}
          <div className="guide-row">
            <a href={runners}>Available host slots</a>
            <span>{slots ?? "Unknown"}</span>
          </div>
          <div className="guide-row">
            <a href={settings}>Your VM allowance</a>
            <span>
              {allowance
                ? allowance.limit === 0
                  ? "No allowance"
                  : allowance.inUse + " of " + allowance.limit + " in use"
                : "Unknown"}
            </span>
          </div>
        </>
      )}
      {problem && (
        <div role="alert">
          Some runner settings are unavailable.{" "}
          <Button variant="outline" onClick={refresh}>
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}

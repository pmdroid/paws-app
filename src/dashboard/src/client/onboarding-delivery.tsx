import {
  AlertTriangle,
  Check,
  ChevronRight,
  ChevronDown,
  Copy,
  Globe,
  Info,
  Lock,
  Monitor,
  Network,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { readCsrfToken } from "./csrf";
import { Button } from "./ui/button";
import { RestartPaws } from "./restart-paws";
import { SETUP_PROVIDERS } from "../../../plugins/shipped";

const endpoint = "/api/settings/network-setup";
type Method = "funnel" | "custom";
type Plan = { method: Method; origin: string; host: boolean; tracker: boolean };
type Status = {
  revision: number;
  dashboard: string;
  personal: boolean;
  advanced: boolean;
  trust: string;
  activeRunner: string | null;
  activeWebhook: string | null;
  webhookPort: number | null;
  runnerManaged: boolean;
  webhookManaged: boolean;
  restart: boolean;
  problem: string | null;
  runner: { url: string; address: string } | null;
  delivery: Plan | null;
  networkLabel: string;
  routes: { path: string; verifiedAt: number | null }[];
  probe?: {
    message: string;
    name: string | null;
    address: string | null;
    funnel: "unknown" | "occupied" | "free" | "mapped";
    command: string;
  };
};
function useNetwork() {
  const [state, set] = useState<Status>();
  const [busy, wait] = useState(true);
  const [error, fail] = useState("");
  const request = async (
    change?:
      | "probe"
      | { kind: "runner"; runner: Status["runner"] }
      | { kind: "delivery"; delivery: Status["delivery"] },
  ) => {
    wait(true);
    fail("");
    try {
      const write = change !== undefined && change !== "probe";
      const response = await fetch(endpoint + (change === "probe" ? "?probe=1" : ""), {
        cache: "no-store",
        signal: AbortSignal.timeout(25000),
        ...(write
          ? {
              method: "PUT",
              headers: {
                "content-type": "application/json",
                "x-paws-csrf": readCsrfToken(document),
              },
              body: JSON.stringify({ expectedRevision: state?.revision, change }),
            }
          : {}),
      });
      const data = (await response.json()) as Status & { error?: string };
      if (!response.ok || !data.networkLabel)
        throw new Error(
          data.error ??
            "Network details are unavailable. You can continue and configure them later.",
        );
      set(data);
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not check network settings.");
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    void request();
  }, []);
  const feedback = (
    <>
      {busy && <p role="status">Checking network settings…</p>}
      {error && (
        <p role="alert">
          {error}{" "}
          <Button variant="outline" disabled={busy} onClick={() => void request()}>
            Reload
          </Button>
        </p>
      )}
      {state?.problem && <p role="alert">{state.problem}</p>}
      {state?.restart && (
        <RestartPaws
          engine={window.location.origin}
          needed
          hint="Settings saved. Restart Paws to apply the changes before registering integrations."
        />
      )}
    </>
  );
  return { state, busy, feedback, request };
}

function Notice({ children, warning = false }: { children: ReactNode; warning?: boolean }) {
  return (
    <div className={warning ? "delivery-note delivery-warning" : "delivery-note"}>
      {warning ? <AlertTriangle size={16} /> : <Info size={16} />}
      <div>{children}</div>
    </div>
  );
}

function Segment({
  choices,
  value,
  select,
}: {
  choices: Record<string, string>;
  value: string;
  select: (key: string) => void;
}) {
  return (
    <div className="delivery-options">
      {Object.entries(choices).map(([key, label]) => (
        <button type="button" key={key} aria-pressed={key === value} onClick={() => select(key)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function NetworkDetails() {
  const { state, busy, feedback, request } = useNetwork();
  const [host, setHost] = useState(false);
  const [ip, setIp] = useState<string>();
  const [url, setUrl] = useState<string>();
  if (!state) return feedback;
  const { probe, personal, networkLabel } = state;
  const address = ip ?? state.runner?.address ?? "";
  const runnerUrl = url ?? state.runner?.url ?? "";
  const locked = state.runnerManaged || !state.advanced;
  return (
    <div className="delivery-pane">
      <Segment
        choices={{ host: networkLabel, direct: personal ? "This computer" : "Custom HTTPS" }}
        value={host ? "host" : "direct"}
        select={(key) => {
          setHost(key === "host");
          if (key === "host" && !probe && !busy) void request("probe");
        }}
      />
      <div className="guide-row">
        <Lock size={18} />
        <div>
          <strong>{personal ? "Private dashboard" : "Dashboard"}</strong>
          <small>{state.dashboard}</small>
        </div>
        <span className="delivery-pill">
          {personal
            ? new URL(state.dashboard).protocol === "https:"
              ? "Private HTTPS"
              : "Local only"
            : "Sign-in"}
        </span>
      </div>
      {host && (
        <>
          <div className="guide-row">
            <Network size={18} />
            <div>
              <strong>{networkLabel} on this host</strong>
              <small>{probe?.name ?? probe?.message ?? "Check sign-in and MagicDNS"}</small>
            </div>
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void request("probe")}
            >
              Check again
            </Button>
          </div>
          <p>
            {probe?.address && "Interface " + probe.address + ". "}Private access requires direct
            HTTPS with a matching certificate.{" "}
            {personal
              ? "Restrict access to your own devices. Everyone who can reach this dashboard acts as owner."
              : "Team members still sign in."}
          </p>
          <p>
            Use the network plugin below for VM joins. The host check never joins a VM or publishes
            the dashboard.
          </p>
        </>
      )}
      <details>
        <summary>
          <ChevronRight size={14} />
          Advanced network settings
        </summary>
        <div className="guide-row">
          <Monitor size={18} />
          <div>
            <strong>Dashboard and API</strong>
            <small>{state.dashboard} · Same origin</small>
          </div>
          <span>Deployment</span>
        </div>
        <div className="guide-row">
          <div>
            <strong>Runner access</strong>
            <small>{state.activeRunner ?? "No dedicated endpoint"}</small>
          </div>
          <span>{state.trust}</span>
        </div>
        {!state.runnerManaged && (
          <>
            <label>
              Internal runner URL
              <input
                value={runnerUrl}
                readOnly={locked}
                onChange={(e) => setUrl(e.currentTarget.value)}
                placeholder="https://runner.internal:8789"
              />
            </label>
            <label>
              Private interface address
              <input
                value={address}
                readOnly={locked}
                onChange={(e) => setIp(e.currentTarget.value)}
                placeholder="10.0.0.1"
              />
            </label>
          </>
        )}
        {locked ? (
          <p>
            {state.runnerManaged
              ? "Runner access is managed by the deployment."
              : "Install a TLS certificate on the host to add a private HTTPS listener. Runner setup can wait."}
          </p>
        ) : (
          <>
            <p>
              VMs must reach this private interface on port 8789. The certificate must cover the
              internal URL. Clear both fields to remove this listener.
            </p>
            <Button
              size="compact"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void request({
                  kind: "runner",
                  runner: address || runnerUrl ? { url: runnerUrl, address } : null,
                })
              }
            >
              Save runner settings
            </Button>
          </>
        )}
      </details>
      {feedback}
    </div>
  );
}

function Route({ url, at }: { url: string; at: number | null }) {
  const [copy, set] = useState("Copy URL");
  return (
    <div className="delivery-endpoint">
      <strong>
        {at
          ? "Signed delivery verified · " + new Date(at).toLocaleString()
          : "Waiting for a signed delivery"}
      </strong>
      <button
        type="button"
        onClick={() => {
          if (!navigator.clipboard) return set("Select URL below");
          void navigator.clipboard.writeText(url).then(
            () => set("Copied"),
            () => set("Select URL below"),
          );
        }}
      >
        <Copy size={14} />
        {copy}
      </button>
      <code>{url}</code>
    </div>
  );
}

export function Delivery({
  preset,
  onAction,
}: {
  preset: "host" | "tracker" | "local";
  onAction?: (value: { subtitle: string; check?: () => void; checking: boolean } | null) => void;
}) {
  const { state, busy, feedback, request } = useNetwork();
  const [choice, choose] = useState<Method | "off">();
  const [custom, setCustom] = useState<string>();
  const [host, setHost] = useState<boolean>();
  const [tracker, setTracker] = useState<boolean>();
  const [approved, approve] = useState(false);
  const [projects, setProjects] = useState<boolean>();
  const issues = preset === "host" && (projects ?? state?.delivery?.host ?? true);
  const method = choice ?? state?.delivery?.method ?? (issues ? "funnel" : "off");
  const pending = method === "funnel" && !!state && !state.probe && !state.webhookManaged;
  const subtitle = issues
    ? SETUP_PROVIDERS.host.label +
      " Issues requires a public webhook. Your dashboard can stay private."
    : preset === "tracker"
      ? "Choose polling for a private setup or receive signed events as they happen."
      : "Receive pull request updates instantly or let Paws check CI periodically.";
  useEffect(() => {
    onAction?.({
      subtitle,
      checking: busy,
      ...(pending && !busy ? { check: () => void request("probe") } : {}),
    });
    return () => onAction?.(null);
  }, [onAction, subtitle, pending, busy]);
  if (!state) return feedback;
  if (state.webhookManaged)
    return (
      <div className="delivery-pane">
        <div className="guide-row">
          <Lock size={18} />
          <div>
            <strong>Managed by the deployment</strong>
            <small>{state.activeWebhook ?? "No dedicated public origin"}</small>
          </div>
        </div>
        {state.activeWebhook &&
          state.routes.map((route) => (
            <Route key={route.path} url={state.activeWebhook + route.path} at={route.verifiedAt} />
          ))}
        {!!state.routes.length && (
          <Button size="compact" variant="outline" onClick={() => void request()} disabled={busy}>
            Check deliveries
          </Button>
        )}
        {feedback}
      </div>
    );
  const { networkLabel, delivery, probe } = state;
  const funnel = method === "funnel";
  const off = method === "off";
  const useHost = host ?? delivery?.host ?? (preset === "host" || !state.personal);
  const useTracker = tracker ?? delivery?.tracker ?? preset === "tracker";
  const entered = custom ?? (delivery?.method === "custom" ? delivery.origin : "");
  const origin = funnel
    ? probe?.name
      ? "https://" + probe.name
      : delivery?.method === "funnel"
        ? delivery.origin
        : ""
    : entered;
  const prepared =
    funnel &&
    delivery?.method === "funnel" &&
    delivery.origin === state.activeWebhook &&
    !state.restart;
  const unchanged =
    delivery &&
    delivery.origin === origin &&
    delivery.method === method &&
    delivery.host === useHost &&
    delivery.tracker === useTracker;
  const unavailable =
    funnel && (!probe || probe.funnel === "unknown" || probe.funnel === "occupied" || !origin);
  return (
    <div className="delivery-pane">
      {preset === "host" && (
        <label className="delivery-select">
          {SETUP_PROVIDERS.host.label} integration
          <select
            value={issues ? "issues" : "manual"}
            onChange={(event) => {
              const intake = event.currentTarget.value === "issues";
              setProjects(intake);
              if (intake) {
                setHost(true);
                if (off) choose("funnel");
              } else if (!delivery) choose("off");
              approve(false);
            }}
          >
            <option value="issues">{SETUP_PROVIDERS.host.label} Issues · enable per project</option>
            <option value="manual">Paws dashboard only</option>
          </select>
          <ChevronDown size={16} />
        </label>
      )}
      <Segment
        value={method}
        choices={{
          ...(!issues ? { off: preset === "tracker" ? "Polling" : "Off" } : {}),
          funnel: networkLabel + " Funnel",
          custom: "Existing HTTPS",
        }}
        select={(key) => {
          choose(key as Method | "off");
          approve(false);
        }}
      />
      {off ? (
        <>
          <div className="guide-row">
            <Lock size={18} />
            <div>
              <strong>Public access</strong>
              <small>
                {delivery
                  ? "Disable the dedicated webhook listener and remove its tunnel on the host."
                  : "No webhook listener is exposed by setup."}
              </small>
            </div>
            {!delivery && (
              <span className="delivery-ok">
                <Check size={15} />
                Off
              </span>
            )}
          </div>
          <Notice>
            {preset === "tracker"
              ? "Paws checks " +
                SETUP_PROVIDERS.tracker.label +
                " periodically. You can enable instant delivery later."
              : "New work starts in Paws. Agent replies to review comments require webhooks."}
          </Notice>
        </>
      ) : (
        <>
          {funnel ? (
            <>
              <div className="delivery-routes">
                <div className="guide-row">
                  <Lock size={18} />
                  <div>
                    <strong>Dashboard</strong>
                    <small>{state.dashboard}</small>
                  </div>
                  <span className="delivery-pill">
                    {new URL(state.dashboard).hostname.endsWith(".ts.net")
                      ? "Tailnet only"
                      : state.personal
                        ? "Local only"
                        : "Sign-in"}
                  </span>
                </div>
                <div className="guide-row">
                  <Globe size={18} />
                  <div>
                    <strong>Webhook listener</strong>
                    <small>127.0.0.1:8790</small>
                  </div>
                  <span
                    className={
                      probe?.funnel === "mapped" ? "delivery-pill delivery-public" : "delivery-pill"
                    }
                  >
                    {probe?.funnel === "mapped" ? "Public HTTPS" : "Private"}
                  </span>
                </div>
              </div>
              <div className="guide-row">
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 18 18"
                  fill="currentColor"
                >
                  {Array.from({ length: 9 }, (_, n) => (
                    <circle
                      key={n}
                      cx={3 + 6 * (n % 3)}
                      cy={3 + 6 * Math.floor(n / 3)}
                      r={2.3}
                      opacity={[3, 4, 5, 7].includes(n) ? 1 : 0.25}
                    />
                  ))}
                </svg>
                <div>
                  <strong>{networkLabel} Funnel</strong>
                  <small>{probe?.message ?? "Check host sign-in, policy and port 443."}</small>
                </div>
                {pending && onAction ? (
                  <span>Pending check</span>
                ) : (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void request("probe")}
                  >
                    {probe ? "Check again" : "Check Funnel"}
                  </Button>
                )}
              </div>
              {prepared && probe?.funnel === "free" ? (
                <Notice warning>
                  To publish {origin} to the internet, confirm the host policy and run this command
                  on the Paws host. Then check again.<code>{probe.command}</code>
                </Notice>
              ) : (
                <p>
                  Checking Funnel leaves the listener private. You decide whether to publish it
                  next.
                </p>
              )}
              <details className="delivery-help">
                <summary>What will change?</summary>
                <p>
                  Funnel forwards public HTTPS requests to the local webhook listener. Paws rejects
                  unsigned events and returns 404 for other paths. The dashboard and runners stay on
                  their existing addresses. Only the host operator can publish or remove the
                  external route.
                </p>
              </details>
            </>
          ) : (
            <>
              <label>
                Public HTTPS origin
                <input
                  type="url"
                  value={entered}
                  onChange={(e) => {
                    setCustom(e.currentTarget.value);
                    approve(false);
                  }}
                  placeholder="https://hooks.example.com"
                />
              </label>
              <p>
                Route the dedicated webhook listener on 127.0.0.1:8790. Enter only the origin,
                without a path.
              </p>
            </>
          )}
          {(!pending || !!delivery) && (
            <div className="delivery-allow">
              <label>
                <input
                  type="checkbox"
                  disabled={issues}
                  checked={useHost}
                  onChange={(e) => {
                    setHost(e.currentTarget.checked);
                    approve(false);
                  }}
                />
                {SETUP_PROVIDERS.host.label} events
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={useTracker}
                  onChange={(e) => {
                    setTracker(e.currentTarget.checked);
                    approve(false);
                  }}
                />
                {SETUP_PROVIDERS.tracker.label} events
              </label>
            </div>
          )}
          {state.activeWebhook &&
            state.routes.map((route) => (
              <Route
                key={route.path}
                url={state.activeWebhook + route.path}
                at={route.verifiedAt}
              />
            ))}
          {state.routes.length > 0 && (
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void request(funnel ? "probe" : undefined)}
            >
              Check deliveries
            </Button>
          )}
        </>
      )}
      {(off ? !!delivery : !unchanged && !unavailable) && (
        <>
          <label className="delivery-approve">
            <input
              type="checkbox"
              checked={approved}
              onChange={(e) => approve(e.currentTarget.checked)}
            />
            {off
              ? "Stop accepting all selected events. Remove the external route before restarting."
              : "Only receive selected signed events for " +
                (origin || "this origin") +
                " on 127.0.0.1:8790."}
          </label>
          <Button
            disabled={busy || !approved || (!off && (!origin || (!useHost && !useTracker)))}
            onClick={() => {
              approve(false);
              void request({
                kind: "delivery",
                delivery: off ? null : { method, origin, host: useHost, tracker: useTracker },
              });
            }}
          >
            {off ? "Disable delivery" : "Save webhook listener"}
          </Button>
        </>
      )}
      {feedback}
    </div>
  );
}

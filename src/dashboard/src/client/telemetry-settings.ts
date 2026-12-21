import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";

type Signal = "metrics" | "alerts" | "items" | "traces";
type Settings = {
  enabled: boolean;
  endpoint: string;
  protocol: string;
  headerName: string;
  environment: string;
} & Record<Signal, Record<string, string | number | boolean>>;
type Status = { error: string | null } & Record<
  "metrics" | "logs" | "traces",
  { lastExportAt: number | null; failuresLastHour: number }
>;
type View = Settings & { headerValue: "set" | "notSet"; status: Status };

const PRESETS = {
  grafana: ["Grafana Cloud", "Authorization", "cumulative", ""],
  datadog: ["Datadog", "dd-api-key", "delta", "API key"],
  honeycomb: ["Honeycomb", "x-honeycomb-team", "cumulative", "API key"],
  newrelic: ["New Relic", "api-key", "delta", "License key"],
} as const;
type Destination = keyof typeof PRESETS | "custom";
type Placed = Exclude<Destination, "grafana" | "custom">;

const DATADOG_SITES = [
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
  "ap2.datadoghq.com",
  "uk1.datadoghq.com",
];
const PLACES: Record<Placed, [string, string, string][]> = {
  datadog: DATADOG_SITES.map((site) => [`https://otlp.${site}`, site, "Site"]),
  honeycomb: [
    ["https://api.honeycomb.io", "US", "Region"],
    ["https://api.eu1.honeycomb.io", "EU", "Region"],
  ],
  newrelic: [
    ["https://otlp.nr-data.net:4318", "US", "Region"],
    ["https://otlp.eu01.nr-data.net:4318", "EU", "Region"],
  ],
};
const GRAFANA_GATEWAY = /^https:\/\/otlp-gateway-[a-z0-9-]+\.grafana\.net\/otlp\/?$/;

function detect(endpoint: string): Destination {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return "custom";
  }
  if (host === "grafana.net" || host.endsWith(".grafana.net")) return "grafana";
  const place = (Object.keys(PLACES) as Placed[]).find((key) =>
    PLACES[key].some(([url]) => new URL(url).hostname === host),
  );
  return place ?? "custom";
}

function base64(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}

const PROTOCOLS = [
  ["http/protobuf", "HTTP/protobuf"],
  ["http/json", "HTTP/JSON"],
  ["grpc", "gRPC"],
] as const;

const SIGNALS: [
  Signal,
  string,
  [string, string, [string | number, string][]][],
  [string, string][],
][] = [
  [
    "metrics",
    "Metrics",
    [
      [
        "intervalMinutes",
        "Export every",
        [
          [1, "1 minute"],
          [5, "5 minutes"],
          [15, "15 minutes"],
        ],
      ],
      [
        "temporality",
        "Temporality",
        [
          ["delta", "Delta"],
          ["cumulative", "Cumulative"],
        ],
      ],
      [
        "durations",
        "Durations as",
        [
          ["histogram", "Histogram"],
          ["average", "Average"],
        ],
      ],
    ],
    [],
  ],
  [
    "alerts",
    "Alerts",
    [
      [
        "minSeverity",
        "Lowest severity",
        [
          ["info", "Info"],
          ["warning", "Warning"],
          ["critical", "Critical"],
        ],
      ],
    ],
    [["sendCleared", "Send cleared alerts"]],
  ],
  [
    "items",
    "Item events",
    [
      [
        "scope",
        "Which events",
        [
          ["all", "Every state change"],
          ["final", "Final states only"],
          ["failures_and_questions", "Failures and questions"],
        ],
      ],
    ],
    [["includeRepositoryAndRunner", "Include repository and runner"]],
  ],
  [
    "traces",
    "Traces",
    [
      [
        "which",
        "Which runs",
        [
          ["all", "All runs"],
          ["failed_or_slow", "Failed or slow runs"],
          ["sample_25", "A 25% sample"],
        ],
      ],
      [
        "detail",
        "Detail",
        [
          ["stages_and_checks", "Stages and checks"],
          ["stages", "Stages only"],
        ],
      ],
      [
        "slowHours",
        "Slow after",
        [
          [4, "4 hours"],
          [8, "8 hours"],
          [24, "24 hours"],
        ],
      ],
    ],
    [],
  ],
];

const TEXT = ["endpoint", "headerName", "environment"] as const;

function grafanaDelta(settings: Settings): boolean {
  if (settings.metrics.temporality !== "delta") return false;
  try {
    const host = new URL(settings.endpoint).hostname;
    return host === "grafana.net" || host.endsWith(".grafana.net");
  } catch {
    return false;
  }
}

function statusLine(view: View): string {
  if (!view.enabled) return "Off";
  const kinds = [view.status.metrics, view.status.logs, view.status.traces];
  const last = Math.max(0, ...kinds.map((kind) => kind?.lastExportAt ?? 0));
  const failures = kinds.reduce((sum, kind) => sum + (kind?.failuresLastHour ?? 0), 0);
  const age =
    last === 0
      ? "no export yet"
      : `last export ${Math.max(0, Math.round((Date.now() - last) / 1000))} s ago`;
  return `Exporting · ${age} · ${failures} failure${failures === 1 ? "" : "s"} in the last hour`;
}

function destinationLine(view: View): string {
  if (!view.endpoint) return "No destination";
  const kind = detect(view.endpoint);
  const host = URL.canParse(view.endpoint) ? new URL(view.endpoint).host : view.endpoint;
  return kind === "custom" ? host : `${PRESETS[kind][0]} · ${host}`;
}

export function createTelemetrySettings() {
  let root: HTMLElement;
  let engine: string | null;
  let data: View | null = null;
  let draft: Settings | null = null;
  let headerValue = "";
  let destination: Destination = "custom";
  let credentials = { presetId: "", presetToken: "", presetKey: "" };
  let busy = false;
  let configuring = false;
  let editing: Signal | null = null;
  let message = "";
  let error = false;
  let tested = "";
  let testFailed = false;
  let generation = 0;
  const switchButton = (key: string, on: boolean, label: string) =>
    `<label class="settings-inherit"><button type="button" role="switch" aria-checked="${on}" data-telemetry-switch="${key}" aria-label="${label}" class="${on ? "primary" : ""}">${on ? "On" : "Off"}</button><span class="min-w-0 flex-1">${label}</span></label>`;
  const textField = (key: (typeof TEXT)[number], label: string, placeholder: string) =>
    `<div class="settings-field"><label for="telemetry-${key}">${label}</label><input id="telemetry-${key}" name="${key}" type="${key === "endpoint" ? "url" : "text"}" autocomplete="off" placeholder="${placeholder}" value="${esc(draft?.[key] ?? "")}"></div>`;
  const secret = (name: string, label: string, value: string, view: View) =>
    `<div class="settings-field"><label for="telemetry-${name}">${label}</label><input id="telemetry-${name}" name="${name}" type="password" autocomplete="new-password" value="${esc(value)}"${view.headerValue === "set" ? ' placeholder="Stored as a secret"' : ""}><small class="sub">${view.headerValue === "set" ? "Set. Leave empty to keep it." : "Not set"}</small></div>`;
  const destinationFields = (d: Settings, view: View) => {
    if (destination === "custom")
      return `${textField("endpoint", "Endpoint", "https://otel.example.com:4318")}${textField("headerName", "Header name", "Authorization")}${secret("headerValue", "Header value", headerValue, view)}`;
    if (destination === "grafana")
      return `${textField("endpoint", "OTLP gateway URL", "https://otlp-gateway-prod-us-east-0.grafana.net/otlp")}<div class="settings-field"><label for="telemetry-presetId">Instance ID</label><input id="telemetry-presetId" name="presetId" type="text" autocomplete="off" value="${esc(credentials.presetId)}"></div>${secret("presetToken", "Access policy token", credentials.presetToken, view)}`;
    const places = PLACES[destination].some(([url]) => url === d.endpoint)
      ? PLACES[destination]
      : [[d.endpoint, d.endpoint, PLACES[destination][0]![2]] as const, ...PLACES[destination]];
    return `<div class="settings-field"><label for="telemetry-endpoint">${places[0]![2]}</label><select id="telemetry-endpoint" name="endpoint">${places.map(([url, label]) => `<option value="${esc(url)}"${d.endpoint === url ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></div>${secret("presetKey", PRESETS[destination][3], credentials.presetKey, view)}`;
  };
  const choose = (next: Destination) => {
    destination = next;
    credentials = { presetId: "", presetToken: "", presetKey: "" };
    if (!draft || next === "custom") return;
    const [, header, temporality] = PRESETS[next];
    draft.protocol = "http/protobuf";
    draft.headerName = header;
    draft.metrics.temporality = temporality;
    if (next === "grafana") {
      if (!GRAFANA_GATEWAY.test(draft.endpoint)) draft.endpoint = "";
    } else if (!PLACES[next].some(([url]) => url === draft!.endpoint))
      draft.endpoint = PLACES[next][0]![0];
  };
  const header = () =>
    destination === "custom"
      ? headerValue
      : destination !== "grafana"
        ? credentials.presetKey
        : credentials.presetId && credentials.presetToken
          ? `Basic ${base64(`${credentials.presetId}:${credentials.presetToken}`)}`
          : "";
  const invalid = () => {
    if (!draft || !data) return "";
    if (
      destination === "grafana" &&
      draft.endpoint !== data.endpoint &&
      !GRAFANA_GATEWAY.test(draft.endpoint)
    )
      return "Paste the OTLP gateway URL from the OpenTelemetry card: https://otlp-gateway-<region>.grafana.net/otlp.";
    if (destination === "grafana" && !credentials.presetId !== !credentials.presetToken)
      return "Enter both the instance ID and the access policy token.";
    if (destination !== detect(data.endpoint) && data.headerValue === "set" && !header())
      return "Enter this destination's credentials: the stored header belongs to the previous destination.";
    return "";
  };
  const paint = () => {
    const d = draft;
    const signals = d
      ? SIGNALS.map(([signal, label, choices, toggles]) => {
          const block = d[signal];
          const hint = signal === "metrics" && grafanaDelta(d);
          const open = editing === signal || hint;
          const chosen = choices
            .map(([key, , values]) => values.find(([value]) => block[key] === value)?.[1])
            .join(" · ");
          const options = !block.enabled
            ? ""
            : open
              ? `<div class="settings-controls">${choices
                  .map(
                    ([key, name, values]) =>
                      `<div class="settings-field"><label for="telemetry-${signal}-${key}">${name}</label><select id="telemetry-${signal}-${key}" name="${signal}.${key}"${hint && key === "temporality" ? ' aria-describedby="telemetry-temporality-hint"' : ""}>${values.map(([value, text]) => `<option value="${value}"${block[key] === value ? " selected" : ""}>${text}</option>`).join("")}</select></div>`,
                  )
                  .join(
                    "",
                  )}</div>${hint ? '<p class="sub" id="telemetry-temporality-hint" data-telemetry-hint>Grafana Cloud accepts only cumulative metrics; choose Cumulative.</p>' : ""}${toggles.map(([key, name]) => switchButton(`${signal}.${key}`, block[key] === true, name)).join("")}${hint ? "" : `<div class="row"><button class="btn" type="button" id="telemetry-edit-${signal}" data-telemetry-edit="${signal}">Done</button></div>`}`
              : `<div class="row"><span class="sub min-w-0 flex-1">${chosen}</span><button class="btn" type="button" id="telemetry-edit-${signal}" data-telemetry-edit="${signal}" aria-label="Edit ${label}">Edit</button></div>`;
          return `<div class="col" data-telemetry-signal="${signal}">${switchButton(`${signal}.enabled`, block.enabled === true, label)}${options}</div>`;
        }).join("")
      : "";
    const status = (text: string, failed: boolean, hook: string) =>
      text
        ? `<p class="settings-message${failed ? " err" : ""}" role="${failed ? "alert" : "status"}"${hook}>${esc(text)}</p>`
        : "";
    const more = destination === "custom" ? "Protocol and environment" : "Environment";
    const shown =
      destination === "custom" ? PROTOCOLS.find(([value]) => value === d?.protocol)?.[1] : "";
    renderMarkup(
      root,
      `<section class="settings-section"><div class="settings-label"><h2>Export</h2></div><div class="col">
      ${
        d && data
          ? `<form id="telemetry-form" class="col" novalidate><fieldset class="col" ${busy ? "disabled" : ""}>
        ${switchButton("enabled", d.enabled, "Export to OpenTelemetry")}
        <p class="sub"><span role="status" data-telemetry-status>${esc(statusLine(data))}</span> · <span data-telemetry-destination>${esc(destinationLine(data))}</span></p>
        <p class="sub">Other Paws instances start exporting within 15 seconds.</p>
        ${data.status.error ? `<p class="settings-message err">${esc(data.status.error)}</p>` : ""}
        ${
          !configuring
            ? `<div class="row"><button class="btn" type="button" id="telemetry-configure" data-telemetry="configure">Configure destination</button></div>`
            : `<div class="card col"><h3>Destination</h3>
          <div class="settings-controls">
            <div class="settings-field"><label for="telemetry-destination">Destination</label><select id="telemetry-destination" name="destination">${[...Object.entries(PRESETS).map(([key, [label]]) => [key, label]), ["custom", "Custom OTLP"]].map(([key, label]) => `<option value="${key}"${destination === key ? " selected" : ""}>${label}</option>`).join("")}</select></div>
            ${destinationFields(d, data)}
          </div>
          <details id="telemetry-more"><summary>${more}${shown ? ` <span class="sub">· ${esc(shown)}</span>` : ""}</summary><div class="col">
            <div class="settings-controls">${textField("environment", "Environment", "production")}</div>
            ${destination === "custom" ? `<div class="col" role="radiogroup" aria-labelledby="telemetry-protocol-title"><p id="telemetry-protocol-title">Protocol</p>${PROTOCOLS.map(([value, label]) => `<label><input type="radio" name="protocol" value="${value}"${d.protocol === value ? " checked" : ""}> ${label}</label>`).join("")}</div>` : ""}
          </div></details>
          <div class="row"><button class="btn" type="button" data-telemetry="check">Send test</button></div>
          ${status(tested, testFailed, " data-telemetry-test")}
        </div>
        <div class="card col"><h3>What to export</h3>${signals}</div>
        <div class="row sticky bottom-0 z-10 md:bottom-8 border-t border-border bg-background py-3"><button class="btn" type="button" data-telemetry="discard">Discard</button><button class="btn primary" type="submit">Save</button></div>`
        }
      </fieldset></form>`
          : ""
      }
      ${status(message, error, "")}
      ${!data && error && engine ? '<div class="row"><button class="btn" type="button" data-telemetry="retry">Retry</button></div>' : ""}
    </div></section>`,
    );
  };
  const read = () => {
    if (!draft) return;
    for (const input of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      "input, select",
    )) {
      const name = input.name;
      if (name === "headerValue") headerValue = input.value;
      else if (name === "destination") destination = input.value as Destination;
      else if (Object.hasOwn(credentials, name))
        credentials[name as keyof typeof credentials] = input.value;
      else if ((TEXT as readonly string[]).includes(name))
        draft[name as (typeof TEXT)[number]] = input.value;
      else if (name === "protocol") {
        if ((input as HTMLInputElement).checked) draft.protocol = input.value;
      } else if (name.includes(".")) {
        const [signal, key] = name.split(".") as [Signal, string];
        draft[signal][key] = /^\d+$/.test(input.value) ? Number(input.value) : input.value;
      }
    }
  };
  const reset = (view: View) => {
    data = view;
    draft = structuredClone({
      enabled: view.enabled,
      endpoint: view.endpoint,
      protocol: view.protocol,
      headerName: view.headerName,
      environment: view.environment,
      metrics: view.metrics,
      alerts: view.alerts,
      items: view.items,
      traces: view.traces,
    });
    headerValue = "";
    destination = detect(view.endpoint);
    credentials = { presetId: "", presetToken: "", presetKey: "" };
    configuring = view.enabled;
  };
  const run = async (action: "reload" | "save" | "check") => {
    if (!engine || busy) return;
    const started = generation;
    const problem = action === "reload" ? "" : invalid();
    const testing = action === "check";
    if (problem) {
      if (testing) [testFailed, tested] = [true, problem];
      else [error, message] = [true, problem];
      paint();
      return;
    }
    const value = header();
    const payload =
      action === "reload" || !draft
        ? undefined
        : { ...draft, ...(value ? { headerValue: value } : {}) };
    busy = true;
    testFailed = false;
    tested = testing ? "Sending a test export…" : "";
    if (!testing) {
      error = false;
      message = action === "save" ? "Saving…" : "Loading telemetry…";
    }
    paint();
    try {
      const response = await fetch(
        new URL(`/api/settings/telemetry${action === "check" ? "/check" : ""}`, engine),
        {
          method: action === "reload" ? "GET" : action === "save" ? "PUT" : "POST",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            ...(payload
              ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
              : {}),
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        },
      );
      const result = await response.json();
      if (started !== generation) return;
      if (!response.ok) throw new Error(result.error ?? `Request failed (${response.status}).`);
      if (action === "check" && result.ok !== true)
        throw new Error(
          `Test export failed${typeof result.status === "number" ? ` (${result.status})` : ""}: ${result.error ?? "no response"}`,
        );
      if (testing) tested = "Test export sent. Nothing was saved.";
      else {
        reset(result as View);
        message = action === "save" ? "Telemetry settings saved." : "";
      }
    } catch (cause) {
      if (started !== generation) return;
      const text = cause instanceof Error ? cause.message : "Could not load telemetry settings.";
      if (testing) [testFailed, tested] = [true, text];
      else [error, message] = [true, text];
    }
    busy = false;
    paint();
  };
  const change = (event: Event) => {
    const before = destination;
    const hinted = draft !== null && grafanaDelta(draft);
    read();
    if (destination !== before) choose(destination);
    const hint = draft !== null && grafanaDelta(draft);
    if (hint) editing = "metrics";
    const target = event.target as HTMLInputElement;
    if (target.tagName === "SELECT" || target.type === "radio" || hint !== hinted) paint();
  };
  const click = (event: Event) => {
    const target = event.target as Element;
    const toggle = target.closest<HTMLElement>("[data-telemetry-switch]")?.dataset.telemetrySwitch;
    if (toggle && draft && !busy) {
      read();
      const [first, key] = toggle.split(".") as [string, string | undefined];
      if (key) draft[first as Signal][key] = draft[first as Signal][key] !== true;
      else draft.enabled = !draft.enabled;
      if (!key) configuring = true;
      if (key === "enabled" && draft[first as Signal].enabled) editing = first as Signal;
      paint();
    }
    const edit = target.closest<HTMLElement>("[data-telemetry-edit]")?.dataset.telemetryEdit;
    if (edit && draft) {
      read();
      editing = editing === edit ? null : (edit as Signal);
      paint();
    }
    const action = target.closest<HTMLElement>("[data-telemetry]")?.dataset.telemetry;
    if (action === "configure") {
      configuring = true;
      paint();
      root.querySelector<HTMLElement>("#telemetry-destination")?.focus();
    }
    if (action === "retry") void run("reload");
    if (action === "discard" && data) {
      for (const input of root.querySelectorAll<HTMLInputElement>("input"))
        input.value = input.defaultValue;
      reset(data);
      message = "";
      tested = "";
      paint();
    }
    if (action === "check") {
      read();
      void run("check");
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    read();
    void run("save");
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("change", change);
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      generation++;
      busy = false;
      data = null;
      draft = null;
      root = next;
      engine = nextEngine;
      root.addEventListener("change", change);
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      if (engine) void run("reload");
      else {
        message = "Connect to your Paws dashboard to manage telemetry.";
        paint();
      }
    },
  };
}

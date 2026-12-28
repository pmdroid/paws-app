import { contextFacts, contextSection, workspaceContext } from "./workspace-context";
import { readCsrfToken } from "./csrf";
import { ago, esc } from "./format";
import { journalCaught } from "../journal";
import { routeHref } from "./route";
import { setPluginPageHidden } from "./settings-pages";
import { settingsStatus } from "./settings-markup";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";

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
type View = Settings & { headerValue: "set" | "notSet"; available?: boolean; status: Status };

/* Why: Without its plugin the export can't run. Only an export left on still needs this page, to turn it off. */
const withoutPlugin = (view: Pick<View, "available" | "enabled">) =>
  view.available === false && !view.enabled;

export async function checkTelemetryPage(engine: string): Promise<void> {
  try {
    const response = await fetch(new URL("/api/settings/telemetry", engine), {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return;
    setPluginPageHidden("telemetry", withoutPlugin((await response.json()) as View));
  } catch (error) {
    journalCaught(error, "telemetry-settings.checkTelemetryPage", null);
  }
}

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
  ["http/protobuf", "http/protobuf"],
  ["http/json", "http/json"],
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
    "Items",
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

function exportStatus({ enabled, status }: View): string {
  if (!enabled) return "";
  const kinds = [
    ["metrics", status.metrics],
    ["logs", status.logs],
    ["traces", status.traces],
  ] as const;
  const now = new Date().toISOString();
  const when = kinds.map(([name, kind]) => {
    const at = kind?.lastExportAt ?? null;
    return `${name === "metrics" ? "Metrics exported" : name} ${at === null ? "never" : ago(new Date(at).toISOString(), now)}`;
  });
  const failures = kinds.reduce((sum, [, kind]) => sum + (kind?.failuresLastHour ?? 0), 0);
  const exported = kinds.some(([, kind]) => (kind?.lastExportAt ?? null) !== null);
  const line = [
    ...(exported ? when : ["Nothing exported yet"]),
    ...(failures
      ? [`${failures} ${failures === 1 ? "failure" : "failures"} in the last hour`]
      : []),
  ].join(" · ");
  return `<div role="status" data-telemetry-status>${settingsStatus(failures ? "attention" : exported ? "ok" : "off", line)}</div>${status.error ? settingsStatus("bad", status.error) : ""}`;
}

function inline(text: string, action: string, attributes: string): string {
  return `<div data-design-primitive><p class="settings-inline">${text ? `${esc(text)} · ` : ""}<button type="button" ${attributes}>${action}</button></p></div>`;
}

const options = (values: readonly (readonly [string | number, string])[], selected: unknown) =>
  values
    .map(
      ([value, text]) =>
        `<option value="${esc(String(value))}"${value === selected ? " selected" : ""}>${esc(text)}</option>`,
    )
    .join("");

export function createTelemetrySettings() {
  let root: HTMLElement;
  let engine: string | null;
  let data: View | null = null;
  let draft: Settings | null = null;
  let headerValue = "";
  let destination: Destination = "custom";
  let credentials = { presetId: "", presetToken: "", presetKey: "" };
  let busy: string | null = null;
  let replacing = false;
  let editing: Signal | null = null;
  let loadError: string | null = null;
  let saveError: string | null = null;
  let saved: string | null = null;
  let test: { failed: boolean; text: string } | null = null;
  let generation = 0;
  /* Why: The saved header still fits the chosen destination, so the page can keep it. */
  const storedHeader = () => data?.headerValue === "set" && destination === detect(data.endpoint);
  const textInput = (key: (typeof TEXT)[number], placeholder: string, attributes = "") =>
    `<input id="telemetry-${key}" name="${key}" type="${key === "endpoint" ? "url" : "text"}" autocomplete="off" placeholder="${placeholder}" value="${esc(draft?.[key] ?? "")}"${attributes}>`;
  const secretInput = (name: string, value: string, attributes = "") =>
    `<input id="telemetry-${name}" name="${name}" type="password" autocomplete="new-password" value="${esc(value)}"${attributes}>`;
  /* Security: The secret fields, or that a value is set and the button that replaces it. */
  const secret = (fields: string) => {
    if (storedHeader() && !replacing)
      return inline("Value set", "Replace", 'id="telemetry-replace" data-telemetry="replace"');
    const note = storedHeader()
      ? "Leave empty to keep the saved value."
      : data?.headerValue === "set"
        ? "The saved value belongs to the previous destination."
        : "Not set";
    return `${fields}<p class="ds-hint" id="telemetry-secret-hint">${note}</p>`;
  };
  const destinationRows = (d: Settings) => {
    if (destination === "custom")
      return (
        settingsRow(
          { label: "Endpoint", controlId: "telemetry-endpoint" },
          textInput("endpoint", "https://otel.example.com:4318"),
        ) +
        settingsRow(
          { label: "Protocol", controlId: "telemetry-protocol" },
          `<select id="telemetry-protocol" name="protocol" aria-describedby="telemetry-protocol-default">${options(PROTOCOLS, d.protocol)}</select><p class="ds-hint" id="telemetry-protocol-default">${d.protocol === PROTOCOLS[0][0] ? "Default" : `Default ${PROTOCOLS[0][1]}`}</p>`,
        ) +
        settingsRow(
          {
            label: "Header",
            controlId: "telemetry-headerName",
            hint: "Name and secret. The value is never shown again.",
          },
          `${textInput("headerName", "Authorization", ' aria-describedby="telemetry-headerName-hint"')}${secret(secretInput("headerValue", headerValue, ' aria-label="Header value" aria-describedby="telemetry-secret-hint" placeholder="Value"'))}`,
        )
      );
    if (destination === "grafana")
      return (
        settingsRow(
          {
            label: "OTLP gateway URL",
            controlId: "telemetry-endpoint",
            hint: "From the OpenTelemetry card of your Grafana Cloud stack.",
          },
          textInput(
            "endpoint",
            "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
            ' aria-describedby="telemetry-endpoint-hint"',
          ),
        ) +
        settingsRow(
          {
            label: "Credentials",
            hint: "Instance ID and access policy token. The token is never shown again.",
          },
          secret(
            `<div class="settings-stacked"><label for="telemetry-presetId">Instance ID</label><input id="telemetry-presetId" name="presetId" type="text" autocomplete="off" value="${esc(credentials.presetId)}"></div><div class="settings-stacked"><label for="telemetry-presetToken">Access policy token</label>${secretInput("presetToken", credentials.presetToken, ' aria-describedby="telemetry-secret-hint"')}</div>`,
          ),
        )
      );
    const places = PLACES[destination].some(([url]) => url === d.endpoint)
      ? PLACES[destination]
      : [[d.endpoint, d.endpoint, PLACES[destination][0]![2]] as const, ...PLACES[destination]];
    const open = !storedHeader() || replacing;
    return (
      settingsRow(
        { label: places[0]![2], controlId: "telemetry-endpoint" },
        `<select id="telemetry-endpoint" name="endpoint">${options(
          places.map(([url, name]) => [url, name] as const),
          d.endpoint,
        )}</select>`,
      ) +
      settingsRow(
        {
          label: PRESETS[destination][3],
          ...(open ? { controlId: "telemetry-presetKey" } : {}),
          hint: "Stored as a secret and never shown again.",
        },
        secret(
          secretInput(
            "presetKey",
            credentials.presetKey,
            ' aria-describedby="telemetry-secret-hint"',
          ),
        ),
      )
    );
  };
  const signalRow = (d: Settings, [signal, label, choices, toggles]: (typeof SIGNALS)[number]) => {
    const block = d[signal];
    const toggle = settingsChoice({
      kind: "toggle",
      id: `telemetry-${signal}`,
      name: `${signal}.enabled`,
      defaultChecked: block.enabled === true,
      label,
    });
    if (!block.enabled) return settingsRow({ label }, toggle);
    const hint = signal === "metrics" && grafanaDelta(d);
    const button = `id="telemetry-edit-${signal}" data-telemetry-edit="${signal}"`;
    if (editing !== signal && !hint) {
      const chosen = choices
        .map(([key, , values]) => values.find(([value]) => block[key] === value)?.[1])
        .filter((text) => text !== undefined);
      return settingsRow(
        { label },
        toggle + inline(chosen.join(" · "), "Edit", `${button} aria-label="Edit ${label}"`),
      );
    }
    const selects = choices
      .map(([key, name, values]) => {
        const id = `telemetry-${signal}-${key}`;
        const warned = hint && key === "temporality";
        return `<div class="settings-stacked"><label for="${id}">${name}</label><select id="${id}" name="${signal}.${key}"${warned ? ' aria-describedby="telemetry-temporality-hint"' : ""}>${options(values, block[key])}</select>${warned ? `<div id="telemetry-temporality-hint" data-telemetry-hint>${settingsStatus("attention", "Grafana Cloud accepts only cumulative metrics; choose Cumulative.")}</div>` : ""}</div>`;
      })
      .join("");
    const extra = toggles
      .map(([key, name]) =>
        settingsChoice({
          kind: "checkbox",
          id: `telemetry-${signal}-${key}`,
          name: `${signal}.${key}`,
          defaultChecked: block[key] === true,
          label: name,
        }),
      )
      .join("");
    return settingsRow(
      { label },
      `${toggle}${selects}${extra}${hint ? "" : inline("", "Done", `${button} aria-label="Done with ${label}"`)}`,
    );
  };
  const form = (d: Settings, view: View) => {
    const presets = [
      ...Object.entries(PRESETS).map(([key, [label]]) => [key, label] as const),
      ["custom", "Custom OTLP"] as const,
    ];
    return `<form id="telemetry-settings-form" novalidate><fieldset${busy ? " disabled" : ""}><div>
      ${settingsSection("Export")}
      ${settingsRow(
        {
          label: "Export OpenTelemetry",
          hint: "Off by default. Turn on once the endpoint is set.",
        },
        `${settingsChoice({ kind: "toggle", id: "telemetry-enabled", name: "enabled", defaultChecked: d.enabled, label: "Export telemetry" })}${exportStatus(view)}`,
      )}
      ${settingsSection("Destination")}
      ${settingsRow({ label: "Preset", controlId: "telemetry-destination" }, `<select id="telemetry-destination" name="destination">${options(presets, destination)}</select>`)}
      ${destinationRows(d)}
      ${settingsRow({ label: "Environment", controlId: "telemetry-environment" }, textInput("environment", "production"))}
      ${settingsRow(
        {
          label: "Connection",
          hint: "Sends one test export to this destination. Saves nothing.",
        },
        `<button class="btn compact" type="button" id="telemetry-check" data-telemetry="check">Send test</button>${test ? `<div role="${test.failed ? "alert" : "status"}" data-telemetry-test>${settingsStatus(test.failed ? "bad" : "ok", test.text)}</div>` : ""}`,
      )}
      ${settingsSection("What to export")}
      ${SIGNALS.map((signal) => signalRow(d, signal)).join("")}
    </div></fieldset></form>`;
  };
  const choose = (next: Destination) => {
    destination = next;
    replacing = false;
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
  const paintBar = () =>
    paintSaveBar(
      "telemetry",
      data && data.available !== false && root.isConnected
        ? { busy, error: saveError, saved }
        : null,
    );
  const summary = () => {
    const current = data && withoutPlugin(data) ? null : draft;
    workspaceContext(
      root,
      current
        ? contextSection(
            "Export summary",
            contextFacts([
              ["Export", current.enabled ? "Enabled" : "Off"],
              ["Protocol", current.protocol],
              [
                "Signals",
                SIGNALS.filter(([signal]) => current[signal].enabled === true).length +
                  " of " +
                  SIGNALS.length,
              ],
            ]),
          )
        : "",
    );
  };
  const stopped = (view: View) =>
    withoutPlugin(view)
      ? `<div class="col items-start" data-telemetry-missing><p class="settings-empty">Telemetry export needs the OpenTelemetry plugin. Install it under Workspace › Plugins to set it up.</p><a class="btn compact" href="${esc(routeHref({ view: "workspace", page: "plugins" }))}">Open Plugins</a></div>`
      : settingsRow(
          {
            label: "Export OpenTelemetry",
            hint: "It has stopped because its plugin isn't running. Install the OpenTelemetry plugin under Workspace › Plugins, or turn the export off. Your settings and credentials stay saved.",
          },
          `<button class="btn compact" type="button" data-telemetry="off"${busy ? " disabled" : ""}>Turn off</button>${saveError ? `<div role="alert">${settingsStatus("bad", saveError)}</div>` : ""}`,
        );
  const paint = () => {
    summary();
    const retry = engine
      ? '<button class="btn compact" type="button" data-telemetry="retry">Try again</button>'
      : "";
    renderMarkup(
      root,
      draft && data
        ? data.available === false
          ? stopped(data)
          : form(draft, data)
        : loadError
          ? `<div class="col items-start"><div role="alert">${settingsStatus("bad", loadError)}</div>${retry}</div>`
          : '<p class="settings-empty" role="status">Loading telemetry…</p>',
      { preserveEdits: false },
    );
    paintBar();
  };
  const read = () => {
    if (!draft) return;
    for (const input of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      "input, select",
    )) {
      const name = input.name;
      const checked = input.type === "checkbox" ? (input as HTMLInputElement).checked : null;
      if (name === "enabled") draft.enabled = checked === true;
      else if (name === "headerValue") headerValue = input.value;
      else if (name === "destination") destination = input.value as Destination;
      else if (Object.hasOwn(credentials, name))
        credentials[name as keyof typeof credentials] = input.value;
      else if ((TEXT as readonly string[]).includes(name))
        draft[name as (typeof TEXT)[number]] = input.value;
      else if (name === "protocol") draft.protocol = input.value;
      else if (name.includes(".")) {
        const [signal, key] = name.split(".") as [Signal, string];
        draft[signal][key] =
          checked ?? (/^\d+$/.test(input.value) ? Number(input.value) : input.value);
      }
    }
    summary();
  };
  const reset = (view: View) => {
    data = view;
    setPluginPageHidden("telemetry", withoutPlugin(view));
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
    replacing = false;
  };
  const clear = () => {
    saveError = null;
    saved = null;
    test = null;
  };
  const run = async (action: "reload" | "save" | "check") => {
    if (!engine || busy) return;
    const started = generation;
    const testing = action === "check";
    clear();
    const problem = action === "reload" ? "" : invalid();
    if (problem) {
      if (testing) test = { failed: true, text: problem };
      else saveError = problem;
      paint();
      return;
    }
    const value = header();
    const payload =
      action === "reload" || !draft
        ? undefined
        : { ...draft, ...(value ? { headerValue: value } : {}) };
    loadError = null;
    busy = testing ? "Sending a test export…" : action === "save" ? "Saving…" : "Loading…";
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
      if (testing) test = { failed: false, text: "Test export sent. Nothing was saved." };
      else {
        reset(result as View);
        if (action === "save")
          saved = "Telemetry settings saved. Other Paws instances use them within 15 seconds.";
      }
    } catch (cause) {
      if (started !== generation) return;
      const text = cause instanceof Error ? cause.message : "Could not load telemetry settings.";
      if (testing) test = { failed: true, text };
      else if (action === "save") saveError = text;
      else loadError = text;
    }
    busy = null;
    paint();
  };
  const typed = () => {
    if (busy || (saveError === null && saved === null)) return;
    saveError = null;
    saved = null;
    paintBar();
  };
  const change = (event: Event) => {
    const before = destination;
    const hinted = draft !== null && grafanaDelta(draft);
    read();
    if (destination !== before) choose(destination);
    const hint = draft !== null && grafanaDelta(draft);
    if (hint) editing = "metrics";
    const target = event.target as HTMLInputElement;
    const signal = SIGNALS.find(([name]) => target.name === `${name}.enabled`)?.[0];
    if (signal && target.checked) editing = signal;
    // Why: Text fields commit on blur. Repainting then would swallow the click that blurred them.
    if (target.tagName === "SELECT" || signal || hint !== hinted) paint();
  };
  const click = (event: Event) => {
    const target = event.target as Element;
    if (busy) return;
    const edit = target.closest<HTMLElement>("[data-telemetry-edit]")?.dataset.telemetryEdit;
    if (edit && draft) {
      read();
      editing = editing === edit ? null : (edit as Signal);
      paint();
    }
    const action = target.closest<HTMLElement>("[data-telemetry]")?.dataset.telemetry;
    if (action === "retry") void run("reload");
    if (action === "off" && draft) {
      draft.enabled = false;
      void run("save");
    }
    if (action === "replace") {
      read();
      replacing = true;
      paint();
      root
        .querySelector<HTMLElement>(
          "#telemetry-headerValue, #telemetry-presetId, #telemetry-presetKey",
        )
        ?.focus();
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
  const discard = (event: Event) => {
    event.preventDefault();
    if (busy || !data) return;
    clear();
    reset(data);
    paint();
  };
  const listeners = [
    ["input", typed],
    ["change", change],
    ["click", click],
    ["submit", submit],
    ["reset", discard],
  ] as const;
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      for (const [type, listener] of listeners) root?.removeEventListener(type, listener);
      generation++;
      busy = null;
      data = null;
      draft = null;
      editing = null;
      clear();
      root = next;
      engine = nextEngine;
      for (const [type, listener] of listeners) root.addEventListener(type, listener);
      if (engine) void run("reload");
      else {
        loadError = "Connect to your Paws dashboard to manage telemetry.";
        paint();
      }
    },
  };
}

import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createTelemetrySettings } from "./telemetry-settings";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const view = {
  enabled: true,
  endpoint: "https://otel.example.test",
  protocol: "http/protobuf",
  headerName: "Authorization",
  environment: "",
  metrics: { enabled: true, intervalMinutes: 1, temporality: "delta", durations: "histogram" },
  alerts: { enabled: false, minSeverity: "warning", sendCleared: true },
  items: { enabled: true, scope: "all", includeRepositoryAndRunner: true },
  traces: { enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 },
  headerValue: "set",
  status: {
    error: null,
    metrics: { lastExportAt: null, failuresLastHour: 2 },
    logs: { lastExportAt: null, failuresLastHour: 0 },
    traces: { lastExportAt: null, failuresLastHour: 0 },
  },
};

async function withPage(
  loaded: Record<string, unknown>,
  body: (
    root: HTMLElement,
    bodies: Record<string, unknown>[],
    set: (selector: string, value: string | boolean) => Promise<void>,
    page: {
      click: (selector: string) => Promise<void>;
      send: (type: "submit" | "reset") => Promise<void>;
      bar: () => HTMLElement;
    },
  ) => Promise<void>,
  failedLoads = 0,
  failedSaves = 0,
) {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/telemetry" });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"] as const;
  const saved = globals.map((name) => globalThis[name]);
  const realFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      if (!init?.body && failedLoads-- > 0)
        return Response.json({ error: "Paws is restarting." }, { status: 503 });
      if (init?.body && failedSaves-- > 0)
        return Response.json({ error: "The settings can't be saved now." }, { status: 503 });
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      const { headerValue: _secret, ...last } = bodies.at(-1) ?? {};
      return Response.json(
        String(url).endsWith("/check")
          ? { ok: false, status: 401, error: "Unauthorized" }
          : { ...view, ...loaded, ...last, headerValue: "set" },
      );
    }) as typeof fetch;
    window.document.body.innerHTML = '<main id="root"></main><div id="page-chrome"></div>';
    const root = window.document.querySelector("#root") as unknown as HTMLElement;
    createTelemetrySettings().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();
    const fire = async (target: Element, type: string) => {
      target.dispatchEvent(
        new window.Event(type, { bubbles: true, cancelable: true }) as unknown as Event,
      );
      await settleReactWork();
    };
    await body(
      root,
      bodies,
      async (selector, value) => {
        const field = root.querySelector<HTMLInputElement>(selector)!;
        if (typeof value === "boolean") field.checked = value;
        else field.value = value;
        await fire(field, "change");
      },
      {
        click: async (selector) => {
          root.querySelector<HTMLButtonElement>(selector)!.click();
          await settleReactWork();
        },
        send: (type) => fire(root.querySelector("form")!, type),
        bar: () => window.document.querySelector("#page-chrome") as unknown as HTMLElement,
      },
    );
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
}

test("Grafana Cloud and Datadog fill the settings and build the header", async () => {
  await withPage({}, async (root, bodies, set, { send, bar }) => {
    const destination = () => root.querySelector<HTMLSelectElement>("#telemetry-destination")!;
    const save = () => send("submit");
    expect(destination().value).toBe("custom");
    await set("#telemetry-destination", "grafana");
    expect(root.querySelector("#telemetry-headerName")).toBeNull();
    await save();
    expect(bar().querySelector('[role="alert"]')?.textContent).toContain(
      "Paste the OTLP gateway URL",
    );
    expect(bodies).toHaveLength(0);
    await set("#telemetry-endpoint", "https://otlp-gateway-prod-us-west-0.grafana.net/otlp");
    await set("#telemetry-presetId", "123");
    await set("#telemetry-presetToken", "abc");
    await save();
    expect(bodies[0]).toMatchObject({
      endpoint: "https://otlp-gateway-prod-us-west-0.grafana.net/otlp",
      headerName: "Authorization",
      headerValue: "Basic MTIzOmFiYw==",
      protocol: "http/protobuf",
      metrics: { temporality: "cumulative" },
    });
    expect(destination().value).toBe("grafana");
    await set("#telemetry-destination", "datadog");
    await set("#telemetry-endpoint", "https://otlp.datadoghq.eu");
    await set("#telemetry-presetKey", "dd-key");
    await save();
    expect(bodies[1]).toMatchObject({
      endpoint: "https://otlp.datadoghq.eu",
      headerName: "dd-api-key",
      headerValue: "dd-key",
      protocol: "http/protobuf",
      metrics: { temporality: "delta" },
    });
    expect(destination().value).toBe("datadog");
  });
});

test("a vendor host with another path loads as that vendor and needs new credentials to switch", async () => {
  await withPage(
    { endpoint: "https://api.eu1.honeycomb.io/otlp" },
    async (root, bodies, set, page) => {
      expect(root.querySelector<HTMLSelectElement>("#telemetry-destination")!.value).toBe(
        "honeycomb",
      );
      expect(root.querySelector<HTMLSelectElement>("#telemetry-endpoint")!.value).toBe(
        "https://api.eu1.honeycomb.io/otlp",
      );
      expect(root.querySelector("#telemetry-presetKey")).toBeNull();
      await set("#telemetry-destination", "newrelic");
      await page.click('[data-telemetry="check"]');
      expect(root.querySelector('[role="alert"]')?.textContent).toBe(
        "Enter this destination's credentials: the stored header belongs to the previous destination.",
      );
      expect(bodies).toHaveLength(0);
      await set("#telemetry-presetKey", "nr-key");
      await page.send("submit");
      expect(bodies[0]).toMatchObject({
        endpoint: "https://otlp.nr-data.net:4318",
        headerName: "api-key",
        headerValue: "nr-key",
      });
    },
  );
});

test("a saved grafana.net endpoint outside the gateway pattern still saves unrelated changes", async () => {
  await withPage(
    { endpoint: "https://tempo-prod-04.grafana.net/otlp" },
    async (root, bodies, _set, page) => {
      expect(root.querySelector<HTMLSelectElement>("#telemetry-destination")!.value).toBe(
        "grafana",
      );
      await page.send("submit");
      expect(bodies[0]).toMatchObject({ endpoint: "https://tempo-prod-04.grafana.net/otlp" });
    },
  );
});

test("a saved vendor endpoint with markup in its path is shown as text", async () => {
  const endpoint = 'https://otlp.datadoghq.eu/"><img src=x id=injected>';
  await withPage({ endpoint }, async (root) => {
    expect(root.querySelector("#injected")).toBeNull();
    expect(root.querySelector<HTMLSelectElement>("#telemetry-endpoint")!.value).toBe(endpoint);
  });
});

test("loads, saves without replacing the stored header, and shows the test result", async () => {
  await withPage({}, async (root, bodies, set, { click, send, bar }) => {
    const value = (selector: string) => root.querySelector<HTMLInputElement>(selector)?.value;
    expect(root.querySelector("[data-telemetry-status]")?.textContent).toBe(
      "Nothing exported yet · 2 failures in the last hour",
    );
    expect(root.querySelector("#telemetry-headerValue")).toBeNull();
    expect(root.textContent).toContain("Value set · Replace");
    expect(root.textContent).toContain("1 minute · Delta · Histogram · Edit");
    await set("#telemetry-traces", true);
    expect(root.querySelector("#telemetry-traces-slowHours")).not.toBeNull();
    await send("submit");
    expect(bodies[0]).not.toHaveProperty("headerValue");
    expect((bodies[0]!.traces as { enabled: boolean }).enabled).toBe(true);
    expect(bar().textContent).toContain("Telemetry settings saved.");
    await set("#telemetry-endpoint", "https://edited.test");
    await click('[data-telemetry="replace"]');
    expect(value("#telemetry-endpoint")).toBe("https://edited.test");
    await set("#telemetry-headerValue", "edited");
    await send("reset");
    expect(value("#telemetry-endpoint")).toBe("https://otel.example.test");
    expect(root.querySelector("#telemetry-headerValue")).toBeNull();
    await send("submit");
    expect(bodies[1]).toMatchObject({ endpoint: "https://otel.example.test" });
    expect(bodies[1]).not.toHaveProperty("headerValue");
    await click('[data-telemetry="replace"]');
    await set("#telemetry-headerValue", "new-value");
    await send("submit");
    expect(bodies[2]).toMatchObject({ headerValue: "new-value" });
    expect(root.innerHTML).not.toContain("new-value");
    await click('[data-telemetry="check"]');
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(
      "Test export failed (401): Unauthorized",
    );
    const hint = () => root.querySelector("[data-telemetry-hint]")?.textContent ?? null;
    expect(hint()).toBeNull();
    await set("#telemetry-endpoint", "https://otlp-gateway-prod-us-west-0.grafana.net/otlp");
    expect(hint()).toBe("Grafana Cloud accepts only cumulative metrics; choose Cumulative.");
    await set("#telemetry-metrics-temporality", "cumulative");
    expect(hint()).toBeNull();
  });
});

test("the status line says when each kind of data was last exported", async () => {
  const at = Date.now() - 60_000;
  const status = {
    error: null,
    metrics: { lastExportAt: at, failuresLastHour: 0 },
    logs: { lastExportAt: at, failuresLastHour: 0 },
    traces: { lastExportAt: null, failuresLastHour: 0 },
  };
  await withPage({ status }, async (root) => {
    expect(root.querySelector("[data-telemetry-status]")?.textContent).toBe(
      "Metrics exported 1m ago · logs 1m ago · traces never",
    );
  });
  await withPage({ status: { ...status, error: "The collector refused it" } }, async (root) => {
    expect(root.textContent).toContain("The collector refused it");
  });
});

test("options of a signal open with Edit and save as numbers and booleans", async () => {
  await withPage({}, async (root, bodies, set, { click, send }) => {
    await click('[data-telemetry-edit="items"]');
    await set("#telemetry-items-includeRepositoryAndRunner", false);
    await click('[data-telemetry-edit="items"]');
    expect(root.querySelector("#telemetry-items-scope")).toBeNull();
    await click('[data-telemetry-edit="metrics"]');
    await set("#telemetry-metrics-intervalMinutes", "15");
    await set("#telemetry-metrics", false);
    expect(root.querySelector("#telemetry-metrics-intervalMinutes")).toBeNull();
    await send("submit");
    expect(bodies[0]).toMatchObject({
      metrics: { enabled: false, intervalMinutes: 15 },
      items: { enabled: true, includeRepositoryAndRunner: false },
    });
  });
});

test("export off still sets, tests and saves a destination", async () => {
  await withPage(
    { enabled: false, endpoint: "" },
    async (root, bodies, set, { click, send, bar }) => {
      expect(root.querySelector('[role="alert"]')?.textContent).toBe("Paws is restarting.");
      expect(bar().querySelector("#telemetry-save")).toBeNull();
      await click('[data-telemetry="retry"]');
      expect(root.querySelector<HTMLInputElement>("#telemetry-enabled")!.checked).toBe(false);
      expect(root.querySelector("[data-telemetry-status]")).toBeNull();
      await set("#telemetry-endpoint", "https://otel.example.test");
      await set("#telemetry-protocol", "grpc");
      expect(root.querySelector("#telemetry-protocol-default")?.textContent).toBe(
        "Default http/protobuf",
      );
      await click('[data-telemetry="check"]');
      expect(bodies[0]).toMatchObject({
        enabled: false,
        endpoint: "https://otel.example.test",
        protocol: "grpc",
      });
      expect(root.querySelector("[data-telemetry-test]")?.textContent).toBe(
        "Test export failed (401): Unauthorized",
      );
      await send("submit");
      expect(bodies[1]).toMatchObject({ enabled: false, endpoint: "https://otel.example.test" });
      expect(root.querySelector("[data-telemetry-test]")).toBeNull();
      expect(bar().querySelector('[role="status"]')?.textContent).toContain(
        "Telemetry settings saved.",
      );
    },
    1,
  );
});

test("a missing plugin shows why the export stopped and lets an admin turn it off", async () => {
  const check: Parameters<typeof withPage>[1] = async (root, bodies, _set, { click, bar }) => {
    expect(root.textContent).toContain("It has stopped because its plugin isn't running.");
    expect(root.querySelector("form")).toBeNull();
    expect(bar().childElementCount).toBe(0);
    await click('[data-telemetry="off"]');
    expect(bodies).toHaveLength(0);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("can't be saved now");
    await click('[data-telemetry="off"]');
    expect(bodies).toMatchObject([{ enabled: false, endpoint: view.endpoint }]);
    expect(root.querySelector('[data-telemetry="off"]')).toBeNull();
    expect(root.textContent).toContain("Install the OpenTelemetry plugin");
  };
  await withPage({ available: false }, check, 0, 1);
});

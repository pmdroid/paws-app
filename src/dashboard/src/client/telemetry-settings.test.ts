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
    set: (selector: string, value: string) => Promise<void>,
  ) => Promise<void>,
  failedLoads = 0,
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
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      const { headerValue: _secret, ...last } = bodies.at(-1) ?? {};
      return Response.json(
        String(url).endsWith("/check")
          ? { ok: false, status: 401, error: "Unauthorized" }
          : { ...view, ...loaded, ...last, headerValue: "set" },
      );
    }) as typeof fetch;
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.appendChild(root as never);
    createTelemetrySettings().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();
    await body(root, bodies, async (selector, value) => {
      const field = root.querySelector<HTMLInputElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
      await settleReactWork();
    });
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
  await withPage({}, async (root, bodies, set) => {
    const destination = () => root.querySelector<HTMLSelectElement>("#telemetry-destination")!;
    const save = async () => {
      root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await settleReactWork();
    };
    expect(destination().value).toBe("custom");
    await set("#telemetry-destination", "grafana");
    expect(root.querySelector("#telemetry-headerName")).toBeNull();
    await save();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(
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
  await withPage({ endpoint: "https://api.eu1.honeycomb.io/otlp" }, async (root, bodies, set) => {
    expect(root.querySelector<HTMLSelectElement>("#telemetry-destination")!.value).toBe(
      "honeycomb",
    );
    expect(root.querySelector<HTMLSelectElement>("#telemetry-endpoint")!.value).toBe(
      "https://api.eu1.honeycomb.io/otlp",
    );
    await set("#telemetry-destination", "newrelic");
    root.querySelector<HTMLButtonElement>('[data-telemetry="check"]')!.click();
    await settleReactWork();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(
      "Enter this destination's credentials: the stored header belongs to the previous destination.",
    );
    expect(bodies).toHaveLength(0);
    await set("#telemetry-presetKey", "nr-key");
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settleReactWork();
    expect(bodies[0]).toMatchObject({
      endpoint: "https://otlp.nr-data.net:4318",
      headerName: "api-key",
      headerValue: "nr-key",
    });
  });
});

test("a saved grafana.net endpoint outside the gateway pattern still saves unrelated changes", async () => {
  await withPage({ endpoint: "https://tempo-prod-04.grafana.net/otlp" }, async (root, bodies) => {
    expect(root.querySelector<HTMLSelectElement>("#telemetry-destination")!.value).toBe("grafana");
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settleReactWork();
    expect(bodies[0]).toMatchObject({ endpoint: "https://tempo-prod-04.grafana.net/otlp" });
  });
});

test("a saved vendor endpoint with markup in its path is shown as text", async () => {
  const endpoint = 'https://otlp.datadoghq.eu/"><img src=x id=injected>';
  await withPage({ endpoint }, async (root) => {
    expect(root.querySelector("#injected")).toBeNull();
    expect(root.querySelector<HTMLSelectElement>("#telemetry-endpoint")!.value).toBe(endpoint);
  });
});

test("loads, saves without replacing the stored header, and shows the test result", async () => {
  await withPage({}, async (root, bodies, set) => {
    expect(root.querySelector("[data-telemetry-status]")?.textContent).toBe(
      "Exporting · no export yet · 2 failures in the last hour",
    );
    expect(root.querySelector("#telemetry-headerValue")?.getAttribute("placeholder")).toBe(
      "Stored as a secret",
    );
    expect(root.querySelector('[data-telemetry-signal="alerts"] select')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-telemetry-switch="traces.enabled"]')!.click();
    await settleReactWork();
    expect(root.querySelector("#telemetry-traces-slowHours")).not.toBeNull();
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settleReactWork();
    expect(bodies[0]).not.toHaveProperty("headerValue");
    expect((bodies[0]!.traces as { enabled: boolean }).enabled).toBe(true);
    expect(root.textContent).toContain("Telemetry settings saved.");
    root.querySelector<HTMLInputElement>("#telemetry-endpoint")!.value = "https://edited.test";
    root.querySelector<HTMLInputElement>("#telemetry-headerValue")!.value = "Bearer edited";
    root.querySelector<HTMLButtonElement>('[data-telemetry="discard"]')!.click();
    await settleReactWork();
    expect(root.querySelector<HTMLInputElement>("#telemetry-endpoint")!.value).toBe(
      "https://otel.example.test",
    );
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settleReactWork();
    expect(bodies[1]).toMatchObject({ endpoint: "https://otel.example.test" });
    expect(bodies[1]).not.toHaveProperty("headerValue");
    root.querySelector<HTMLButtonElement>('[data-telemetry="check"]')!.click();
    await settleReactWork();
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

test("export off shows its status and configures and tests a destination without saving", async () => {
  await withPage(
    { enabled: false, endpoint: "" },
    async (root, bodies, set) => {
      const click = async (selector: string) => {
        root.querySelector<HTMLButtonElement>(selector)!.click();
        await settleReactWork();
      };
      expect(root.querySelector('[role="alert"]')?.textContent).toBe("Paws is restarting.");
      await click('[data-telemetry="retry"]');
      expect(root.querySelector("[data-telemetry-status]")?.textContent).toBe("Off");
      expect(root.querySelector("[data-telemetry-destination]")?.textContent).toBe(
        "No destination",
      );
      expect(root.querySelector("#telemetry-destination")).toBeNull();
      expect(root.querySelector('button[type="submit"]')).toBeNull();
      await click('[data-telemetry="configure"]');
      await set("#telemetry-endpoint", "https://otel.example.test");
      expect(root.querySelector("#telemetry-metrics-intervalMinutes")).toBeNull();
      await click('[data-telemetry-edit="metrics"]');
      expect(root.querySelector("#telemetry-metrics-intervalMinutes")).not.toBeNull();
      await click('[data-telemetry="check"]');
      expect(bodies[0]).toMatchObject({ enabled: false, endpoint: "https://otel.example.test" });
      expect(root.querySelector("[data-telemetry-test]")?.textContent).toBe(
        "Test export failed (401): Unauthorized",
      );
      expect(root.querySelector("[data-telemetry-destination]")?.textContent).toBe(
        "No destination",
      );
      await click('button[type="submit"]');
      expect(bodies[1]).toMatchObject({ enabled: false, endpoint: "https://otel.example.test" });
      expect(root.querySelector("[data-telemetry-test]")).toBeNull();
      expect(root.querySelector('[role="status"]:not([data-telemetry-status])')?.textContent).toBe(
        "Telemetry settings saved.",
      );
      expect(root.querySelector("[data-telemetry-destination]")?.textContent).toBe(
        "otel.example.test",
      );
      expect(root.querySelector('[data-telemetry="configure"]')).not.toBeNull();
    },
    1,
  );
});

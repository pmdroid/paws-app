import { expect, test } from "bun:test";
import { Window, type HTMLInputElement, type HTMLSelectElement } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CostsPage } from "./costs-page";
import type { CostRow } from "./costs";

const total = {
  agent: { costs: [], totalTokens: 0, turns: 0, unreported: 0 },
  runner: { micros: 0 },
  vm: { micros: 0 },
};

async function withCostsPage(
  admin: boolean,
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  check: (window: Window) => Promise<void>,
  search = "",
) {
  const window = new Window({ url: `http://localhost/dashboard/costs${search}` });
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch,
  };
  const saved = Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  const root = createRoot(window.document.body as unknown as HTMLElement);
  try {
    await act(async () => root.render(<CostsPage admin={admin} />));
    await check(window);
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of saved) Reflect.set(globalThis, key, value);
  }
}

async function checkRows(
  group: string,
  entries: CostRow[],
  check: (rows: ReturnType<Window["document"]["querySelectorAll"]>) => void,
) {
  await withCostsPage(
    true,
    async (url) => {
      const params = new URL(url, "http://localhost").searchParams;
      return Response.json({ total, entries: params.get("group") === group ? entries : [] });
    },
    async (window) => {
      const select = window.document.querySelector<HTMLSelectElement>(
        'select[aria-label="Group by"]',
      );
      await act(async () => {
        select!.value = group;
        select!.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      check(window.document.querySelectorAll('th[scope="row"]'));
    },
  );
}

test("member costs use labels and keys, with System after Unassigned even at the highest cost", async () => {
  await checkRows(
    "member",
    [
      { ...total, key: "system", runner: { micros: 100 } },
      { ...total, key: "member-1", label: "Ada", runner: { micros: 10 } },
      { ...total, key: "member-2", runner: { micros: 5 } },
      { ...total, key: null },
    ],
    (rows) =>
      expect([...rows].map((row) => row.textContent)).toEqual([
        "Ada",
        "member-2",
        "Unassigned",
        "System",
      ]),
  );
});

test("issue costs show the key and title and link the key to the issue", async () => {
  await checkRows("item", [{ ...total, key: "PAS-1", label: "Fix it" }], ([row]) => {
    expect(row?.textContent).toBe("PAS-1 · Fix it");
    const link = row?.querySelector("a");
    expect(link?.textContent).toBe("PAS-1");
    expect(link?.getAttribute("href")).toBe("/dashboard/issues/PAS-1");
  });
});

test("the total and affected model show the combined amount and estimated portion", async () => {
  const cost = { currency: "USD", micros: 5_250_000, estimatedMicros: 1_250_000 };
  const agent = { ...total.agent, costs: [cost] };
  const entries = [
    { ...total, agent, key: "Codex" },
    {
      ...total,
      agent: { ...agent, costs: [{ currency: "USD", micros: 3_000_000 }] },
      key: "Claude",
    },
  ];
  await withCostsPage(
    false,
    async () =>
      Response.json({
        total: { ...total, agent: { ...agent, costs: [{ ...cost, micros: 8_250_000 }] } },
        entries,
      }),
    async ({ document }) => {
      const tooltip = "Includes $1.25 estimated from token counts and model prices";
      const [estimated, reported] = document.querySelectorAll("tbody tr");
      expect(estimated?.querySelector("td")?.textContent).toBe("$5.25 estimated");
      expect(estimated?.querySelector(`[title="${tooltip}"]`)?.textContent).toBe("estimated");
      expect(reported?.querySelector("td")?.textContent).toBe("$3.00");
      expect(reported?.querySelector("[title]")).toBeNull();
      const summary = document.querySelector('[aria-label="Cost totals"]');
      expect(summary?.querySelector("dd")?.textContent).toBe("$8.25 estimated");
      expect(summary?.querySelector(`[title="${tooltip}"]`)?.textContent).toBe("estimated");
    },
  );
});

test("the Costs page defaults to all usage and saves the paid-only filter in the URL", async () => {
  const requests: (string | null)[] = [];
  const cost = { currency: "USD", micros: 5_000_000, includedMicros: 2_500_000, unknownMicros: 1 };
  const usage = { ...total, agent: { ...total.agent, costs: [cost] } };
  const unknown = '[title="Recorded before Paws knew the account type"]';
  await withCostsPage(
    false,
    async (url) => {
      requests.push(new URL(url, "http://localhost").searchParams.get("billing"));
      return Response.json({ total: usage, entries: [{ ...usage, key: "2026-12-05" }] });
    },
    async (window) => {
      const { document } = window;
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="Billing"]')!;
      expect(select.value).toBe("all");
      expect(requests).toEqual([null]);
      for (const selector of ['[aria-label="Cost totals"] dd', "tbody td"]) {
        const amount = document.querySelector(selector);
        expect(amount?.textContent).toContain("≈ $2.50 covered by subscription");
        expect(amount?.querySelector(unknown)?.textContent).toBe("billing unknown");
      }

      await act(async () => {
        select.value = "paid";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      expect(requests).toEqual([null, "paid"]);
      expect(window.location.search).toBe("?view=costs&billing=paid");
      expect(document.querySelector('[aria-label="Cost totals"] dd')?.textContent).toBe("$5.00");
      expect(document.querySelector("tbody td")?.textContent).toBe("$5.00");

      await act(async () => {
        select.value = "all";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      expect(requests).toEqual([null, "paid", null]);
      expect(window.location.search).toBe("?view=costs");
      expect(document.querySelectorAll(unknown)).toHaveLength(2);
    },
    "?view=costs",
  );
});

test("a link to paid usage requests paid costs on mount", async () => {
  const requests: (string | null)[] = [];
  await withCostsPage(
    false,
    async (url) => {
      requests.push(new URL(url, "http://localhost").searchParams.get("billing"));
      return Response.json({ total, entries: [] });
    },
    async ({ document }) => {
      expect(document.querySelector<HTMLSelectElement>('select[aria-label="Billing"]')?.value).toBe(
        "paid",
      );
      expect(requests).toEqual(["paid"]);
    },
    "?billing=paid",
  );
});

const model = { agent: "codex", model: "gpt-6.2-sol" };
const pricesPath = "/api/settings/model-prices";

async function openSettings(window: Window) {
  const tab = [...window.document.querySelectorAll('[role="tab"]')].find(
    (element) => element.textContent === "Settings",
  );
  await act(async () => tab!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
  return window.document.querySelector('section[aria-label="Model prices"]');
}

test("an admin edits a Codex model price and saves USD rates as integer micros", async () => {
  const price = {
    ...model,
    inputMicros: 1_000_000,
    cachedReadMicros: 125_000,
    cachedWriteMicros: null,
    outputMicros: 8_000_000,
  };
  const writes: unknown[] = [];
  await withCostsPage(
    true,
    async (url, init) => {
      if (url === pricesPath && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json(body);
      }
      if (url === pricesPath)
        return Response.json({
          seenModels: [model, { ...model, model: "unpriced" }],
          prices: [price],
        });
      if (url.startsWith("/api/settings/")) return Response.json({ runners: [], runs: [] });
      return Response.json({ total, entries: [] });
    },
    async (window) => {
      const section = await openSettings(window);
      const [form, unpriced] = section!.querySelectorAll("form");
      expect(unpriced?.querySelector("input")?.getAttribute("value")).toBe("");
      const input = form!.querySelector<HTMLInputElement>("input")!;
      expect(input.value).toBe("1");
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "2.123456",
        );
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () =>
        form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
      );
      expect(writes).toEqual([{ ...price, inputMicros: 2_123_456 }]);
      expect(section?.textContent).toContain("Model prices saved.");
    },
  );
});

test("members see the read-only Model prices section without loading settings data", async () => {
  const urls: string[] = [];
  await withCostsPage(
    false,
    async (url) => {
      urls.push(url);
      return Response.json({ total, entries: [] });
    },
    async (window) => {
      const section = await openSettings(window);
      expect(section?.textContent).toContain("Model prices are visible to workspace admins.");
      expect(section?.querySelector("input, button, form")).toBeNull();
      expect(urls.filter((url) => url.startsWith("/api/settings/"))).toEqual([]);
    },
  );
});

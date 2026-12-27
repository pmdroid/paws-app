import { expect, test } from "bun:test";
import { Window, type HTMLInputElement } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CostsPage } from "./costs-page";
import { chartScale, costSums, type CostRow } from "./costs";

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
    FormData: window.FormData,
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

async function choose(window: Window, name: string) {
  const select = window.document.querySelector("select")!;
  const option = [...select.options].find((v) => v.textContent === name)!;
  await act(async () => {
    select.value = option.value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}
const paidChip = ({ document }: Window) =>
  document.querySelector<HTMLInputElement>(".op-paid input")!;
const press = (
  window: Window,
  element: NonNullable<ReturnType<Window["document"]["querySelector"]>>,
) =>
  act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
async function checkRows(
  group: string,
  name: string,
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
      await choose(window, name);
      check(window.document.querySelectorAll('th[scope="row"]'));
    },
  );
}

test("member costs use labels and keys, with System after Unassigned even at the highest cost", async () => {
  await checkRows(
    "member",
    "Member",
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
  await checkRows("item", "Issue", [{ ...total, key: "PAS-1", label: "Fix it" }], ([row]) => {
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
    async (url) =>
      Response.json({
        total: { ...total, agent: { ...agent, costs: [{ ...cost, micros: 8_250_000 }] } },
        entries: url.includes("group=agent") ? entries : [],
      }),
    async (window) => {
      const { document } = window;
      await choose(window, "Agent");
      const tooltip = "Includes $1.25 estimated from token counts and model prices";
      const [estimated, reported] = document.querySelectorAll("tbody tr");
      expect(estimated?.querySelector("td")?.textContent).toBe("$5.25 estimated");
      expect(estimated?.querySelector(`[title="${tooltip}"]`)?.textContent).toBe("estimated");
      expect(reported?.querySelector("td")?.textContent).toBe("$3.00");
      expect(reported?.querySelector("[title]")).toBeNull();
      const summary = document.querySelector('[aria-label="Cost totals"]');
      expect(summary?.querySelector("[data-agent-total]")?.textContent).toBe("$8.25 estimated");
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
      const paid = paidChip(window);
      expect(paid.parentElement?.textContent).toBe("Paid usage only");
      expect(paid.checked).toBe(false);
      expect(requests).toEqual([null, null]);
      for (const selector of ["[data-agent-total] .costs-amount", "tbody td"]) {
        const amount = document.querySelector(selector);
        expect(amount?.textContent).toContain("≈ $2.50 covered by subscription");
        expect(amount?.querySelector(unknown)?.textContent).toBe("billing unknown");
      }

      await press(window, paid);
      expect(paid.checked).toBe(true);
      expect(requests).toEqual([null, null, "paid", "paid"]);
      expect(window.location.search).toBe("?view=costs&billing=paid");
      expect(document.querySelector("[data-agent-total] .costs-amount")?.textContent).toBe("$5.00");
      expect(document.querySelector("tbody td")?.textContent).toBe("$5.00");

      await press(window, paid);
      expect(requests).toEqual([null, null, "paid", "paid", null, null]);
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
    async (window) => {
      expect(paidChip(window).checked).toBe(true);
      expect(requests).toEqual(["paid", "paid"]);
    },
    "?billing=paid",
  );
});

test("the total, the chart and the rows add agent, runner and VM cost", async () => {
  const today = Date.now();
  const key = (offset: number) => new Date(today - offset * 86_400_000).toISOString().slice(0, 10);
  const spent = (micros: number) => ({
    ...total,
    agent: { ...total.agent, costs: [{ currency: "USD", micros }] },
    runner: { micros: 1_000_000 },
    vm: { micros: 500_000 },
  });
  await withCostsPage(
    false,
    async () =>
      Response.json({
        total: spent(12_000_000),
        entries: [
          { ...spent(8_500_000), key: key(1) },
          { ...spent(3_500_000), key: key(0) },
        ],
      }),
    async (window) => {
      const { document } = window;
      expect(document.querySelector(".op-summary strong")?.textContent).toBe("$13.50");
      const label = new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      });
      expect(
        document.querySelector(".op-bars button:nth-last-child(2)")?.getAttribute("aria-label"),
      ).toBe(`${label.format(today - 86_400_000)} · $10.00`);
      const rows = [...document.querySelectorAll("tbody tr")];
      expect(rows.map((row) => row.querySelector("td:last-child")?.textContent)).toEqual([
        "$10.00",
        "$5.00",
      ]);
      expect(rows.map((row) => row.querySelector(".op-meter i")?.getAttribute("style"))).toEqual([
        "width: 100%;",
        "width: 50%;",
      ]);
      const bars = document.querySelectorAll(".op-bars button");
      expect(bars).toHaveLength(30);
      expect(document.querySelector(".op-key b")).toBeNull();
      await act(async () => {
        bars[28]!.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true }));
      });
      expect(document.querySelector(".op-key b")?.textContent).toContain("$10.00");
      expect(document.querySelector(".op-key")?.textContent.replaceAll(" ", "")).toContain(
        "Agent$8.50Runner$1.00VM$0.50",
      );
    },
  );
});

test("the numbers stay on the page, dimmed, while another grouping loads", async () => {
  const waiting = Promise.withResolvers<Response>();
  const entries = [{ ...total, key: "gpt-6.2-sol", runner: { micros: 2_000_000 } }];
  await withCostsPage(
    false,
    async (url) =>
      new URL(url, "http://localhost").searchParams.get("group") === "model"
        ? waiting.promise
        : Response.json({ total, entries: [] }),
    async (window) => {
      const { document } = window;
      await choose(window, "Model");
      expect(document.querySelector('[role="status"]')?.textContent).toBe("Loading costs…");
      expect(
        document.querySelector('[aria-busy="true"] [aria-label="Cost totals"]'),
      ).not.toBeNull();
      await act(async () => waiting.resolve(Response.json({ total, entries })));
      expect(document.querySelector('[role="status"]')).toBeNull();
      expect(document.querySelector('tbody th[scope="row"]')?.textContent).toBe("gpt-6.2-sol");
    },
  );
});

test("a failed request offers Retry, which loads the costs", async () => {
  let fail = true;
  await withCostsPage(
    false,
    async () =>
      fail ? new Response(null, { status: 500 }) : Response.json({ total, entries: [] }),
    async (window) => {
      const alert = window.document.querySelector('[role="alert"]')!;
      expect(alert.textContent).toBe("Could not load costs.Retry");
      fail = false;
      await press(window, alert.querySelector("button")!);
      expect(window.document.querySelector('[role="alert"]')).toBeNull();
      expect(window.document.body.textContent).toContain("No costs for this date range.");
    },
  );
});

test("members don't get the groupings that need an admin", async () => {
  const names = async (admin: boolean) => {
    let found: string[] = [];
    await withCostsPage(
      admin,
      async () => Response.json({ total, entries: [] }),
      async ({ document }) => {
        found = [...document.querySelectorAll('[aria-label="Group by"] option')].map(
          ({ textContent }) => textContent,
        );
      },
    );
    return found;
  };
  const member = ["Day", "Project", "Repository", "Agent", "Model", "Issue", "Kind"];
  expect(await names(false)).toEqual(member);
  expect(await names(true)).toEqual([...member, "Member", "Account", "Runner"]);
});

test("cost sums keep currencies apart", () => {
  const costs = [
    { currency: "EUR", micros: 2 },
    { currency: "USD", micros: 3 },
  ];
  const machines = { runner: { micros: 4 }, vm: { micros: 5 } };
  expect(costSums(total)).toEqual({ USD: 0 });
  expect(costSums({ agent: { ...total.agent, costs }, ...machines })).toEqual({ EUR: 2, USD: 12 });
  expect(costSums({ ...total, agent: { ...total.agent, costs: costs.slice(0, 1) } })).toEqual({
    EUR: 2,
  });
});

test("the chart axis uses round amounts above the highest bar", () => {
  expect(chartScale(0)).toEqual({ top: 10_000, ticks: [0, 10_000] });
  expect(chartScale(73_000_000)).toEqual({
    top: 80_000_000,
    ticks: [0, 20_000_000, 40_000_000, 60_000_000, 80_000_000],
  });
});

const model = { agent: "codex", model: "gpt-6.2-sol" };
const pricesPath = "/api/settings/model-prices";

async function openSettings(window: Window) {
  const tab = window.document.querySelector('[aria-label="Cost settings"]');
  await act(async () => tab!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
  return window.document.querySelector('section[aria-label="Model prices"]');
}

test("Send test is only offered for the saved chat address, which the page never shows", async () => {
  const writes: unknown[] = [];
  const saved = { chat: { service: "slack", enabled: true, last: null }, email: null };
  await withCostsPage(
    true,
    async (url, init) => {
      if (url === "/api/settings/alert-destinations") {
        if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
        return Response.json(init?.method === "POST" ? { sent: true } : saved);
      }
      if (url.startsWith("/api/settings/"))
        return Response.json({ seenModels: [], prices: [], runners: [], runs: [] });
      return Response.json({ total, entries: [] });
    },
    async (window) => {
      await openSettings(window);
      const form = window.document.querySelector('form[aria-label="Chat alerts"]')!;
      const button = [...form.querySelectorAll("button")].find(
        (b) => b.textContent === "Send test",
      )!;
      await press(window, button);
      expect(form.textContent).toContain("Test message sent.");
      const address = form.querySelector<HTMLInputElement>("#alert-chat-url")!;
      expect([address.value, address.placeholder]).toEqual(["", "Saved"]);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
          address,
          "https://hooks.example.com/new",
        );
        address.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      expect(button.disabled).toBe(true);
      await act(async () =>
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
      );
      const chat = { service: "slack", enabled: true, url: "https://hooks.example.com/new" };
      expect(writes).toEqual([{ chat }]);
      expect([address.value, button.disabled]).toEqual(["", false]);
    },
  );
});

test("the email form saves the mail server, and offers a test only for what is saved", async () => {
  const writes: unknown[] = [];
  const email = {
    ...{ host: "smtp.example.com", port: 587, user: "paws", sender: "paws@example.com" },
    ...{ recipients: ["ana@example.com"], enabled: true, last: null },
  };
  await withCostsPage(
    true,
    async (url, init) => {
      if (url === "/api/settings/alert-destinations") {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (body) writes.push(body);
        const recipients = body?.email?.recipients ?? email.recipients;
        return Response.json(
          init?.method === "POST"
            ? { sent: true }
            : { chat: null, email: { ...email, recipients } },
        );
      }
      if (url.startsWith("/api/settings/"))
        return Response.json({ seenModels: [], prices: [], runners: [], runs: [] });
      return Response.json({ total, entries: [] });
    },
    async (window) => {
      await openSettings(window);
      const form = window.document.querySelector('form[aria-label="Email alerts"]')!;
      const testButton = () =>
        [...form.querySelectorAll("button")].find((b) => b.textContent === "Send test")!;
      const field = (name: string) => form.querySelector<HTMLInputElement>(`#alert-email-${name}`)!;
      expect([field("password").value, field("password").placeholder]).toEqual(["", "Saved"]);
      await press(window, testButton());
      await act(async () => {
        field("recipients").value = "ana@example.com, ben@example.com";
        field("recipients").dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      expect(testButton().disabled).toBe(true);
      await act(async () =>
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
      );
      const { last: _, ...saved } = email;
      const recipients = ["ana@example.com", "ben@example.com"];
      expect(writes).toEqual([{ test: "email" }, { email: { ...saved, recipients } }]);
      expect([field("recipients").value, testButton().disabled]).toEqual([
        recipients.join(", "),
        false,
      ]);
    },
  );
});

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

test("selecting a day narrows the group totals while keeping the entire chart", async () => {
  const requests: URLSearchParams[] = [];
  const today = new Date().toISOString().slice(0, 10);
  await withCostsPage(
    false,
    async (url) => {
      const params = new URL(url, "http://localhost").searchParams;
      requests.push(params);
      return Response.json({
        total,
        entries: [{ ...total, key: params.get("group") === "day" ? today : "acme/web" }],
      });
    },
    async (window) => {
      const { document } = window;
      await press(window, document.querySelector(".op-bars button:last-child")!);
      expect(requests.at(-1)?.get("group")).toBe("repository");
      expect(requests.at(-1)?.get("from")).toBe(today);
      expect(requests.at(-1)?.get("to")).toBe(today);
      expect(document.querySelectorAll(".op-bars button")).toHaveLength(30);
      await choose(window, "Model");
      expect(requests.at(-1)?.get("group")).toBe("model");
      expect(requests.at(-1)?.get("from")).toBe(today);
      await press(window, document.querySelector(".op-clear")!);
      expect(requests.at(-1)?.get("from")).not.toBe(today);
    },
  );
});

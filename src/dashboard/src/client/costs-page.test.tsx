import { expect, test } from "bun:test";
import { Window, type HTMLSelectElement } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CostsPage } from "./costs-page";
import type { CostRow } from "./costs";

const total = {
  agent: { costs: [], totalTokens: 0, turns: 0, unreported: 0 },
  runner: { micros: 0 },
  vm: { micros: 0 },
};

async function checkRows(
  group: string,
  entries: CostRow[],
  check: (rows: ReturnType<Window["document"]["querySelectorAll"]>) => void,
) {
  const window = new Window({ url: "http://localhost/dashboard/costs" });
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      const params = new URL(url, window.location.href).searchParams;
      return Response.json({ total, entries: params.get("group") === group ? entries : [] });
    },
  };
  const saved = Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  const root = createRoot(window.document.body as unknown as HTMLElement);
  try {
    await act(async () => root.render(<CostsPage admin />));
    const select = window.document.querySelector<HTMLSelectElement>(
      'select[aria-label="Group by"]',
    );
    await act(async () => {
      select!.value = group;
      select!.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    check(window.document.querySelectorAll('th[scope="row"]'));
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of saved) Reflect.set(globalThis, key, value);
  }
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

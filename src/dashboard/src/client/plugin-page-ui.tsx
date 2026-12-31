import { Window } from "happy-dom";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginDataPage } from "./plugin-data-page";
import { settleReactWork } from "./settle-react";
import type { PageFixture } from "../../../../test/plugin-page-fixture";
import { waitFor } from "../../../../test/wait-for";

const GLOBALS = [
  ...["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement"],
  ...["HTMLSelectElement", "Node", "getComputedStyle", "requestAnimationFrame", "MutationObserver"],
  ...["cancelAnimationFrame", "location", "navigator"],
];
const host = globalThis as Record<string, unknown>;

/* Why: The real page over the real routes and a real database. Only the browser is a simulated one. */
export async function openPluginPage(
  fixture: PageFixture,
  person: "admin" | "member",
  search = "",
) {
  const window = new Window({ url: `https://paws.example.test/pages/incidents${search}` });
  const saved = new Map(GLOBALS.map((name) => [name, host[name]]));
  const inWindow = window as unknown as Record<string, unknown>;
  for (const name of GLOBALS)
    Object.defineProperty(host, name, {
      ...{ configurable: true, writable: true },
      value: name === "window" ? window : inWindow[name],
    });
  const realFetch = globalThis.fetch;
  const net = {
    calls: [] as { path: string; body: unknown }[],
    /* Why: A test can lose an answer on the way back, after the server did its work. */
    answered: async (response: Response): Promise<Response> => response,
  };
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    net.calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    const request = new Request(new URL(path, "https://paws.example.test"), init);
    return net.answered(await fixture.send(person, request));
  }) as unknown as typeof fetch;

  const { document } = window;
  let address = search;
  let go = (_search: string) => {};
  function App() {
    const [current, set] = useState(search);
    go = (next) => {
      address = next;
      set(next);
    };
    return <PluginDataPage plugin="incidents" search={current} show={go} />;
  }
  /* Why: The dashboard follows a click on one of its own links without loading the page again. */
  document.addEventListener("click", (event) => {
    const link = (event.target as unknown as Element).closest("a[href]") as HTMLAnchorElement;
    if (!link || link.target) return;
    event.preventDefault();
    const { pathname, search: next } = new URL(link.href);
    if (pathname === "/pages/incidents") go(next);
  });
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element as unknown as HTMLElement);
  root.render(<App />);
  const body = document.body as unknown as HTMLElement;
  const all = (selector: string) => [...body.querySelectorAll<HTMLElement>(selector)];
  const named = (name: string, within = "") =>
    all(`${within} a, ${within} button`).find(
      (entry) => entry.textContent === name || entry.getAttribute("aria-label") === name,
    );
  const labelled = (label: string) => {
    const direct = all("input, select, textarea").find(
      (entry) => entry.getAttribute("aria-label") === label,
    );
    if (direct) return direct as HTMLInputElement;
    const found = all("label").find((entry) => entry.querySelector("span")?.textContent === label);
    const id = found?.getAttribute("for");
    return (id
      ? document.getElementById(id)
      : found?.querySelector("input, select, textarea")) as unknown as HTMLInputElement;
  };
  return {
    ...{ window, body, all, named, labelled, net },
    address: () => address,
    text: () => body.textContent ?? "",
    shows: (part: string) => waitFor(() => (body.textContent ?? "").includes(part), { what: part }),
    click: async (name: string, within?: string) => {
      await waitFor(() => named(name, within) !== undefined, { what: name });
      named(name, within)!.click();
      await settleReactWork();
    },
    enter: async (label: string, value: string) => {
      const field = labelled(label);
      field.focus();
      const kind =
        field.tagName === "TEXTAREA"
          ? "HTMLTextAreaElement"
          : field.tagName === "SELECT"
            ? "HTMLSelectElement"
            : "HTMLInputElement";
      const { prototype } = inWindow[kind] as { prototype: object };
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
      /* Why: React loaded without a window here, so it reads a text field on a key and a select on a change. */
      for (const event of ["change", "keyup"])
        field.dispatchEvent(new window.Event(event, { bubbles: true }) as unknown as Event);
      await settleReactWork();
    },
    close: async () => {
      await settleReactWork();
      root.unmount();
      await settleReactWork();
      globalThis.fetch = realFetch;
      for (const [name, value] of saved)
        Object.defineProperty(host, name, { value, configurable: true, writable: true });
      await window.happyDOM.close();
    },
  };
}

import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createStorageDisk } from "./storage-disk";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const GB = 1024 ** 3;
const fs = (mount: string, total: number, free: number, memory = false) => ({
  mount,
  type: memory ? "tmpfs" : "ext4",
  totalBytes: total * GB,
  freeBytes: free * GB,
  ...(memory ? { memory: true } : {}),
});

test("shows every machine's disk use and offers no cleanup", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/storage" });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"] as const;
  const saved = globals.map((name) => globalThis[name]);
  const realFetch = globalThis.fetch;
  const calls: { path: string; method: string; body: unknown }[] = [];
  const now = Date.now();
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? "GET";
      calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path.endsWith("/storage-usage"))
        return Response.json({
          scanning: false,
          live: { home: fs("/", 100, 40), tmp: fs("/tmp", 10, 1, true), checkedAt: now },
          snapshots: [
            {
              machine: "server",
              takenAt: now - 120_000,
              partial: false,
              filesystems: { home: null, tmp: null },
              categories: {
                temporary: { bytes: 2 * GB, files: 3 },
                secrets: { bytes: 10, files: 1 },
              },
            },
          ],
          runners: [
            {
              machine: "r1",
              name: "old-runner",
              state: "unsupported",
              online: true,
              reporting: false,
              snapshot: null,
            },
          ],
        });
      return Response.json({ error: "unexpected" }, { status: 500 });
    }) as typeof fetch;
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.appendChild(root as never);
    createStorageDisk().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();
    await settleReactWork();
    const text = () => root.textContent ?? "";
    expect(Array.from(root.querySelectorAll("h2"), (heading) => heading.textContent)).toEqual([
      "Disk use",
      "Runners",
    ]);
    expect(text()).toContain("Paws server. Scanned 2 min ago.");
    expect(root.querySelector('[aria-label="4 files: 2.0 GB"]')).not.toBeNull();
    expect(root.querySelector('[aria-label="Main disk (/): 60 GB of 100 GB"]')).not.toBeNull();
    expect(root.querySelector('[aria-label="/tmp (memory): 9.0 GB of 10 GB"]')).not.toBeNull();
    expect(text()).toContain("/tmp (memory) is 90% full");
    expect(text()).not.toContain("Main disk (/) is 60% full");
    expect(root.querySelector("details .ds-fold-value")?.textContent).toBe(
      "Temporary files 2.0 GB, Secrets 10 B",
    );
    expect(root.querySelector("tbody")?.textContent).toBe("Temporary files32.0 GBSecrets110 B");
    expect(text()).toContain("Update the runner to see disk use");
    for (const gone of ["Preview cleanup", "Cleanup rule", "Can free", "Never deleted here"])
      expect(text()).not.toContain(gone);
    expect(root.querySelector("form, progress")).toBeNull();
    expect(calls.map((call) => call.path)).toEqual(["/api/settings/storage-usage"]);
    root.querySelector<HTMLButtonElement>('[data-disk="refresh"]')!.click();
    await settleReactWork();
    expect(calls[1]).toEqual({
      path: "/api/settings/storage-usage/refresh",
      method: "POST",
      body: { machine: "server" },
    });
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("unexpected");
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
});

import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { waitFor } from "../../../../test/wait-for";
import type { VmPluginStatus } from "./vm-provider-catalogue";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const global = globalThis as Record<string, unknown>;
const saved = Object.fromEntries(GLOBALS.map((name) => [name, global[name]]));
const realFetch = globalThis.fetch;
const window = new Window({ url: `${ENGINE}/workspace/runner-vms` });
afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  Object.assign(global, saved);
});

const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  await settleReactWork();
};

type Check = { state: string; message: string; facts: unknown[]; checkedAt: number };
type Entry = { set: boolean; off?: boolean; canCheck?: boolean; check: Check | null };
type Status = Record<"acme-vm" | "harbor" | "tailscale", Entry> & {
  nextCheckAt: number | null;
};
const check = (state: string, message = `${state} message`): Check => ({
  state,
  message,
  facts: [{ name: "key", text: `${state} fact`, level: state === "working" ? "ok" : "error" }],
  checkedAt: Date.now() - 120_000,
});
const none = (): Status => ({
  "acme-vm": { set: false, off: false, check: null },
  harbor: { set: false, off: false, check: null },
  tailscale: { set: false, check: null },
  nextCheckAt: null,
});

async function mount(
  status: Status,
  onSave?: (body: Record<string, string>) => Check | null,
  options?: {
    extra?: VmPluginStatus[];
    ids?: ("acme-vm" | "harbor")[];
    refuse?: string[];
    page?: string;
  },
) {
  for (const name of GLOBALS)
    global[name] = name === "window" ? window : (window as unknown as typeof global)[name];
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  const calls: unknown[][] = [];
  const prices = [
    { runnerId: "r1", name: "agentbox", monthlyUsd: 89 },
    { runnerId: "r2", name: "mac-mini", monthlyUsd: null },
    { runnerId: "r3", name: "old-box", monthlyUsd: 0 },
  ];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = init?.method ?? "GET";
    if (method !== "GET") calls.push([method, pathname + search, body]);
    if (options?.refuse?.includes(`${method} ${pathname}`))
      return Response.json({ error: "Paws is restarting." }, { status: 503 });
    if (pathname === "/api/runners")
      return Response.json({
        runners: [
          {
            id: "r1",
            name: "harbor-runner",
            status: "active",
            metrics: { cpuCount: 4, memoryTotalBytes: 8 * 1024 ** 3 },
          },
        ],
      });
    if (pathname === "/api/settings/issue-vm/spend")
      return Response.json({
        prices: { "acme-vm": 0.21, harbor: null },
        catalog: {
          sizes: {
            "acme-vm": [
              { vcpus: 2, memoryGb: 4, hourlyUsd: 0.105 },
              { vcpus: 4, memoryGb: 8, hourlyUsd: 0.21 },
            ],
          },
        },
      });
    if (pathname === "/api/settings/runner-prices") {
      if (method === "GET") return Response.json({ runners: prices });
      expect(new Headers(init?.headers).get("x-paws-csrf")).toBe("token-1");
      return Response.json(body);
    }
    if (pathname === "/api/settings/vm-providers/check")
      status = {
        ...status,
        [body.key]: { ...status[body.key as "harbor"], check: check("working") },
      };
    if (pathname === "/api/settings/vm-providers" && method === "PUT") {
      expect(new Headers(init?.headers).get("x-paws-csrf")).toBe("token-1");
      status = {
        ...status,
        [body.provider]: { ...status[body.provider as "harbor"], off: body.off },
      };
    }
    if (pathname === "/api/settings/runner-vm-keys" && method === "PUT") {
      const [key] = Object.keys(body);
      const name = key === "acmeVm" ? "acme-vm" : (key as "harbor");
      const result = onSave?.(body) ?? null;
      status = { ...status, [name]: { ...status[name], set: true, check: result } };
      return Response.json({ check: result });
    }
    if (pathname === "/api/settings/runner-vm-keys" && method === "DELETE") {
      const key = new URLSearchParams(search).get("key");
      const name = key === "acmeVm" ? "acme-vm" : (key as "harbor");
      status = { ...status, [name]: { ...status[name], set: false, check: null } };
      return Response.json({});
    }
    return Response.json({
      ...status,
      plugins: [
        ...(options?.ids ?? (["acme-vm", "harbor"] as const)).map((id) => ({
          id,
          label: id === "acme-vm" ? "Acme VMs" : "harbor",
          credential: {
            key: id === "acme-vm" ? "acmeVm" : "harbor",
            label: `${id} key`,
            help: "Paste your key.",
          },
          canCheck: true,
          canPlace: true,
          status: status[id],
        })),
        ...(options?.extra ?? []),
      ],
    });
  }) as typeof fetch;
  setSettingsAdmin(true);
  const page = options?.page;
  const html = page
    ? renderSettingsPage("plugins", `vm-provider:${page}`)
    : renderSettingsPage("runner-vms");
  window.document.body.innerHTML = `${html}<div id="page-chrome"></div>`;
  const root = window.document.querySelector(
    page ? "#plugin-connection" : "#runner-vm-keys",
  ) as unknown as HTMLElement;
  createRunnerVmKeys().mount(root, ENGINE, page);
  await settle();
  const card = (name: string) => root.querySelector(`[data-vm-provider="${name}"]`)!;
  const badge = (name: string) => card(name).querySelector("[data-provider-state]")?.textContent;
  const click = async (selector: string) => {
    root.querySelector<HTMLButtonElement>(selector)!.click();
    await settle();
  };
  const send = async (type: "submit" | "reset") => {
    root
      .querySelector("#runner-vms-settings-form")!
      .dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }) as never);
    await settle();
  };
  const edit = async (selector: string, value: string | boolean) => {
    const input = root.querySelector<HTMLInputElement>(selector)!;
    if (typeof value === "boolean") input.checked = value;
    else input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
    input.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
    await settle();
  };
  const bar = () => window.document.querySelector("#runner-vms-feedback")?.textContent;
  return { root, calls, card, badge, click, send, edit, bar };
}

test("each provider row shows its check and links to its own page", async () => {
  const status = none();
  status["acme-vm"] = { set: true, off: false, check: check("working") };
  status.harbor = {
    set: true,
    off: false,
    check: check("rejected", "harbor refused the key."),
  };
  status.tailscale = { set: true, check: check("limited") };
  const { root, badge, card, click } = await mount(status);
  expect(window.document.querySelector("h1")?.textContent).toBe("Runner VMs");
  expect([...root.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "VM providers",
    "Network",
    "Runner prices",
  ]);
  expect(badge("acme-vm")).toBe("Working · checked 2m ago");
  expect(card("acme-vm").querySelector(".settings-ok .ds-glyph")).not.toBeNull();
  expect(badge("harbor")).toBe("Key rejected · checked 2m ago");
  expect(card("harbor").querySelector(".ds-glyph-human")).not.toBeNull();
  expect(badge("tailscale")).toBe("Limited · checked 2m ago");
  expect(card("harbor").querySelector('[role="alert"]')?.textContent).toBe(
    "harbor refused the key.",
  );
  expect(card("acme-vm").querySelector('[role="alert"]')).toBeNull();
  for (const [id, label] of [
    ["acme-vm", "Acme VMs"],
    ["harbor", "harbor"],
  ]) {
    const link = card(id!).querySelector("a")!;
    expect(link.getAttribute("href")).toEndWith(`/workspace/plugins/vm-provider/${id}`);
    expect(link.getAttribute("aria-label")).toBe(`Settings of ${label}`);
    expect(card(id!).querySelector("button, input")).toBeNull();
  }
  expect(card("tailscale").textContent).toContain("Required before a new cloud runner can enroll.");

  await click("#runner-vm-details-tailscale");
  expect(card("tailscale").textContent).toContain("tag:paws-runner");
  await click("#runner-vm-details-tailscale");
  expect(card("tailscale").textContent).not.toContain("tag:paws-runner");
});

test("a saved Tailscale OAuth client shows its setup facts and can be checked now", async () => {
  const status = none();
  status.tailscale = {
    set: true,
    canCheck: true,
    check: {
      state: "limited",
      message: "The OAuth client works, with 1 thing to fix.",
      facts: [
        { name: "key", text: "Makes single-use keys.", level: "ok" },
        { name: "magic_dns", text: "Off.", level: "warn" },
      ],
      checkedAt: Date.now() - 120_000,
    },
  };
  const { card, click, calls } = await mount(status);
  await click("#runner-vm-details-tailscale");
  expect(card("tailscale").textContent).toContain("MagicDNS");
  expect(card("tailscale").textContent).toContain("OAuth client");
  await click("#runner-vm-check-tailscale");
  expect(calls).toContainEqual(["POST", "/api/settings/vm-providers/check", { key: "tailscale" }]);
});

test("a pasted Tailscale auth key has no Check now button", async () => {
  const status = none();
  status.tailscale = { set: true, check: null };
  const { root, click } = await mount(status);
  await click("#runner-vm-details-tailscale");
  expect(root.querySelector("#runner-vm-check-tailscale")).toBeNull();
});

test("a provider's own page shows only that provider, with its size and its facts", async () => {
  const status = none();
  status["acme-vm"] = { set: true, off: false, check: check("working") };
  const { root, card, badge, click } = await mount(status, undefined, { page: "acme-vm" });
  expect([...root.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "Connection",
  ]);
  expect(root.querySelectorAll("[data-vm-provider]")).toHaveLength(1);
  expect(root.querySelector("[data-runner-price]")).toBeNull();
  expect(badge("acme-vm")).toBe("Working · checked 2m ago");
  expect(card("acme-vm").textContent).toContain("Default size 4 vCPU / 8 GB · $0.21/hr");
  expect(card("acme-vm").textContent).not.toContain("working fact");
  await click("#runner-vm-details-acme-vm");
  expect(card("acme-vm").textContent).toContain("working fact");
});

test("Check now posts to the check route and repaints the row", async () => {
  const status = none();
  status.harbor = { set: true, off: false, check: check("unreachable") };
  const { calls, card, badge, click } = await mount(status, undefined, { page: "harbor" });
  await click("#runner-vm-details-harbor");
  await click('[data-check="harbor"]');
  expect(calls).toEqual([["POST", "/api/settings/vm-providers/check", { key: "harbor" }]]);
  expect(badge("harbor")).toStartWith("Working");
  expect(card("harbor").querySelector('[role="status"]')?.textContent).toBe("Checked harbor.");
});

test("the provider's page applies its switch at once and has no second save bar", async () => {
  const status = none();
  status.harbor = { set: true, off: false, check: check("working") };
  const { root, calls, card, badge, edit, bar } = await mount(status, undefined, {
    page: "harbor",
  });
  const toggle = () => root.querySelector<HTMLInputElement>('[data-provider-on="harbor"]')!;
  expect(toggle().checked).toBe(true);
  await edit('[data-provider-on="harbor"]', false);
  expect(calls).toEqual([["PUT", "/api/settings/vm-providers", { provider: "harbor", off: true }]]);
  expect(badge("harbor")).toStartWith("Off");
  expect(toggle().checked).toBe(false);
  expect(card("harbor").textContent).toContain(
    "Paws still cleans up the VMs it already made here.",
  );
  expect(card("harbor").textContent).toContain("is off for new VMs.");
  expect(bar()).toBeUndefined();
});

test("a switch Paws refuses goes back and says why", async () => {
  const status = none();
  status.harbor = { set: true, off: false, check: check("working") };
  const { root, card, edit } = await mount(status, undefined, { page: "harbor" });
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) =>
    init?.method === "PUT"
      ? Response.json({ error: "Paws is busy. Try again." }, { status: 503 })
      : answer(url, init)) as typeof fetch;
  await edit('[data-provider-on="harbor"]', false);
  expect(root.querySelector<HTMLInputElement>('[data-provider-on="harbor"]')!.checked).toBe(true);
  expect(card("harbor").textContent).toContain("Paws is busy. Try again.");
});

test("the switch keeps the admin's choice while it saves", async () => {
  const status = none();
  status.harbor = { set: true, off: false, check: check("working") };
  const { root, calls, badge, edit } = await mount(status, undefined, { page: "harbor" });
  const answer = globalThis.fetch;
  const gate = Promise.withResolvers<void>();
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (init?.method === "PUT") await gate.promise;
    return answer(url, init);
  }) as typeof fetch;
  const checked = () =>
    root.querySelector<HTMLInputElement>('[data-provider-on="harbor"]')!.checked;
  await edit('[data-provider-on="harbor"]', false);
  expect(checked()).toBe(false);
  await edit('[data-provider-on="harbor"]', true);
  expect(checked()).toBe(false);
  gate.resolve();
  await waitFor(() => badge("harbor")?.startsWith("Off") ?? false, { what: "saved switch" });
  expect(checked()).toBe(false);
  expect(calls.filter(([method]) => method === "PUT")).toHaveLength(1);
});

test("the Runner VMs page saves its prices from the save bar", async () => {
  const { root, calls, send, edit, bar } = await mount(none());
  const price = (id: string) => root.querySelector<HTMLInputElement>(`#runner-price-${id}`)!;
  const shown = () => ["r1", "r2", "r3"].map((id) => price(id).value);
  expect(shown()).toEqual(["89.00", "", ""]);
  expect(price("r2").labels?.[0]?.textContent).toBe("mac-mini");
  await edit("#runner-price-r1", "90");
  await edit("#runner-price-r2", "5");
  await send("reset");
  expect(shown()).toEqual(["89.00", "", ""]);
  await send("submit");
  expect(calls).toEqual([]);
  await edit("#runner-price-r1", "");
  await edit("#runner-price-r2", "12.5");
  await edit("#runner-price-r3", "0");
  await send("submit");
  expect(calls).toEqual([
    ["PUT", "/api/settings/runner-prices", { runnerId: "r1", monthlyUsd: null }],
    ["PUT", "/api/settings/runner-prices", { runnerId: "r2", monthlyUsd: 12.5 }],
  ]);
  expect(shown()).toEqual(["", "12.50", ""]);
  expect(bar()).toBe("Runner VM settings saved.");
});

test("a price Paws refuses keeps the edit and names the runner", async () => {
  const { root, send, edit, bar } = await mount(none(), undefined, {
    refuse: ["PUT /api/settings/runner-prices"],
  });
  await edit("#runner-price-r2", "5");
  await send("submit");
  expect(bar()).toBe("mac-mini was not saved: Paws is restarting.");
  expect(root.querySelector<HTMLInputElement>("#runner-price-r2")!.value).toBe("5");
});

test("a failed provider read can be tried again and leaves the prices usable", async () => {
  const refuse = ["GET /api/settings/vm-providers"];
  const { root, click } = await mount(none(), undefined, { refuse });
  expect(root.querySelector('[role="alert"]')?.textContent).toBe("Paws is restarting.");
  expect(root.querySelector("#runner-price-r1")).not.toBeNull();
  refuse.length = 0;
  await click("[data-reload]");
  expect(root.querySelector('[data-vm-provider="harbor"]')).not.toBeNull();
});

test("connecting a provider saves the key, shows the check result and offers the switch", async () => {
  const { root, calls, card, click } = await mount(
    none(),
    () => check("working", "harbor accepted the key."),
    { page: "harbor" },
  );
  await click("#runner-vm-connect-harbor");
  const input = root.querySelector<HTMLInputElement>("#runner-vm-harbor")!;
  expect(input.type).toBe("password");
  expect(input.closest("[data-runner-vm-key]")?.getAttribute("data-runner-vm-key")).toBe("harbor");
  input.value = "harbor_secret";
  input.form!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as never,
  );
  await settle();
  expect(calls).toEqual([["PUT", "/api/settings/runner-vm-keys", { harbor: "harbor_secret" }]]);
  expect(card("harbor").textContent).toContain("Working · checked 2m ago");
  expect(card("harbor").querySelector('[role="status"]')?.textContent).toBe(
    "harbor accepted the key.",
  );
  expect(card("harbor").textContent).toContain("working fact");
  expect(card("harbor").querySelector('[data-provider-on="harbor"]')).not.toBeNull();
  expect(card("harbor").querySelector('a[href$="issue-vms"]')).not.toBeNull();
  expect(root.textContent).not.toContain("harbor_secret");
  expect(card("harbor").querySelector('[data-check="harbor"]')).not.toBeNull();
});

test("Replace key shows the check message and Remove key disconnects", async () => {
  const status = none();
  status["acme-vm"] = { set: true, off: false, check: check("rejected") };
  const { root, calls, badge, click } = await mount(
    status,
    () => check("working", "Acme VMs accepted the key."),
    { page: "acme-vm" },
  );
  await click("#runner-vm-details-acme-vm");
  await click("#runner-vm-replace-acme-vm");
  const input = root.querySelector<HTMLInputElement>("#runner-vm-acmeVm")!;
  input.value = "acme-token";
  input.form!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as never,
  );
  await settle();
  expect(calls[0]).toEqual(["PUT", "/api/settings/runner-vm-keys", { acmeVm: "acme-token" }]);
  expect(badge("acme-vm")).toStartWith("Working");
  expect(root.textContent).toContain("Acme VMs accepted the key.");
  await click('[data-clear="acmeVm"]');
  expect(calls[1]).toEqual(["DELETE", "/api/settings/runner-vm-keys?key=acmeVm", undefined]);
  expect(badge("acme-vm")).toBe("Not connected");
});

test("the Tailscale key stays on the Runner VMs page", async () => {
  const status = none();
  status.tailscale = { set: true, check: null };
  const { calls, badge, click } = await mount(status);
  await click("#runner-vm-details-tailscale");
  await click('[data-clear="tailscale"]');
  expect(calls).toEqual([["DELETE", "/api/settings/runner-vm-keys?key=tailscale", undefined]]);
  expect(badge("tailscale")).toBe("Not connected");
});

test("a provider without a key of its own shows its note and no key control", async () => {
  const extra = [
    {
      id: "hetzner",
      label: "Hetzner Cloud",
      note: "Set the operator configuration and verify a live canary first.",
      canPlace: false,
      status: { set: false, check: null },
    },
  ];
  const { root, card } = await mount(none(), undefined, { ids: ["harbor"], extra });
  expect(
    [...root.querySelectorAll("[data-vm-provider]")].map((entry) =>
      entry.getAttribute("data-vm-provider"),
    ),
  ).toEqual(["harbor", "hetzner", "tailscale"]);
  expect(card("hetzner").textContent).toContain("Not configured");
  const own = await mount(none(), undefined, { extra, page: "hetzner" });
  expect(own.card("hetzner").textContent).toContain("Set the operator configuration");
  expect(own.card("hetzner").querySelector("button, input")).toBeNull();
});

test("the page of a provider that isn't installed has no connection part", async () => {
  const { root } = await mount(none(), undefined, { page: "unknown" });
  expect(root.textContent).toBe("");
});

test("an empty catalogue has no cloud controls and keeps network settings visible", async () => {
  const { root, card } = await mount(none(), undefined, { ids: [] });
  expect(root.textContent).toContain("No VM provider plugins are available.");
  expect(root.querySelector('[data-vm-provider="harbor"]')).toBeNull();
  expect(card("tailscale").querySelector("[data-panel=connect]")).not.toBeNull();
});

test("an uninstalled provider only permits removing its key", async () => {
  const { card, click, calls } = await mount(none(), undefined, {
    extra: [
      {
        id: "orphan",
        label: "Harbor",
        installed: false,
        credential: { key: "harbor", label: "Harbor key", help: "" },
        status: {
          set: true,
          check: null,
        },
      },
    ],
  });
  const row = () => card("orphan");
  expect(row().textContent).toContain("Plugin not installed");
  expect(row().querySelector("input,[data-panel],[data-check]")).toBeNull();
  expect(row().querySelector("a")).toBeNull();
  await click('[data-clear="harbor"]');
  expect(calls).toEqual([["DELETE", "/api/settings/runner-vm-keys?key=harbor", undefined]]);
});

test("an uninstalled provider that needs its key offers no way to remove it", async () => {
  const { card } = await mount(none(), undefined, {
    extra: [
      { id: "orphan", label: "Harbor", installed: false, status: { set: true, check: null } },
    ],
  });
  expect(card("orphan").textContent).toContain("Reinstall the plugin to manage VMs.");
  expect(card("orphan").textContent).not.toContain("Removing the key");
  expect(card("orphan").querySelector("button")).toBeNull();
});

import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import type { VmConfiguration, VmPluginStatus } from "./vm-provider-catalogue";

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
type Vm = { vmName: string; runnerId: string | null; step: string; failure?: string | null };
type Entry = { set: boolean; off?: boolean; vms?: Vm[]; check: Check | null };
type Status = Record<"exe-dev" | "boat" | "tailscale", Entry> & {
  nextCheckAt: number | null;
};
const check = (state: string, message = `${state} message`): Check => ({
  state,
  message,
  facts: [{ name: "key", text: `${state} fact`, level: state === "working" ? "ok" : "error" }],
  checkedAt: Date.now() - 120_000,
});
const none = (): Status => ({
  "exe-dev": { set: false, off: false, check: null },
  boat: { set: false, off: false, check: null },
  tailscale: { set: false, check: null },
  nextCheckAt: null,
});

async function mount(
  status: Status,
  onSave?: (body: Record<string, string>) => Check | null,
  options?: { extra?: VmPluginStatus[]; ids?: ("exe-dev" | "boat")[]; refuse?: string[] },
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
  const configs: Record<string, VmConfiguration> = {
    "exe-dev": {
      scope: "installation",
      canEdit: true,
      restartRequired: false,
      fields: [
        { id: "exeDevImage", label: "Use the Paws runner image", type: "boolean" },
        { id: "exeDevStandalone", label: "Use standalone issue VMs", type: "boolean" },
      ],
      values: { exeDevImage: false, exeDevStandalone: false },
    },
    boat: {
      scope: "workspace",
      canEdit: true,
      restartRequired: false,
      fields: [{ id: "snapshot", label: "Issue VM snapshot", type: "text" }],
      values: { snapshot: "initial-image" },
    },
  };
  for (const plugin of options?.extra ?? [])
    if (plugin.configuration)
      configs[plugin.id] = {
        ...plugin.configuration,
        values: { ...plugin.configuration.values },
      };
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
            name: "boat-runner",
            status: "active",
            metrics: { cpuCount: 4, memoryTotalBytes: 8 * 1024 ** 3 },
          },
        ],
      });
    if (pathname === "/api/settings/issue-vm/spend")
      return Response.json({
        prices: { "exe-dev": 0.21, boat: null },
        catalog: {
          sizes: {
            "exe-dev": [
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
        [body.key]: { ...status[body.key as "boat"], check: check("working") },
      };
    if (pathname === "/api/settings/vm-providers" && method === "PUT") {
      expect(new Headers(init?.headers).get("x-paws-csrf")).toBe("token-1");
      if (body.configuration) {
        const config = configs[body.provider]!;
        for (const field of config.fields)
          if (field.type !== "password") config.values[field.id] = body.configuration[field.id];
      } else {
        status = {
          ...status,
          [body.provider]: { ...status[body.provider as "boat"], off: body.off },
        };
      }
    }
    if (pathname === "/api/settings/runner-vm-keys" && method === "PUT") {
      const [key] = Object.keys(body);
      const name = key === "exeDev" ? "exe-dev" : (key as "boat");
      const result = onSave?.(body) ?? null;
      status = { ...status, [name]: { ...status[name], set: true, check: result } };
      return Response.json({ check: result });
    }
    if (pathname === "/api/settings/runner-vm-keys" && method === "DELETE") {
      const key = new URLSearchParams(search).get("key");
      const name = key === "exeDev" ? "exe-dev" : (key as "boat");
      status = { ...status, [name]: { ...status[name], set: false, check: null } };
      return Response.json({});
    }
    return Response.json({
      ...status,
      plugins: [
        ...(options?.ids ?? (["exe-dev", "boat"] as const)).map((id) => ({
          id,
          label: id === "exe-dev" ? "exe.dev" : "boat",
          credential: {
            key: id === "exe-dev" ? "exeDev" : "boat",
            label: `${id} key`,
            help: "Paste your key.",
          },
          canCheck: true,
          canPlace: true,
          configuration: configs[id],
          status: status[id],
        })),
        ...(options?.extra ?? []).map((entry) => ({ ...entry, configuration: configs[entry.id] })),
      ],
    });
  }) as typeof fetch;
  setSettingsAdmin(true);
  window.document.body.innerHTML = `${renderSettingsPage("runner-vms")}<div id="page-chrome"></div>`;
  const root = window.document.querySelector("#runner-vm-keys") as unknown as HTMLElement;
  createRunnerVmKeys().mount(root, ENGINE);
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
    await settle();
  };
  const bar = () => window.document.querySelector("#runner-vms-feedback")?.textContent;
  return { root, calls, card, badge, click, send, edit, bar };
}

test("each provider row shows its check, its runners and its size", async () => {
  const status = none();
  status["exe-dev"] = { set: true, off: false, vms: [], check: check("working") };
  status.boat = {
    set: true,
    off: false,
    vms: [
      { vmName: "vm-1", runnerId: "r1", step: "ready" },
      { vmName: "vm-2", runnerId: null, step: "install" },
    ],
    check: check("rejected", "boat refused the key."),
  };
  status.tailscale = { set: true, check: check("limited") };
  const { root, badge, card, click } = await mount(status);
  expect(window.document.querySelector("h1")?.textContent).toBe("Runner VMs");
  expect([...root.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "VM providers",
    "Network",
    "Runner prices",
  ]);
  expect(badge("exe-dev")).toBe("Working · checked 2m ago");
  expect(card("exe-dev").querySelector(".settings-ok .ds-glyph")).not.toBeNull();
  expect(badge("boat")).toBe("Key rejected · checked 2m ago");
  expect(card("boat").querySelector(".ds-glyph-human")).not.toBeNull();
  expect(badge("tailscale")).toBe("Limited · checked 2m ago");
  expect(card("boat").querySelector('[role="alert"]')?.textContent).toBe("boat refused the key.");
  expect(card("exe-dev").querySelector('[role="alert"]')).toBeNull();
  expect(card("exe-dev").textContent).toContain("No runners on exe.dev.");
  expect(card("exe-dev").textContent).toContain("Default size 4 vCPU / 8 GB · $0.21/hr");
  expect(card("boat").querySelector('a[href$="/workspace/issue-vms"]')).not.toBeNull();
  expect([...card("boat").querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    "boat-runner ready",
    "vm-2 installing",
  ]);
  expect(card("boat").querySelector('a[href$="/runners/r1"]')?.textContent).toBe("boat-runner");
  expect(card("tailscale").querySelector("[data-provider-on]")).toBeNull();
  expect(card("tailscale").textContent).toContain("Required before a new cloud runner can enroll.");

  expect(card("exe-dev").textContent).not.toContain("working fact");
  await click("#runner-vm-details-exe-dev");
  expect(card("exe-dev").textContent).toContain("working fact");
  await click("#runner-vm-details-tailscale");
  expect(card("exe-dev").textContent).not.toContain("working fact");
  expect(card("tailscale").textContent).toContain("tag:paws-runner");
  await click("#runner-vm-details-tailscale");
  expect(card("tailscale").textContent).not.toContain("tag:paws-runner");
});

test("one runner without a failure stands beside the check result", async () => {
  const status = none();
  status.boat = {
    set: true,
    off: true,
    vms: [{ vmName: "vm-1", runnerId: "r1", step: "ready" }],
    check: check("working"),
  };
  const { card, badge } = await mount(status);
  expect(badge("boat")).toBe("Off · checked 2m ago");
  expect(card("boat").querySelector(".settings-provider-line")?.textContent).toBe(
    "Off · checked 2m ago·boat-runner ready",
  );
  expect(card("boat").querySelector("li")).toBeNull();
});

test("Check now posts to the check route and repaints the row", async () => {
  const status = none();
  status.boat = { set: true, off: false, check: check("unreachable") };
  const { calls, card, badge, click } = await mount(status);
  expect(card("boat").textContent).toContain("Runners could not be listed.");
  await click("#runner-vm-details-boat");
  await click('[data-check="boat"]');
  expect(calls).toEqual([["POST", "/api/settings/vm-providers/check", { key: "boat" }]]);
  expect(badge("boat")).toStartWith("Working");
  expect(card("boat").querySelector('[role="status"]')?.textContent).toBe("Checked boat.");
});

test("the switch and the prices are saved together from the save bar", async () => {
  const status = none();
  status.boat = { set: true, off: false, check: check("working") };
  const { root, calls, card, badge, send, edit, bar } = await mount(status);
  const price = (id: string) => root.querySelector<HTMLInputElement>(`#runner-price-${id}`)!;
  expect(["r1", "r2", "r3"].map((id) => price(id).value)).toEqual(["89.00", "", ""]);
  expect(price("r2").labels?.[0]?.textContent).toBe("mac-mini");
  const toggle = () => root.querySelector<HTMLInputElement>('[data-provider-on="boat"]')!;
  expect(toggle().checked).toBe(true);

  await edit('[data-provider-on="boat"]', false);
  await edit("#runner-price-r1", "");
  await edit("#runner-price-r2", "12.5");
  await edit("#runner-price-r3", "0");
  expect(calls).toEqual([]);
  expect(card("boat").textContent).toContain("Paws still cleans up the VMs it already made here.");
  expect(badge("boat")).toStartWith("Working");
  await send("submit");
  expect(calls).toEqual([
    ["PUT", "/api/settings/vm-providers", { provider: "boat", off: true }],
    ["PUT", "/api/settings/runner-prices", { runnerId: "r1", monthlyUsd: null }],
    ["PUT", "/api/settings/runner-prices", { runnerId: "r2", monthlyUsd: 12.5 }],
  ]);
  expect(badge("boat")).toStartWith("Off");
  expect(toggle().checked).toBe(false);
  expect(["r1", "r2", "r3"].map((id) => price(id).value)).toEqual(["", "12.50", ""]);
  expect(bar()).toBe("Runner VM settings saved.");
});

test("Discard puts the switch and the prices back", async () => {
  const status = none();
  status.boat = { set: true, off: false, check: check("working") };
  const { root, calls, send, edit } = await mount(status);
  await edit("#runner-price-r1", "90");
  await edit('[data-provider-on="boat"]', false);
  await edit("#runner-price-r2", "5");
  await send("reset");
  expect(root.querySelector<HTMLInputElement>('[data-provider-on="boat"]')!.checked).toBe(true);
  expect(root.querySelector<HTMLInputElement>("#runner-price-r1")!.value).toBe("89.00");
  expect(root.querySelector<HTMLInputElement>("#runner-price-r2")!.value).toBe("");
  await send("submit");
  expect(calls).toEqual([]);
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
  expect(root.querySelector('[data-vm-provider="boat"]')).not.toBeNull();
});

test("connecting a provider saves the key, shows the check result and offers the switch", async () => {
  const { root, calls, card, click } = await mount(none(), () =>
    check("working", "boat accepted the key."),
  );
  await click("#runner-vm-connect-boat");
  const input = root.querySelector<HTMLInputElement>("#runner-vm-boat")!;
  expect(input.type).toBe("password");
  expect(input.closest("[data-runner-vm-key]")?.getAttribute("data-runner-vm-key")).toBe("boat");
  input.value = "boat_secret";
  input.form!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as never,
  );
  await settle();
  expect(calls).toEqual([["PUT", "/api/settings/runner-vm-keys", { boat: "boat_secret" }]]);
  expect(card("boat").textContent).toContain("Working · checked 2m ago");
  expect(card("boat").querySelector('[role="status"]')?.textContent).toBe("boat accepted the key.");
  expect(card("boat").textContent).toContain("working fact");
  expect(card("boat").querySelector('[data-provider-on="boat"]')).not.toBeNull();
  expect(card("boat").querySelector('a[href$="issue-vms"]')).not.toBeNull();
  expect(root.textContent).not.toContain("boat_secret");
  expect(card("boat").querySelector('[data-check="boat"]')).not.toBeNull();
});

test("Replace key shows the check message and Remove key disconnects", async () => {
  const status = none();
  status.tailscale = { set: true, check: null };
  status["exe-dev"] = { set: true, off: false, check: check("rejected") };
  const { root, calls, badge, click } = await mount(status, () =>
    check("working", "exe.dev accepted the key."),
  );
  await click("#runner-vm-details-exe-dev");
  await click("#runner-vm-replace-exe-dev");
  const input = root.querySelector<HTMLInputElement>("#runner-vm-exeDev")!;
  input.value = "exe-token";
  input.form!.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }) as never,
  );
  await settle();
  expect(calls[0]).toEqual(["PUT", "/api/settings/runner-vm-keys", { exeDev: "exe-token" }]);
  expect(badge("exe-dev")).toStartWith("Working");
  expect(root.textContent).toContain("exe.dev accepted the key.");
  await click("#runner-vm-details-tailscale");
  await click('[data-clear="tailscale"]');
  expect(calls[1]).toEqual(["DELETE", "/api/settings/runner-vm-keys?key=tailscale", undefined]);
  expect(badge("tailscale")).toBe("Not connected");
});

test("only the registered plugin rows render; operator credentials are not editable", async () => {
  const { root, card } = await mount(none(), undefined, {
    ids: ["boat"],
    extra: [
      {
        id: "hetzner",
        label: "Hetzner Cloud",
        note: "Set the operator configuration and verify a live canary first.",
        canPlace: false,
        status: { set: false, check: null },
      },
    ],
  });
  expect(
    [...root.querySelectorAll("[data-vm-provider]")].map((entry) =>
      entry.getAttribute("data-vm-provider"),
    ),
  ).toEqual(["boat", "hetzner", "tailscale"]);
  expect(card("hetzner").textContent).toContain("Not configured");
  expect(card("hetzner").textContent).toContain("Set the operator configuration");
  expect(card("hetzner").querySelector("button, input")).toBeNull();
  expect(card("boat").querySelector("[data-panel=connect]")).not.toBeNull();
});

test("an empty catalogue has no cloud controls and keeps network settings visible", async () => {
  const { root, card } = await mount(none(), undefined, { ids: [] });
  expect(root.textContent).toContain("No VM provider plugins are available.");
  expect(root.querySelector('[data-vm-provider="boat"]')).toBeNull();
  expect(card("tailscale").querySelector("[data-panel=connect]")).not.toBeNull();
});

async function saveConfiguration(form: HTMLFormElement) {
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
}

test("Boat and exe.dev use one form and save endpoint for settings with distinct scopes", async () => {
  const { calls, card, click } = await mount(none());
  await click("#runner-vm-configure-boat");
  const boatForm = card("boat").querySelector<HTMLFormElement>("[data-vm-config]")!;
  const snapshot = boatForm.querySelector<HTMLInputElement>('input[name="snapshot"]')!;
  expect(snapshot.value).toBe("initial-image");
  expect(boatForm.textContent).toContain("apply to this workspace");
  snapshot.value = " paws-base ";
  await saveConfiguration(boatForm);
  expect(calls[0]).toEqual([
    "PUT",
    "/api/settings/vm-providers",
    { provider: "boat", configuration: { snapshot: "paws-base" } },
  ]);
  await click("#runner-vm-configure-boat");
  expect(card("boat").querySelector<HTMLInputElement>('input[name="snapshot"]')?.value).toBe(
    "paws-base",
  );
  await click("[data-cancel]");
  expect(card("boat").querySelector("[data-vm-config]")).toBeNull();
  await click("#runner-vm-configure-exe-dev");
  const exeForm = card("exe-dev").querySelector<HTMLFormElement>("[data-vm-config]")!;
  expect(exeForm.textContent).toContain("apply to all workspaces");
  const image = exeForm.querySelector<HTMLInputElement>('input[name="exeDevImage"]')!;
  expect(image.checked).toBe(false);
  image.checked = true;
  await saveConfiguration(exeForm);
  expect(calls[1]).toEqual([
    "PUT",
    "/api/settings/vm-providers",
    { provider: "exe-dev", configuration: { exeDevImage: true, exeDevStandalone: false } },
  ]);
  await click("#runner-vm-configure-exe-dev");
  expect(
    card("exe-dev").querySelector<HTMLInputElement>('input[name="exeDevImage"]')?.checked,
  ).toBe(true);
});

test("an operator saves a plugin credential once; denied configuration stays read-only", async () => {
  const profile = {
    scope: "installation" as const,
    canEdit: true,
    restartRequired: true,
    fields: [{ id: "apiToken", label: "Cloud API token", type: "password" as const }],
    values: { apiToken: "must-never-render" },
  };
  const plugin = {
    id: "hetzner",
    label: "Hetzner Cloud",
    canPlace: false,
    status: { set: false, check: null },
    configuration: profile,
  };
  const { root, calls, card, click } = await mount(none(), undefined, { extra: [plugin] });
  await click("#runner-vm-configure-hetzner");
  const form = card("hetzner").querySelector<HTMLFormElement>("[data-vm-config]")!;
  const input = form.querySelector<HTMLInputElement>('input[name="apiToken"]')!;
  expect(form.textContent).toContain("all workspaces");
  expect(input.value).toBe("");
  expect(root.innerHTML).not.toContain("must-never-render");
  await saveConfiguration(form);
  expect(calls).toHaveLength(0);
  const retry = card("hetzner").querySelector<HTMLFormElement>("[data-vm-config]")!;
  retry.querySelector<HTMLInputElement>('input[name="apiToken"]')!.value = " synthetic-token ";
  await saveConfiguration(retry);
  expect(calls[0]).toEqual([
    "PUT",
    "/api/settings/vm-providers",
    { provider: "hetzner", configuration: { apiToken: "synthetic-token" } },
  ]);
  expect(root.textContent).toContain("Restart Paws to apply them");
  expect(root.innerHTML).not.toContain("synthetic-token");
  const denied = await mount(none(), undefined, {
    extra: [{ ...plugin, configuration: { ...profile, canEdit: false } }],
  });
  expect(denied.card("hetzner").textContent).toContain("Installation settings are read-only");
  expect(denied.card("hetzner").querySelector("button, input")).toBeNull();
});

test("a failed VM says why and stays listed after its key is removed", async () => {
  const status = none();
  status.boat = {
    set: true,
    off: false,
    vms: [{ vmName: "vm-9", runnerId: null, step: "failed", failure: "boat ran out of quota" }],
    check: check("rejected"),
  };
  const { card, badge, click } = await mount(status);
  expect(card("boat").querySelector("li")?.textContent).toBe("vm-9 failed: boat ran out of quota");
  expect(card("boat").querySelector('[role="alert"]')).not.toBeNull();
  await click("#runner-vm-details-boat");
  await click('[data-clear="boat"]');
  expect(badge("boat")).toBe("Not connected");
  expect(card("boat").textContent).toContain("vm-9");
  expect(card("boat").querySelector("[data-panel=connect]")?.textContent).toBe("Connect");
  expect(card("boat").querySelector("[data-provider-on]")).toBeNull();
});

test("a new registered provider can declare settings without dashboard changes", async () => {
  const { calls, card, click } = await mount(none(), undefined, {
    extra: [
      {
        id: "arbitrary-canary",
        label: "Canary Cloud",
        status: { set: false, check: null },
        configuration: {
          scope: "workspace",
          canEdit: true,
          restartRequired: false,
          fields: [
            { id: "region", label: "Default region", type: "text", required: true },
            { id: "managedNetwork", label: "Use managed network", type: "boolean" },
            {
              id: "profile",
              label: "Approved profile",
              type: "text",
              required: true,
              choices: [
                { value: "ubuntu-low", label: "Ubuntu · Low capacity" },
                { value: "ubuntu-high", label: "Ubuntu · High capacity" },
              ],
            },
          ],
          values: { region: "local-1", managedNetwork: false, profile: "ubuntu-low" },
        },
      },
    ],
  });
  await click("#runner-vm-configure-arbitrary-canary");
  const form = card("arbitrary-canary").querySelector<HTMLFormElement>("[data-vm-config]")!;
  const region = form.querySelector<HTMLInputElement>('[name="region"]')!;
  expect(region.value).toBe("local-1");
  expect(region.required).toBe(true);
  region.value = "local-2";
  form.querySelector<HTMLInputElement>('[name="managedNetwork"]')!.checked = true;
  const profile = form.querySelector<HTMLSelectElement>('select[name="profile"]')!;
  expect(profile.value).toBe("ubuntu-low");
  expect(profile.options[2]?.textContent).toBe("Ubuntu · High capacity");
  profile.value = "ubuntu-high";
  await saveConfiguration(form);
  expect(calls[0]).toEqual([
    "PUT",
    "/api/settings/vm-providers",
    {
      provider: "arbitrary-canary",
      configuration: { region: "local-2", managedNetwork: true, profile: "ubuntu-high" },
    },
  ]);
  await click("#runner-vm-configure-arbitrary-canary");
  expect(card("arbitrary-canary").querySelector<HTMLInputElement>('[name="region"]')?.value).toBe(
    "local-2",
  );
  expect(
    card("arbitrary-canary").querySelector<HTMLSelectElement>('select[name="profile"]')?.value,
  ).toBe("ubuntu-high");
});

test("an uninstalled provider keeps cleanup details and only permits removing saved settings", async () => {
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
          vms: [{ vmName: "machine", providerVmId: "srv-<12>", runnerId: null, step: "ready" }],
        },
        configuration: {
          scope: "workspace",
          canEdit: true,
          restartRequired: false,
          fields: [{ id: "snapshot", label: "Snapshot", type: "text" }],
          values: { snapshot: "nightly" },
        },
      },
    ],
  });
  const row = () => card("orphan");
  expect(row().textContent).toContain("Plugin not installed");
  expect(row().textContent).toContain("srv-<12>");
  expect(row().textContent).toContain("nightly");
  expect(row().querySelector("input,[data-panel],[data-check]")).toBeNull();
  await click('[data-clear-snapshot="orphan"]');
  expect(row().querySelector("[data-clear-snapshot]")).toBeNull();
  await click('[data-clear="harbor"]');
  expect(calls).toEqual([
    [
      "PUT",
      "/api/settings/vm-providers",
      { provider: "orphan", configuration: { snapshot: null } },
    ],
    ["DELETE", "/api/settings/runner-vm-keys?key=harbor", undefined],
  ]);
});

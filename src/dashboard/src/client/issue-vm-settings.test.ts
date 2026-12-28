import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createIssueVmSettings } from "./issue-vm-settings";
import {
  renderSettingsPage,
  setSettingsAdmin,
  settingsRedirect,
  shownSettingsPage,
} from "./settings-pages";
import { scrollToSettingsMatch } from "./settings-search";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { createVmTest } from "./vm-test";

const ENGINE = "http://127.0.0.1:8787";
const DEBUG_PATH = "/api/settings/issue-vm/debug";
const RUNNER = "01JRRNNER0000000000000000A";
const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "MutationObserver",
] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let calls: { method: string; path: string; body: unknown }[];
let limits: {
  perMember: number;
  workspaceMax: number;
  deleteAfterHours: number;
};
let grant: Record<string, unknown> | null;
let spend: Record<string, unknown>;
let host: Record<string, unknown>;
let failing: Set<string>;
let others: Record<string, unknown>[];
let failingDeletes: Record<string, unknown>[];
let vms: Record<string, unknown>[];
let providerKeySet: boolean;
let providers: Record<string, unknown>[] | null;
let network: Record<string, unknown> | undefined;
let debug: ((body: unknown) => Response | Promise<Response>) | null;

const member = () => ({
  userId: "user-2",
  name: "Robin",
  role: "member",
  inUse: { creating: 0, awake: 1, asleep: 0, total: 1 },
  limit: grant ? (grant.limit as number) : limits.perMember!,
  grant,
});

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/workspace/virtual-machines` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  calls = [];
  limits = { perMember: 2, workspaceMax: 10, deleteAfterHours: 1 };
  grant = null;
  debug = null;
  spend = {
    month: "2026-11",
    spentUsd: 40,
    monthlyLimitUsd: 50,
    catalog: {
      checkedAt: "2026-12-06",
      labels: { "acme-vm": "Acme VMs", harbor: "harbor", hetzner: "Hetzner Cloud" },
      sizes: {
        "acme-vm": [{ vcpus: 1, memoryGb: 2, diskGb: 25, hourlyUsd: 0.0525 }],
        harbor: [
          { vcpus: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018 },
          { vcpus: 4, memoryGb: 8, diskGb: 51, hourlyUsd: 0.036 },
        ],
      },
    },
  };
  failing = new Set();
  others = [];
  failingDeletes = [];
  vms = [];
  providerKeySet = true;
  providers = null;
  network = undefined;
  host = {
    runnerId: RUNNER,
    vmHost: true,
    settings: {
      vmVcpus: 2,
      vmMemoryGb: 4,
      vmDiskGb: 30,
      reserveVcpus: 4,
      reserveMemoryGb: 8,
      slotCap: null,
    },
    slots: { slots: 6, reason: "cpu" },
  };
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (failing.has(`${method} ${path}`))
      return Response.json({ error: "Paws is restarting." }, { status: 503 });
    if (path === DEBUG_PATH) {
      if (!debug) return new Response(null, { status: 404 });
      if (method === "GET") return Response.json({ enabled: true, tracker: "Example Tracker" });
      expect(new Headers(init?.headers).get("x-paws-csrf")).toBe("token-1");
      return debug(body);
    }
    if (path === "/api/settings/issue-vm") {
      if (method === "PUT") {
        if (body.workspaceMax > 500)
          return Response.json(
            { error: "issue_vm.workspace_max must be a whole number from 1 to 500" },
            { status: 400 },
          );
        limits = { ...limits, ...body };
      }
      return Response.json(limits);
    }
    if (path === "/api/settings/issue-vm/provider-order")
      return Response.json(method === "PUT" ? body : ["acme-vm", "harbor", "hetzner"]);
    if (path === "/api/settings/vm-providers") {
      const plugins = providers ?? [
        { id: "acme-vm", label: "Acme VMs", canPlace: true, status: { set: providerKeySet } },
        { id: "harbor", label: "harbor", canPlace: true, status: { set: providerKeySet } },
      ];
      if (method === "PUT" && body.direct) network = { ...network, settings: body };
      if (method === "PUT" && body.provider)
        providers = plugins.map((plugin) =>
          plugin.id === body.provider
            ? { ...plugin, status: { ...(plugin.status as object), off: body.off } }
            : plugin,
        );
      return Response.json({ plugins: providers ?? plugins, network });
    }
    if (path === "/api/settings/issue-vm/spend") {
      if (method === "PUT")
        spend = {
          ...spend,
          ...(body.monthlyLimitUsd === undefined ? {} : { monthlyLimitUsd: body.monthlyLimitUsd }),
          snapshots: { ...(spend.snapshots as object), ...body.snapshots },
        };
      return Response.json(spend);
    }
    if (path === "/api/settings/issue-vm/members")
      return Response.json({
        defaultLimit: limits.perMember,
        workspaceMax: limits.workspaceMax,
        deleteAfterHours: limits.deleteAfterHours,
        failingDeletes,
        members: [member(), ...others],
      });
    if (path === "/api/settings/issue-vm/grants") {
      if (body.limit > 50)
        return Response.json(
          { error: "limit must be a whole number from 1 to 50" },
          { status: 400 },
        );
      const created = { id: "grant1", ...body, endsAt: Date.parse(body.endsAt) };
      if (body.memberUserId === "user-2") grant = created;
      return Response.json({ grant: created }, { status: 201 });
    }
    if (path === "/api/settings/issue-vm/grants/grant1") {
      grant = null;
      return Response.json({});
    }
    if (path === "/api/runners/issue-vms") return Response.json({ vms });
    if (path === "/api/runners")
      return Response.json({ runners: [{ id: RUNNER, name: "goldbox" }] });
    if (path === `/api/runners/${RUNNER}/vm-host` && method === "PUT")
      host = {
        ...host,
        settings: body,
        slots: { slots: Math.floor(12 / body.vmVcpus), reason: "cpu" },
      };
    return Response.json(host);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const settle = async () => {
  for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  await settleReactWork();
};

async function mount(admin = true) {
  setSettingsAdmin(admin);
  window.document.body.innerHTML = `${renderSettingsPage(
    shownSettingsPage({ view: "workspace", page: "virtual-machines" })!,
  )}<div id="page-chrome"></div>`;
  const root = window.document.querySelector("#issue-vm-settings") as unknown as HTMLElement;
  createIssueVmSettings().mount(root, ENGINE);
  await settle();
  return root;
}

async function mountDebug(admin = true) {
  setSettingsAdmin(admin);
  window.document.body.innerHTML = renderSettingsPage("virtual-machines");
  const root = window.document.querySelector("#test-vm");
  createVmTest().mount(root as unknown as HTMLElement | null, ENGINE);
  await settle();
  return window.document.body as unknown as HTMLElement;
}

function type(root: HTMLElement, selector: string, value: string) {
  root.querySelector<HTMLInputElement>(selector)!.value = value;
}

async function submit(root: HTMLElement, selector: string) {
  root
    .querySelector(selector)!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
}

const change = (target: Element | null) =>
  target!.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
const press = async (root: HTMLElement, selector: string) => {
  root
    .querySelector(selector)!
    .dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  await settle();
};
const save = (root: HTMLElement) => submit(root, "#issue-vm-settings-form");
const feedback = () => window.document.querySelector("#issue-vm-feedback")?.textContent;
const puts = () => calls.filter((call) => call.method === "PUT");
const row = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll(".ds-setting")]
    .find((entry) => entry.querySelector("label, span, h3")?.textContent === label)
    ?.querySelector(".ds-controls")?.textContent;
const sections = (root: HTMLElement) =>
  [...root.querySelectorAll(".ds-settings-section")].map((heading) => heading.textContent);

test("an admin sees the mockup's groups in order, with the default beside each limit", async () => {
  const root = await mount();
  expect(sections(root)).toEqual([
    "Who may use them",
    "Cost",
    "Issue VMs in use",
    "Extra usage",
    "VM hosts",
    "Cloud providers",
  ]);
  const chosen = (id: string) =>
    root.querySelector<HTMLSelectElement>(`#issue-vm-${id}`)!.selectedOptions[0]?.textContent;
  expect(["perMember", "workspaceMax", "deleteAfterHours"].map(chosen)).toEqual([
    "2 at once",
    "10 at once",
    "Deleted after 1 hour",
  ]);
  expect(
    ["perMember", "workspaceMax", "deleteAfterHours", "spend-limit"].map(
      (id) => root.querySelector(`#issue-vm-${id}-default`)?.textContent,
    ),
  ).toEqual(["Default 2", "Default 10", "Default 1 hour", "Default 50"]);
  expect(root.querySelectorAll("details[open]").length).toBe(0);
  expect(window.document.querySelectorAll("#workspace-save #issue-vm-save")).toHaveLength(1);
  expect(window.document.querySelector("#settings-head-actions")?.textContent).toBe("");
});

test("one save sends only the settings that changed", async () => {
  const root = await mount();
  await save(root);
  expect(feedback()).toBe("Nothing to save.");
  expect(puts()).toEqual([]);
  type(root, "#issue-vm-perMember", "3");
  type(root, "#issue-vm-deleteAfterHours", "168");
  await save(root);
  expect(limits).toEqual({ perMember: 3, workspaceMax: 10, deleteAfterHours: 168 });
  expect(puts().map((call) => call.path)).toEqual(["/api/settings/issue-vm"]);
  expect(feedback()).toBe("Issue VM settings saved.");
  expect(
    root.querySelector('[aria-label="Issue VM limits per member"] tbody td:nth-child(3)')
      ?.textContent,
  ).toBe("3");
  type(root, "#issue-vm-spend-limit", "80");
  await save(root);
  expect(puts().slice(1)).toEqual([
    { method: "PUT", path: "/api/settings/issue-vm/spend", body: { monthlyLimitUsd: 80 } },
  ]);
  expect(root.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!.value).toBe("80.00");
  expect(root.textContent).toContain("$40.00 of $80.00");
});

test("a saved value outside the usual choices stays selectable", async () => {
  limits = { perMember: 2, workspaceMax: 137, deleteAfterHours: 100 };
  const root = await mount();
  expect(root.querySelector<HTMLSelectElement>("#issue-vm-workspaceMax")!.value).toBe("137");
  expect(
    root.querySelector<HTMLSelectElement>("#issue-vm-deleteAfterHours")!.selectedOptions[0]
      ?.textContent,
  ).toBe("Deleted after 100 hours");
});

test("Discard puts every saved field back", async () => {
  const root = await mount();
  type(root, "#issue-vm-perMember", "7");
  type(root, "#issue-vm-spend-limit", "9");
  type(root, `#vm-host-${RUNNER}-vmVcpus`, "8");
  root
    .querySelector("#issue-vm-settings-form")!
    .dispatchEvent(new window.Event("reset", { bubbles: true, cancelable: true }) as never);
  await settle();
  expect(root.querySelector<HTMLSelectElement>("#issue-vm-perMember")!.value).toBe("2");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!.value).toBe("50.00");
  expect(root.querySelector<HTMLInputElement>(`#vm-host-${RUNNER}-vmVcpus`)!.value).toBe("2");
  await save(root);
  expect(puts()).toEqual([]);
});

test("a refused save keeps the edit and says what was already saved", async () => {
  const root = await mount();
  failing.add("PUT /api/settings/issue-vm/spend");
  type(root, "#issue-vm-perMember", "3");
  type(root, "#issue-vm-spend-limit", "80");
  await save(root);
  const alert = window.document.querySelector('#issue-vm-feedback [role="alert"]');
  expect(alert?.textContent).toBe("Limits saved. Paws is restarting.");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!.value).toBe("80");
  failing.clear();
  await save(root);
  expect(puts().map((call) => call.path.split("/").at(-1))).toEqual(["issue-vm", "spend", "spend"]);
  expect(feedback()).toBe("Issue VM settings saved.");
});

test("an unreadable or blank monthly limit does not send a PUT", async () => {
  const root = await mount();
  type(root, "#issue-vm-spend-limit", "");
  await save(root);
  expect(feedback()).toBe("Enter the monthly limit in US dollars.");
  expect(puts()).toEqual([]);
});

test("an issue VM Paws could not delete shows its failure, and none shows no section", async () => {
  expect((await mount()).querySelector("[data-vm-delete-failing]")).toBeNull();
  failingDeletes = [
    { id: "01KVM", itemId: "PAS-9", memberUserId: "user-2", failure: "The VM host refused" },
  ];
  const root = await mount(false);
  const failed = root.querySelector('[data-vm-delete-failing="01KVM"]');
  expect(failed?.textContent).toBe("01KVM for PAS-9 (Robin): The VM host refused");
  expect(failed?.closest('[role="alert"]')?.textContent).toContain("keeps retrying");
});

test("Issue VMs in use lists each VM with its state, place, size and age", async () => {
  const now = Date.now();
  const vm = {
    provider: "harbor",
    memberName: "Robin",
    hostRunnerName: null,
    failure: null,
    spec: { vcpus: 2, memoryGb: 4 },
  };
  vms = [
    {
      ...vm,
      state: "awake",
      identifier: "ACME-1",
      title: "Add <b>export</b>",
      hostRunnerName: "goldbox",
      stateSince: now - 40 * 60_000,
    },
    { ...vm, state: "asleep", identifier: "ACME-2", title: "Two", stateSince: now - 6 * 3_600_000 },
    {
      ...vm,
      state: "failed",
      identifier: "ACME-3",
      title: "Three",
      spec: null,
      failure: "No capacity\ntrace",
      stateSince: now - 3 * 86_400_000,
    },
  ];
  const root = await mount();
  const table = root.querySelector('[aria-label="Live and recent issue VMs"]')!;
  expect(
    [...table.querySelectorAll("tbody tr")].map((line) => [
      line.querySelector("svg")!.getAttribute("aria-label"),
      ...[...line.querySelectorAll("td")].slice(1).map((cell) => cell.textContent),
    ]),
  ).toEqual([
    ["Running", "ACME-1", "Add <b>export</b>", "goldbox", "2 vCPU / 4 GB", "40m"],
    ["Asleep", "ACME-2", "Two", "harbor", "2 vCPU / 4 GB", "6h"],
    ["Failed", "ACME-3", "ThreeNo capacity", "harbor", "Not known", "3d"],
  ]);
  expect(table.querySelector("a")?.getAttribute("href")).toEndWith("/issues/ACME-1");
  vms = [];
  expect(row(await mount(), "Live and recent")).toBe("No issue VMs right now.");
});

test("an unknown spend does not show an empty usage bar or a zero balance", async () => {
  spend = { ...spend, spentUsd: null };
  for (const admin of [true, false]) {
    const root = await mount(admin);
    expect(root.querySelector("[data-spend-unknown]")?.textContent).toContain("on hold");
    expect(root.textContent).not.toContain("$0.00 of");
  }
});

test("an unavailable provider keeps a recovery path in the issue VM table", async () => {
  vms = [
    {
      provider: "harbor",
      providerLabel: "Harbor Cloud",
      installed: false,
      providerVmId: "box-17",
      state: "awake",
      phase: "ready",
      identifier: "ACME-5",
      title: "Search",
      stateSince: Date.now(),
      failure: null,
      memberName: "Sam",
      spec: null,
    },
  ];
  const root = await mount();
  const table = root.querySelector('[aria-label="Live and recent issue VMs"]')!;
  expect(table.textContent).toContain("Harbor Cloud");
  expect(table.textContent).toContain("box-17");
  expect(table.querySelector("svg")?.getAttribute("aria-label")).toBe("Plugin not installed");
});

test("an admin adds and revokes a grant", async () => {
  const root = await mount();
  type(root, "#issue-vm-grant-limit", "5");
  type(root, "#issue-vm-grant-ends", "2099-01-31");
  await submit(root, "[data-grant]");
  expect(calls.find((call) => call.method === "POST")?.body).toEqual({
    memberUserId: "user-2",
    limit: 5,
    endsAt: "2099-01-31T23:59:59Z",
  });
  expect(root.querySelector('[data-grant-row="grant1"] span')?.textContent).toBe(
    "Robin: 5 until 2099-01-31",
  );
  expect(root.querySelector("#issue-vm-grant-member")).toBeNull();
  await press(root, "[data-revoke]");
  expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  expect(root.textContent).toContain("Grant revoked.");
  expect(root.querySelector("[data-revoke]")).toBeNull();
});

test("without a grant, Extra usage names the member using the most", async () => {
  const root = await mount();
  expect(row(root, "Grants")).toStartWith(
    "No grants. Every member has the default limit. Robin is using 1 of 2.",
  );
  expect(root.querySelector("#issue-vm-members .ds-fold-value")?.textContent).toBe("1 member");
});

test("an admin changes a host's VM size and sees the new slots", async () => {
  const root = await mount();
  const slots = () => root.querySelector(`[data-slots="${RUNNER}"]`)?.textContent;
  expect(slots()).toBe("6 slots, limited by vCPU · each VM 2 vCPU / 4 GB / 30 GB disk");
  const size = () => root.querySelector<HTMLSelectElement>(`#vm-host-size-${RUNNER}`)!;
  expect(size().selectedOptions[0]?.textContent).toBe("2 vCPU / 4 GB / 30 GB disk");
  size().value = "4/8/60";
  change(size());
  await save(root);
  expect(puts().map((call) => call.body)).toEqual([
    { vmVcpus: 4, vmMemoryGb: 8, vmDiskGb: 60, reserveVcpus: 4, reserveMemoryGb: 8 },
  ]);
  expect(slots()).toBe("3 slots, limited by vCPU · each VM 4 vCPU / 8 GB / 60 GB disk");
});

test("a host size typed by hand shows as a custom size and is checked before it is sent", async () => {
  const root = await mount();
  const vcpus = `#vm-host-${RUNNER}-vmVcpus`;
  type(root, vcpus, "3");
  root.querySelector(vcpus)!.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  expect(root.querySelector<HTMLSelectElement>(`#vm-host-size-${RUNNER}`)!.value).toBe("custom");
  type(root, vcpus, "99");
  await save(root);
  expect(feedback()).toBe("CPUs per VM on goldbox must be a whole number from 1 to 32.");
  expect(puts()).toEqual([]);
});

test("a revoked runner is neither listed as a VM host nor offered as a new one", async () => {
  const listing = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input)).pathname === "/api/runners"
      ? Response.json({ runners: [{ id: RUNNER, name: "goldbox", status: "revoked" }] })
      : listing(input, init)) as typeof fetch;
  const root = await mount();
  expect(root.querySelector("[data-host-size]")).toBeNull();
  expect(root.querySelector("#vm-host-add")).toBeNull();
  expect(root.textContent).not.toContain("goldbox");
});

test("Host issue VMs on this runner lists only the viewer's own runners", async () => {
  const listing = globalThis.fetch;
  const THEIRS = "01JTHEIRS00000000000000000";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/auth/session") return Response.json({ userId: "me", role: "admin" });
    if (path === "/api/runners")
      return Response.json({
        runners: [
          { id: RUNNER, name: "goldbox", ownerUserId: "me" },
          { id: THEIRS, name: "dana-box", ownerUserId: "dana" },
        ],
      });
    if (path.endsWith("/vm-host") && init?.method === "PUT") {
      calls.push({ method: "PUT", path, body: JSON.parse(String(init.body)) });
      return Response.json(host);
    }
    if (path.endsWith("/vm-host"))
      return Response.json({ ...host, runnerId: path.split("/")[3], vmHost: false });
    return listing(input, init);
  }) as typeof fetch;
  const root = await mount();
  expect(
    [...root.querySelectorAll<HTMLOptionElement>("#vm-host-add option")].map((option) => [
      option.value,
      option.textContent,
    ]),
  ).toEqual([[RUNNER, "goldbox"]]);
  await submit(root, "[data-add-host]");
  expect(puts()).toEqual([{ method: "PUT", path: `/api/runners/${RUNNER}/vm-host`, body: {} }]);
  expect(root.querySelector(`[data-slots="${RUNNER}"]`)).not.toBeNull();
});

test("a member sees values, their own grant and VMs, and nothing to change", async () => {
  grant = { id: "grant1", memberUserId: "user-2", limit: 4, endsAt: Date.parse("2099-02-01") };
  spend = { ...spend, prices: { "acme-vm": 0.0525, harbor: 0.036 } };
  const root = await mount(false);
  expect(sections(root)).toEqual([
    "Who may use them",
    "Cost",
    "Your issue VMs",
    "Cloud providers",
    "VM sizes",
  ]);
  expect(row(root, "Each member")).toBe("2 at once");
  expect(row(root, "Whole workspace")).toBe("10 at once");
  expect(row(root, "Sleeping VMs")).toBe("Deleted after 1 hour");
  expect(row(root, "Your grant")).toBe("4 at once until 2099-02-01");
  expect(row(root, "Workspace defaults")).toBe(
    "Acme VMs 1 vCPU / 2 GB / 25 GB disk$0.0525/hrharbor 4 vCPU / 8 GB / 51 GB disk$0.036/hr",
  );
  expect(root.textContent).toContain("Members only see their own issue VMs.");
  expect(window.document.querySelector("#settings-head-actions")?.textContent).toBe("View only");
  expect(window.document.querySelector(".settings-lede")?.textContent).toContain(
    "A workspace admin sets who may use them",
  );
  expect(root.querySelectorAll("input, select, button, form").length).toBe(0);
  expect(window.document.querySelector("#issue-vm-save")).toBeNull();
  expect(calls.every((call) => call.method === "GET")).toBe(true);
  expect(calls.map((call) => call.path).toSorted()).toEqual([
    "/api/runners/issue-vms",
    "/api/settings/issue-vm/members",
    "/api/settings/issue-vm/provider-order",
    "/api/settings/issue-vm/spend",
  ]);
});

test("Cost shows the month against the limit, the usual prices and every size", async () => {
  spend = { ...spend, prices: { "acme-vm": 0.0525, harbor: 0.036 } };
  const root = await mount();
  expect(row(root, "This month")).toBe("November 2026$40.00 of $50.00");
  expect(root.querySelector(".settings-usage-fill")?.getAttribute("width")).toBe("80.00");
  expect(row(root, "Hourly prices")).toBe("Acme VMs$0.0525/hrharbor$0.036/hr");
  const prices = root.querySelector("#issue-vm-prices")!;
  expect(prices.querySelector(".ds-fold-value")?.textContent).toBe("3 sizes, checked 2026-12-06");
  const rows = (provider: string) =>
    [...prices.querySelectorAll(`[data-price="${provider}"]`)].map((line) =>
      [...line.querySelectorAll("td")].map((cell) => cell.textContent),
    );
  expect(rows("acme-vm")).toEqual([["Acme VMs", "1", "2 GB", "25 GB", "$0.0525"]]);
  expect(rows("harbor")).toEqual([
    ["harbor", "2", "4 GB", "51 GB", "$0.018"],
    ["harbor", "4", "8 GB", "51 GB", "$0.036"],
  ]);
});

test("Cost names a provider that can start a VM but lists no sizes", async () => {
  const catalog = spend.catalog as { labels: object; sizes: object };
  spend = { ...spend, catalog: { ...catalog, sizes: { ...catalog.sizes, harbor: [] } } };
  const root = await mount();
  expect(row(root, "harbor")).toBe("Sizes not listed");
  expect(root.querySelectorAll("[data-no-sizes]")).toHaveLength(1);
  expect(root.querySelector('[data-price="acme-vm"]')).not.toBeNull();
  expect(root.querySelector('[data-price="harbor"]')).toBeNull();
  spend = { ...spend, prices: { harbor: 0.036 }, catalog: { ...catalog, sizes: {} } };
  const unlisted = await mount();
  expect(row(unlisted, "Hourly prices")).toBe("harbor$0.036/hr");
  expect(unlisted.querySelectorAll("[data-no-sizes]")).toHaveLength(2);
  expect(unlisted.querySelector("#issue-vm-prices")).toBeNull();
  providerKeySet = false;
  expect((await mount()).querySelector("[data-no-sizes]")).toBeNull();
});

test("Cost keeps the prices when no VM provider plugin can start a VM", async () => {
  providerKeySet = false;
  const root = await mount();
  expect(root.querySelector("[data-spend-unavailable]")?.textContent).toBe(
    "No VM provider plugin is enabled for new cloud issue VMs.",
  );
  expect(root.querySelector('[data-price="harbor"]')).not.toBeNull();
});

test("a spent budget stays visible to admins and members", async () => {
  spend = { ...spend, spentUsd: 50 };
  for (const admin of [true, false])
    expect((await mount(admin)).querySelector("[data-spend-exhausted]")?.textContent).toContain(
      "monthly limit is reached",
    );
});

test("a member refused the spend sees the rest of the page and no error", async () => {
  failing.add("GET /api/settings/issue-vm/spend");
  const root = await mount(false);
  expect(sections(root)).toEqual(["Who may use them", "Your issue VMs", "Cloud providers"]);
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

test("each failed read says so in its own group", async () => {
  for (const path of ["issue-vm", "issue-vm/spend", "issue-vm/members", "vm-providers"])
    failing.add(`GET /api/settings/${path}`);
  failing.add("GET /api/runners/issue-vms");
  failing.add("GET /api/runners");
  const root = await mount();
  expect(
    [...root.querySelectorAll('[role="alert"]')].map((alert) => alert.getAttribute("data-note")),
  ).toEqual(["limits", "spend", "vms", "grants", "hosts", "plugins"]);
  expect(window.document.querySelector("#issue-vm-save")).toBeNull();
});

test("a failed member reload after a grant shows an error, not success", async () => {
  const root = await mount();
  failing.add("GET /api/settings/issue-vm/members");
  type(root, "#issue-vm-grant-limit", "5");
  type(root, "#issue-vm-grant-ends", "2099-01-31");
  await submit(root, "[data-grant]");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(
    "Grant added. The member list could not be reloaded: Paws is restarting.",
  );
});

test("a runner whose VM host lookup failed is not offered as a new host", async () => {
  failing.add(`GET /api/runners/${RUNNER}/vm-host`);
  const root = await mount();
  expect(root.querySelector("#vm-host-add")).toBeNull();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Paws is restarting.");
});

test("members may open Virtual machines but not Merging", () => {
  setSettingsAdmin(false);
  expect(shownSettingsPage({ view: "workspace", page: "virtual-machines" })).toBe(
    "virtual-machines",
  );
  expect(shownSettingsPage({ view: "workspace", page: "merging" })).toBe("account");
  expect(settingsRedirect("/workspace/virtual-machines")).toBeNull();
  expect(settingsRedirect("/workspace/merging")).toBe("/settings/account");
  expect(renderSettingsPage("virtual-machines")).toContain('id="issue-vm-settings"');
});

test("a rejected grant keeps the chosen member, and a saved one clears the form", async () => {
  others = [{ ...member(), userId: "user-3", name: "Sam" }];
  const root = await mount();
  const select = () => root.querySelector<HTMLSelectElement>("#issue-vm-grant-member")!;
  select().value = "user-3";
  change(select());
  type(root, "#issue-vm-grant-limit", "99");
  type(root, "#issue-vm-grant-ends", "2099-01-31");
  await submit(root, "[data-grant]");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("from 1 to 50");
  expect(select().value).toBe("user-3");
  type(root, "#issue-vm-grant-limit", "5");
  await submit(root, "[data-grant]");
  const posts = calls.filter((call) => call.method === "POST");
  expect(posts.map((call) => (call.body as { memberUserId: string }).memberUserId)).toEqual([
    "user-3",
    "user-3",
  ]);
  expect(root.querySelector<HTMLInputElement>("#issue-vm-grant-limit")!.value).toBe("");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-grant-ends")!.value).toBe("");
});

test("Add grant keeps a draft through a save of the page, and cancels", async () => {
  const root = await mount();
  const add = () => root.querySelector<HTMLDetailsElement>("#issue-vm-grant-add")!;
  const limit = () => root.querySelector<HTMLInputElement>("#issue-vm-grant-limit")!;
  expect(add().querySelector("summary")?.textContent).toBe("Add grant");
  add().open = true;
  type(root, "#issue-vm-grant-limit", "70");
  type(root, "#issue-vm-perMember", "3");
  limit().focus();
  await save(root);
  expect(feedback()).toBe("Issue VM settings saved.");
  expect(calls.some((call) => call.method === "POST")).toBe(false);
  expect(add().open).toBe(true);
  expect(limit().value).toBe("70");
  expect(window.document.activeElement as unknown).toBe(limit());
  type(root, "#issue-vm-perMember", "4");
  await submit(root, "[data-grant]");
  expect(add().open).toBe(true);
  expect(root.querySelector<HTMLSelectElement>("#issue-vm-perMember")!.value).toBe("4");
  await press(root, "[data-grant-cancel]");
  expect(add().open).toBe(false);
  expect(limit().value).toBe("");
  expect(window.document.activeElement as unknown).toBe(add().querySelector("summary"));
});

test("a search for a collapsed grant field opens Add grant", async () => {
  const root = await mount();
  const rects = window.Element.prototype.getClientRects;
  window.Element.prototype.getClientRects = function (this: Element) {
    const closed = this.parentElement?.closest("details:not([open])");
    return (closed ? [] : [{}]) as unknown as ReturnType<typeof rects>;
  } as typeof rects;
  globalThis.requestAnimationFrame = ((done: () => void) => setTimeout(done, 0)) as never;
  try {
    scrollToSettingsMatch(root, `grant-search-${crypto.randomUUID()}`, "ends on");
    await settle();
    expect(root.querySelector<HTMLDetailsElement>("#issue-vm-grant-add")!.open).toBe(true);
  } finally {
    window.Element.prototype.getClientRects = rects;
    delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  }
});

test("admins can change placement order without editing provider configuration", async () => {
  const root = await mount();
  const cards = root.querySelector("#vm-sizes")!;
  expect(cards.querySelector('[data-vm-provider="harbor"] a')?.getAttribute("href")).toEndWith(
    "/workspace/plugins/vm-provider/harbor",
  );
  expect(cards.querySelector("select, input:not([type=checkbox])")).toBeNull();
  await press(root, '[aria-label="Move harbor up"]');
  expect(puts()).toEqual([
    {
      method: "PUT",
      path: "/api/settings/issue-vm/provider-order",
      body: ["harbor", "acme-vm", "hetzner"],
    },
  ]);
  expect(root.querySelector("ol li")?.textContent).toContain("1. harbor");
  expect(root.querySelector("[data-note=order]")?.textContent).toContain("moved to position 1");
  expect(cards.querySelector('[data-vm-provider="harbor"]')?.textContent).toBe(
    "On for new VMsMake new VMs hereharbor",
  );
  expect(calls.some(({ path }) => path.endsWith("/vm-sizes"))).toBe(false);
  const memberView = await mount(false);
  expect(memberView.querySelector("#vm-sizes")).toBeNull();
  expect(memberView.querySelector("ol li")?.textContent).toBe("1. Acme VMs");
  expect(memberView.querySelector("[data-move]")).toBeNull();
});

test("an admin turns a provider off and on, and sees why one can't be used", async () => {
  providers = [
    { id: "acme-vm", label: "Acme VMs", canPlace: true, status: { set: true } },
    {
      ...{ id: "harbor", label: "harbor", canPlace: true },
      status: { set: true, check: { state: "rejected", message: "harbor refused the key." } },
    },
    {
      ...{ id: "hetzner", label: "Hetzner Cloud", canPlace: false, managed: true },
      ...{ note: "Restart Paws to apply the settings.", status: { set: true, off: false } },
    },
    {
      ...{ id: "lagoon", label: "Lagoon", canPlace: false, installed: false },
      status: { set: true, off: false },
    },
  ];
  const root = await mount();
  const card = (id: string) => root.querySelector(`[data-vm-provider="${id}"]`)!;
  const toggle = (id: string) => root.querySelector<HTMLInputElement>(`[data-provider-on="${id}"]`);
  expect(card("harbor").querySelector('[role="alert"]')?.textContent).toBe(
    "harbor refused the key.",
  );
  expect(card("hetzner").textContent).toContain("Restart Paws to apply the settings.");
  expect(card("lagoon").closest(".ds-setting")?.textContent).toContain(
    "Its key and settings are kept.",
  );
  expect([toggle("hetzner"), toggle("lagoon")]).toEqual([null, null]);
  const turn = async (checked: boolean) => {
    toggle("acme-vm")!.checked = checked;
    change(toggle("acme-vm"));
    await settle();
  };
  await turn(false);
  expect(card("acme-vm").textContent).toContain("Off for new VMs");
  expect(card("acme-vm").textContent).toContain(
    "Paws still cleans up the VMs it already made here.",
  );
  expect(toggle("acme-vm")!.checked).toBe(false);
  await turn(true);
  expect(card("acme-vm").textContent).toContain("On for new VMs");
  expect(puts().map(({ body }) => body)).toEqual([
    { provider: "acme-vm", off: true },
    { provider: "acme-vm", off: false },
  ]);
  failing.add("PUT /api/settings/vm-providers");
  await turn(false);
  expect(toggle("acme-vm")!.checked).toBe(true);
  expect(card("acme-vm").querySelector('[role="alert"]')?.textContent).toContain(
    "Paws is restarting.",
  );
});

test("an admin chooses the network, its private networks and the preview host", async () => {
  network = {
    ...{ active: "example", choices: ["direct", "example"] },
    settings: { network: "direct", direct: { private: ["10.8.0.0/24"], preview_host: null } },
    check: { ok: true, detail: "Direct" },
    reach: { vm: "paws-vm-1", ok: true, at: 1 },
    ...{ setup: null, preview: null },
  };
  const root = await mount();
  expect(sections(root).at(-1)).toBe("Network");
  expect(row(root, "Network")).toContain("paws-vm-1 reached Paws");
  expect(root.querySelector('a[href$="/workspace/plugins/network/example"]')).not.toBeNull();
  type(root, "#issue-vm-network", "example");
  type(root, "#issue-vm-network-private", "10.8.0.0/24, *.wg.example");
  type(root, "#issue-vm-network-preview", " 10.8.0.12 ");
  await save(root);
  expect(puts()).toEqual([
    {
      method: "PUT",
      path: "/api/settings/vm-providers",
      body: {
        network: "example",
        direct: { private: ["10.8.0.0/24", "*.wg.example"], preview_host: "10.8.0.12" },
      },
    },
  ]);
  expect(feedback()).toBe("Issue VM settings saved. Restart Paws to apply the network.");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-network-preview")!.value).toBe(
    "10.8.0.12",
  );
});

test("the VM test is off when it isn't set up, and a member's page neither has nor asks for it", async () => {
  const root = await mountDebug();
  expect(root.querySelector("#issue-vm-debug")).toBeNull();
  expect(root.textContent).toContain("Not enabled for this workspace");
  const capabilityChecks = calls.filter((call) => call.path === DEBUG_PATH).length;
  debug = () => Response.json({});
  const memberRoot = await mountDebug(false);
  expect(memberRoot.querySelector("#issue-vm-settings")).not.toBeNull();
  expect(memberRoot.querySelector("#test-vm")).toBeNull();
  expect(calls.filter((call) => call.path === DEBUG_PATH)).toHaveLength(capabilityChecks);
});

test("an admin checks and refreshes the real test issue status without starting a VM", async () => {
  let delegated = false;
  debug = (body) => {
    expect(body).toEqual({ identifier: "TEST-123" });
    return Response.json({
      identifier: "TEST-123",
      url: "https://issues.example.test/TEST-123",
      tracker: "Example Tracker",
      delegated,
      ...(delegated
        ? {
            pawsUrl: "/dashboard/issues/TEST-123",
            sessionStartedAt: Date.UTC(2026, 11, 20, 21),
            phase: {
              phase: "connecting",
              provider: "hetzner",
              providerLabel: "Hetzner Cloud",
              since: Date.now(),
              detail: "Waiting for runner heartbeat",
            },
          }
        : {}),
    });
  };
  const root = await mountDebug();
  const panel = () => root.querySelector("#issue-vm-debug")!;
  type(root, "#issue-vm-test-identifier", "bad");
  await submit(root, "[data-vm-debug]");
  expect(panel().querySelector('[role="alert"]')?.textContent).toContain("TEST-123");
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  type(root, "#issue-vm-test-identifier", "test-123");
  await submit(root, "[data-vm-debug]");
  expect(panel().textContent).toContain("Not delegated to Paws");
  expect(panel().textContent).toContain("Refresh status");
  expect(panel().querySelector("a")?.getAttribute("href")).toBe(
    "https://issues.example.test/TEST-123",
  );
  delegated = true;
  await submit(root, "[data-vm-debug]");
  expect(panel().textContent).toContain("Connecting · Hetzner Cloud");
  expect(panel().textContent).toContain("Waiting for runner heartbeat");
  expect(panel().querySelector("time")?.getAttribute("datetime")).toBe("2026-12-20T21:00:00.000Z");
  expect(panel().textContent).toContain("does not prove a fresh install");
  expect(panel().querySelector('a[href="/dashboard/issues/TEST-123"]')).not.toBeNull();
  expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual([
    DEBUG_PATH,
    DEBUG_PATH,
  ]);
});

test("editing the identifier invalidates an older response and its links", async () => {
  const pending = Promise.withResolvers<Response>();
  debug = () => pending.promise;
  const root = await mountDebug();
  type(root, "#issue-vm-test-identifier", "TEST-123");
  await submit(root, "[data-vm-debug]");
  const input = root.querySelector<HTMLInputElement>("#issue-vm-test-identifier")!;
  input.value = "TEST-124";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  pending.resolve(
    Response.json({
      identifier: "TEST-123",
      url: "https://issues.example.test/TEST-123",
      tracker: "Example Tracker",
      delegated: true,
    }),
  );
  await settle();
  expect(root.querySelector("#issue-vm-debug")?.textContent).not.toContain(
    "Open in Example Tracker",
  );
  expect(root.querySelector<HTMLInputElement>("#issue-vm-test-identifier")?.value).toBe("TEST-124");
});

test("tracking errors and unsafe response links do not leave a misleading run link", async () => {
  debug = () =>
    Response.json({
      identifier: "TEST-123",
      url: "http://issues.example.test/TEST-123",
      tracker: "Example Tracker",
      pawsUrl: "//example.test/dashboard/issues/TEST-123",
      delegated: true,
    });
  const root = await mountDebug();
  const panel = () => root.querySelector("#issue-vm-debug")!;
  type(root, "#issue-vm-test-identifier", "TEST-123");
  await submit(root, "[data-vm-debug]");
  expect(panel().textContent).toContain("No issue VM has been reported yet.");
  expect(panel().querySelector("a")).toBeNull();
  debug = () => Response.json({ error: "The issue is out of scope." }, { status: 403 });
  await submit(root, "[data-vm-debug]");
  expect(panel().querySelector('[role="alert"]')?.textContent).toBe("The issue is out of scope.");
  expect(panel().textContent).not.toContain("Delegated to Paws");
});

test("a refused order change keeps the current order and other unsaved edits", async () => {
  const root = await mount();
  type(root, "#issue-vm-spend-limit", "41");
  failing.add("PUT /api/settings/issue-vm/provider-order");
  await press(root, '[aria-label="Move Acme VMs down"]');
  expect(root.querySelector("ol li")?.textContent).toContain("1. Acme VMs");
  expect(root.querySelector("[data-note=order]")?.textContent).toContain("Paws is restarting.");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!.value).toBe("41");
  expect(puts()).toHaveLength(1);
});

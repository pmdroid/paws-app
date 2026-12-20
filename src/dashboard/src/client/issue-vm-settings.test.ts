import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createDebugSettings } from "./debug-settings";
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
let providerKeySet: boolean;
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
  window = new Window({ url: `${ENGINE}/workspace/issue-vms` });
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
      sizes: {
        "exe-dev": [{ vcpus: 1, memoryGb: 2, diskGb: 25, hourlyUsd: 0.0525 }],
        boat: [
          { vcpus: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018 },
          { vcpus: 4, memoryGb: 8, diskGb: 51, hourlyUsd: 0.036 },
        ],
      },
    },
  };
  failing = new Set();
  others = [];
  failingDeletes = [];
  providerKeySet = true;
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
      if (method === "GET") return Response.json({ enabled: true });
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
    if (path === "/api/settings/vm-providers")
      return Response.json({
        plugins: [
          { id: "exe-dev", label: "exe.dev", canPlace: true, status: { set: providerKeySet } },
          { id: "boat", label: "boat", canPlace: true, status: { set: providerKeySet } },
        ],
      });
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
  window.document.body.innerHTML = renderSettingsPage(
    shownSettingsPage({ view: "workspace", page: "issue-vms" })!,
  );
  const root = window.document.querySelector("#issue-vm-settings") as unknown as HTMLElement;
  createIssueVmSettings().mount(root, ENGINE);
  await settle();
  return root;
}

async function mountDebug(admin = true) {
  setSettingsAdmin(admin);
  window.document.body.innerHTML = renderSettingsPage("debug");
  const root = window.document.querySelector<HTMLElement>("#debug-settings");
  createDebugSettings().mount(root as unknown as HTMLElement | null, ENGINE);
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

test("an admin saves each limit and sees an out-of-range value refused", async () => {
  const root = await mount();
  expect(root.querySelector<HTMLInputElement>("#issue-vm-perMember")!.value).toBe("2");
  expect(root.textContent).not.toContain("Runner image");
  expect(root.textContent).not.toContain("Standalone VMs");
  expect(root.textContent).toContain("1 to 500");
  type(root, "#issue-vm-perMember", "3");
  type(root, "#issue-vm-workspaceMax", "20");
  type(root, "#issue-vm-deleteAfterHours", "14");
  await submit(root, "[data-limits]");
  expect(limits).toEqual({ perMember: 3, workspaceMax: 20, deleteAfterHours: 14 });
  expect(root.textContent).toContain("Limits saved.");
  type(root, "#issue-vm-workspaceMax", "900");
  await submit(root, "[data-limits]");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("from 1 to 500");
});

test("an issue VM Paws could not delete shows its failure, and none shows no section", async () => {
  expect((await mount()).querySelector("[data-vm-delete-failing]")).toBeNull();
  failingDeletes = [
    { id: "01KVM", itemId: "PAS-9", memberUserId: "user-2", failure: "The VM host refused" },
  ];
  const root = await mount(false);
  const row = root.querySelector('[data-vm-delete-failing="01KVM"]');
  expect(row?.textContent).toBe("01KVM for PAS-9 (Robin): The VM host refused");
  expect(row?.closest('[role="alert"]')?.textContent).toContain("keeps retrying");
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
  expect(root.textContent).toContain("5 until 2099-01-31");
  expect(root.querySelector("#issue-vm-grant-member")).toBeNull();
  root
    .querySelector("[data-revoke]")!
    .dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  await settle();
  expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  expect(root.textContent).toContain("Grant revoked.");
  expect(root.querySelector("[data-revoke]")).toBeNull();
});

test("an admin changes a host's VM size and sees the new slots", async () => {
  const root = await mount();
  expect(root.querySelector(`[data-slots="${RUNNER}"]`)?.textContent).toBe(
    "6 slots, limited by vCPUs",
  );
  type(root, `#vm-host-${RUNNER}-vmVcpus`, "4");
  await submit(root, `[data-host="${RUNNER}"]`);
  expect(
    calls.find((call) => call.method === "PUT" && call.path.endsWith("vm-host"))?.body,
  ).toEqual({ vmVcpus: 4, vmMemoryGb: 4, vmDiskGb: 30, reserveVcpus: 4, reserveMemoryGb: 8 });
  expect(root.querySelector(`[data-slots="${RUNNER}"]`)?.textContent).toBe(
    "3 slots, limited by vCPUs",
  );
});

test("a revoked runner is neither listed as a VM host nor offered as a new one", async () => {
  const listing = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input)).pathname === "/api/runners"
      ? Response.json({ runners: [{ id: RUNNER, name: "goldbox", status: "revoked" }] })
      : listing(input, init)) as typeof fetch;
  const root = await mount();
  expect(root.querySelector(`[data-host="${RUNNER}"]`)).toBeNull();
  expect(root.querySelector("[data-add-host]")).toBeNull();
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
});

test("a member sees only their own limit and grant, read-only", async () => {
  grant = { id: "grant1", memberUserId: "user-2", limit: 4, endsAt: Date.parse("2099-02-01") };
  const root = await mount(false);
  expect(root.textContent).toContain("Robin");
  expect(root.textContent).toContain("4 until 2099-02-01");
  expect(root.querySelectorAll("input, select, button").length).toBe(0);
  expect(calls.every((call) => call.method === "GET")).toBe(true);
});

test("Cost shows each provider's catalog and only the monthly limit is editable", async () => {
  const root = await mount();
  const cost = root.querySelector("[data-spend]")!.closest("section")!;
  expect([...cost.querySelectorAll("input")].map((input) => input.name)).toEqual([
    "monthlyLimitUsd",
  ]);
  expect(cost.querySelector("time")?.textContent).toBe("2026-12-06");
  const rows = (provider: string) =>
    [...cost.querySelectorAll(`tbody[aria-label="${provider}"] tr`)]
      .slice(1)
      .map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
  expect(rows("exe.dev")).toEqual([["1", "2", "25", "$0.0525"]]);
  expect(rows("boat")).toEqual([
    ["2", "4", "51", "$0.018"],
    ["4", "8", "51", "$0.036"],
  ]);
  expect(rows("InstaBox")).toEqual([]);
});

test("an admin sees spend against the limit and saves only the monthly limit", async () => {
  const root = await mount();
  const bar = root.querySelector("progress")!;
  expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["40", "50"]);
  expect(bar.className).toContain("high");
  expect(root.textContent).toContain("$40.00 of $50.00 spent in 2026-11");
  type(root, "#issue-vm-spend-limit", "80");
  await submit(root, "[data-spend]");
  expect(calls.find((call) => call.path.endsWith("/spend") && call.method === "PUT")?.body).toEqual(
    { monthlyLimitUsd: 80 },
  );
  expect(root.textContent).toContain("Spend settings saved.");
  expect(root.textContent).toContain("$40.00 of $80.00");
  expect(root.querySelector('tbody[aria-label="exe.dev"] td')).not.toBeNull();
  type(root, "#issue-vm-spend-limit", "");
  await submit(root, "[data-spend]");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(
    "Enter the monthly limit in US dollars.",
  );
});

test("Cost shows the catalog even when there are no saved provider keys", async () => {
  providerKeySet = false;
  const root = await mount();
  expect(root.querySelector("[data-spend-unavailable]")?.textContent).toBe(
    "No VM provider plugin is enabled for new cloud issue VMs.",
  );
  expect(root.querySelector('tbody[aria-label="boat"] td')).not.toBeNull();
});

test("an unreadable monthly limit does not send a PUT", async () => {
  const root = await mount();
  const limit = root.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!;
  Object.defineProperty(limit, "validity", { value: { badInput: true } });
  await submit(root, "[data-spend]");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(
    "Enter the monthly limit in US dollars.",
  );
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
});

test("a member sees the spend and prices without a form", async () => {
  const root = await mount(false);
  expect(root.textContent).toContain("$40.00 of $50.00 spent in 2026-11");
  expect(root.querySelector('tbody[aria-label="boat"] td:last-child')?.textContent).toBe("$0.018");
  expect(root.querySelector("[data-spend]")).toBeNull();
  expect(root.querySelector("[data-snapshots]")).toBeNull();
});

test("a member refused the spend sees the rest of the page and no error", async () => {
  failing.add("GET /api/settings/issue-vm/spend");
  const root = await mount(false);
  expect(root.querySelector("progress")).toBeNull();
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(root.textContent).toContain("Robin");
});

test("saving the default limit refreshes an ungranted member's limit", async () => {
  const root = await mount();
  type(root, "#issue-vm-perMember", "4");
  await submit(root, "[data-limits]");
  expect(
    root.querySelector('[aria-label="Issue VM limits per member"] tbody td:nth-child(3)')
      ?.textContent,
  ).toBe("4");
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
  expect(root.querySelector("[data-add-host]")).toBeNull();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Paws is restarting.");
});

test("members may open Issue VMs but no other workspace page", () => {
  setSettingsAdmin(false);
  expect(shownSettingsPage({ view: "workspace", page: "issue-vms" })).toBe("issue-vms");
  expect(shownSettingsPage({ view: "workspace", page: "merging" })).toBe("account");
  expect(settingsRedirect("/workspace/issue-vms")).toBeNull();
  expect(settingsRedirect("/settings/issue-vms")).toBe("/workspace/issue-vms");
  expect(settingsRedirect("/workspace/merging")).toBe("/settings/account");
  expect(renderSettingsPage("issue-vms")).toContain('id="issue-vm-settings"');
});

test("a rejected grant keeps the chosen member, and a saved one clears the form", async () => {
  others = [{ ...member(), userId: "user-3", name: "Sam" }];
  const root = await mount();
  const select = () => root.querySelector<HTMLSelectElement>("#issue-vm-grant-member")!;
  select().value = "user-3";
  select().dispatchEvent(new window.Event("change", { bubbles: true }) as never);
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

test("Add grant opens after the members, keeps a draft through an unrelated save, and cancels", async () => {
  const root = await mount();
  const add = () => root.querySelector<HTMLDetailsElement>("#issue-vm-grant-add")!;
  const limit = () => root.querySelector<HTMLInputElement>("#issue-vm-grant-limit")!;
  expect(add().open).toBe(false);
  expect(add().previousElementSibling?.querySelector("table")).not.toBeNull();
  expect(add().querySelector("summary")?.textContent).toBe("Add grant");
  add().open = true;
  type(root, "#issue-vm-grant-limit", "70");
  limit().focus();
  await submit(root, "[data-limits]");
  expect(root.textContent).toContain("Limits saved.");
  expect(add().open).toBe(true);
  expect(limit().value).toBe("70");
  expect(window.document.activeElement as unknown).toBe(limit());
  await submit(root, "[data-grant]");
  expect(add().open).toBe(true);
  root
    .querySelector<HTMLElement>("[data-grant-cancel]")!
    .dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  await settle();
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

test("a blank limit is refused before it can reset the saved value", async () => {
  const root = await mount();
  type(root, "#issue-vm-workspaceMax", "");
  await submit(root, "[data-limits]");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(
    "Enter a whole number for each limit.",
  );
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
});

test("cloud provider controls are only on Runner VMs", async () => {
  const root = await mount();
  const providers = root.querySelector("#vm-sizes")!;
  expect(providers.querySelector("a")?.getAttribute("href")).toEndWith("/runner-vms");
  expect(providers.querySelector("select, input, button")).toBeNull();
  expect(calls.some(({ path }) => path.endsWith("/vm-sizes"))).toBe(false);
  const memberView = await mount(false);
  expect(memberView.querySelector("#vm-sizes")).toBeNull();
});

test("the old Member VMs page opens the VM sizes section", () => {
  for (const admin of [true, false]) {
    setSettingsAdmin(admin);
    expect(settingsRedirect("/workspace/member-vm")).toBe("/workspace/issue-vms#vm-sizes");
    expect(settingsRedirect("/settings/member-vm")).toBe("/workspace/issue-vms#vm-sizes");
  }
});

test("an admin sees limits, spend and grants as values before any editor opens", async () => {
  others = [{ ...member(), userId: "user-3", name: "Sam" }];
  const root = await mount();
  expect(root.querySelectorAll("details[open]").length).toBe(0);
  expect(root.querySelector(".kv")?.textContent).toBe(
    "Each member2 at onceWhole workspace10 at onceSleeping VMsDeleted after 1 hour",
  );
  expect(root.textContent).toContain("No grants. Every member has the default limit.");
  expect(root.querySelector("#issue-vm-members summary")?.textContent).toBe(
    "Usage and limits (2 members)",
  );
  const loose = [...root.querySelectorAll("input, select")].filter(
    (element) => !element.closest("details") && element.getAttribute("role") !== "switch",
  );
  expect(loose).toEqual([]);
  expect(root.querySelector(`[data-slots="${RUNNER}"]`)?.closest("details")).toBeNull();
  expect(root.querySelector("#vm-sizes")?.closest("details")).toBeNull();
});

test("an active grant leads the extra usage, and a spent budget stays visible", async () => {
  grant = { id: "grant1", memberUserId: "user-2", limit: 4, endsAt: Date.parse("2099-02-01") };
  spend = { ...spend, spentUsd: 50, snapshots: { boat: "paws-base" } };
  const root = await mount();
  expect(root.querySelector('[data-grant-row="grant1"]')?.textContent).toBe(
    "Robin: 4 until 2099-02-01Revoke",
  );
  expect(root.querySelector("#issue-vm-grant-add")).toBeNull();
  expect(root.querySelector("[data-spend-exhausted]")?.textContent).toContain(
    "monthly limit is reached",
  );
  const own = await mount(false);
  expect(own.querySelector("[data-spend-exhausted]")).not.toBeNull();
  expect(own.querySelector("details")).toBeNull();
});

test("Issue VMs never loads the Debug tool", async () => {
  debug = () => Response.json({});
  const root = await mount();
  expect(root.querySelector("#issue-vm-debug")).toBeNull();
  expect(calls.some((call) => call.path === DEBUG_PATH)).toBe(false);
});

test("debug capability is hidden when disabled and is not queried for a member", async () => {
  const root = await mountDebug();
  expect(root.querySelector("#issue-vm-debug")).toBeNull();
  expect(root.textContent).toContain("diagnostics are not enabled");
  const capabilityChecks = calls.filter((call) => call.path === DEBUG_PATH).length;
  debug = () => Response.json({});
  const memberRoot = await mountDebug(false);
  expect(memberRoot.querySelector("#debug-settings")).toBeNull();
  expect(settingsRedirect("/workspace/debug")).toBe("/settings/account");
  expect(calls.filter((call) => call.path === DEBUG_PATH)).toHaveLength(capabilityChecks);
});

test("an admin checks and refreshes the real test issue status without starting a VM", async () => {
  let delegated = false;
  debug = (body) => {
    expect(body).toEqual({ identifier: "TEST-123" });
    return Response.json({
      identifier: "TEST-123",
      linearUrl: "https://linear.app/example/issue/TEST-123",
      delegated,
      ...(delegated
        ? {
            pawsUrl: "/dashboard/issues/TEST-123",
            sessionStartedAt: Date.UTC(2026, 11, 20, 21),
            phase: {
              phase: "connecting",
              provider: "hetzner",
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
    "https://linear.app/example/issue/TEST-123",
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
      linearUrl: "https://linear.app/example/issue/TEST-123",
      delegated: true,
    }),
  );
  await settle();
  expect(root.querySelector("#issue-vm-debug")?.textContent).not.toContain("Open in Linear");
  expect(root.querySelector<HTMLInputElement>("#issue-vm-test-identifier")?.value).toBe("TEST-124");
});

test("tracking errors and unsafe response links do not leave a misleading run link", async () => {
  debug = () =>
    Response.json({
      identifier: "TEST-123",
      linearUrl: "https://linear.app.example.test/issue/TEST-123",
      pawsUrl: "//example.test/dashboard/issues/TEST-123",
      delegated: true,
    });
  const root = await mountDebug();
  const panel = () => root.querySelector("#issue-vm-debug")!;
  type(root, "#issue-vm-test-identifier", "TEST-123");
  await submit(root, "[data-vm-debug]");
  expect(panel().textContent).toContain("No Issue VM lifecycle has been reported yet.");
  expect(panel().querySelector("a")).toBeNull();
  debug = () => Response.json({ error: "The issue is out of scope." }, { status: 403 });
  await submit(root, "[data-vm-debug]");
  expect(panel().querySelector('[role="alert"]')?.textContent).toBe("The issue is out of scope.");
  expect(panel().textContent).not.toContain("Delegated to Paws.");
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { createRunners, type MemberVm, type Runner } from "./runners";
import { unmountReactRoots } from "./react-roots";
import type { IssueVmRow } from "./issue-vms";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "window",
  "navigator",
  "location",
  "Node",
  "Element",
  "Event",
  "MouseEvent",
  "document",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLDialogElement",
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "FormData",
  "CSS",
] as const;
const ORIGIN = "http://127.0.0.1:8787";
const RUNNER = "01JRUNNER0000000000000000A";
const saved = new Map<string, unknown>();
let window: Window;
let requests: { url: string; init: RequestInit | undefined }[];

const runner: Runner = {
  id: RUNNER,
  name: "build-box",
  ownerUserId: "owner",
  status: "active",
  metrics: null,
  os: null,
  version: "1.2.0",
  idle: true,
  agents: [{ agent: "claude", state: "needs-sign-in" }],
  codingAgents: [
    { agent: "claude", current: "2.0.0", pending: null, reportedAt: 1 },
    { agent: "codex", current: "0.9.0", pending: null, reportedAt: 1 },
  ],
};

beforeEach(() => {
  window = new Window({ url: `${ORIGIN}/dashboard/runners/${RUNNER}` });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    requests.push({ url: path, init });
    if (path === "/api/runners") return Response.json({ runners: [runner], serverVersion: null });
    if (path === "/api/auth/session") return Response.json({ userId: "owner", role: "member" });
    if (path === `/api/runners/${RUNNER}/policy`) return Response.json({ ownerUserId: "owner" });
    if (path === "/api/runners/usage") return Response.json({ usage: [] });
    if (path === "/api/runners/agent-accounts")
      return Response.json({ accounts: [{ agent: "claude", credential: {}, usage: null }] });
    if (path === "/api/runners/vm") return Response.json({ available: false });
    if (path === "/api/workspaces/members")
      return Response.json({ members: [{ id: "owner", name: "Owner" }] });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function asAdmin() {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/auth/session") return Response.json({ userId: "owner", role: "admin" });
    if (path === "/api/workspaces/repositories") return Response.json({ repositories: [] });
    return fallback(url as string, init);
  }) as unknown as typeof fetch;
}

test("the Agents block lists agents and versions without sign-in or usage", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", RUNNER);
  await settle();
  const block = root.querySelector(`section[aria-labelledby="runner-${RUNNER}-agents"]`)!;
  expect(block).not.toBeNull();
  const rows = [...block.querySelectorAll<HTMLElement>("li[data-coding-agent]")].map((row) => [
    row.querySelector("b")!.textContent,
    row.querySelector(".mono")!.textContent,
  ]);
  expect(rows).toEqual([
    ["Claude", "2.0.0"],
    ["Codex", "0.9.0"],
  ]);
  expect(block.querySelector("table, th, input[type=checkbox]")).toBeNull();
  const list = block.querySelector("ul")!.textContent;
  for (const text of ["Sign-in", "Signed", "Usage", "Extra usage", "Sign in first"])
    expect(list).not.toContain(text);
  const accounts = block.querySelector("a[data-runner-accounts]")!;
  expect(accounts.textContent).toBe("Your agent accounts");
  expect(accounts.getAttribute("href")).toBe("/dashboard/settings/agent-accounts");
  expect(root.querySelector("input[data-runner-extra-usage]")).toBeNull();
  expect(requests.some((request) => request.url.endsWith("/extra-usage"))).toBe(false);
  expect(root.querySelector("input[data-runner-sharing]")).toBeNull();
  expect(root.textContent).not.toContain("Share this runner");
  expect(requests.some((request) => String(request.init?.body ?? "").includes("sharing"))).toBe(
    false,
  );
});

test("Packages shows repository requests and install states without editing", async () => {
  asAdmin();
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/vm-hosts") return Response.json({ hosts: [] });
    if (path !== "/api/settings/runner-packages") return fallback(url as string, init);
    requests.push({ url: path, init });
    return Response.json({
      runnerId: RUNNER,
      packages: ["manual-only"],
      requested: [
        { name: "git", repositories: ["acme/app"] },
        { name: "libpq-dev", repositories: ["acme/app"] },
        { name: "jq", repositories: ["acme/app", "acme/tools"] },
      ],
      states: [
        { name: "git", state: "installed", version: "2.43", error: null },
        { name: "libpq-dev", state: "failed", version: null, error: "Unavailable" },
      ],
      errors: [],
    });
  }) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", RUNNER);
  const section = await waitFor(() =>
    root.querySelector(`section[aria-labelledby="runner-${RUNNER}-packages"]`),
  );
  if (!section) throw new Error("Packages section was not rendered");
  expect(section.querySelector("h3")?.textContent).toBe("Packages");
  expect([...section.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
    "gitacme/appInstalled 2.43",
    "libpq-devacme/appFailed: Unavailable",
    "jqacme/app, acme/toolsWaiting",
  ]);
  expect(section.querySelector("form, input, button")).toBeNull();
  expect(
    requests
      .filter(({ url }) => url === "/api/settings/runner-packages")
      .map(({ init }) => init?.method ?? "GET"),
  ).toEqual(["GET"]);
});

test("Add a runner shows the server's refusal instead of a command", async () => {
  const message = "Too many runner enrollments. Try again shortly.";
  let refused = false;
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (new URL(String(url), ORIGIN).pathname !== "/api/runners/enrollments")
      return fallback(url as string, init);
    requests.push({ url: "/api/runners/enrollments", init });
    return refused
      ? Response.json({ error: message }, { status: 409 })
      : Response.json({
          token: "tok_en-123",
          expiresAt: Date.now() + 600_000,
          name: "new-box",
          config: {
            controlPlaneUrl: "https://paws.example.com",
            runnerApiUrl: "https://paws.example.com:8788",
          },
        });
  }) as unknown as typeof fetch;
  asAdmin();
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  root.querySelector<HTMLElement>("[data-runner-add]")!.click();
  await settle();
  const submit = async () => {
    const input = root.querySelector<HTMLInputElement>('input[name="host-name"]')!;
    input.value = "new-box";
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    root
      .querySelector("#runner-enrollment")!
      .dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
      );
    await settle();
  };
  await submit();
  expect(root.querySelector("#runner-enroll-command")?.textContent).toContain("tok_en-123");
  const docker = root.querySelector<HTMLInputElement>('input[name="docker-access"]')!;
  expect(docker.checked).toBe(true);
  expect(root.querySelector("#runner-enroll-command")?.textContent).toContain(
    "PAWS_RUNNER_DOCKER_ACCESS=grant",
  );
  docker.checked = false;
  docker.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  expect(root.querySelector("#runner-enroll-command")?.textContent).toContain(
    "PAWS_RUNNER_DOCKER_ACCESS=deny",
  );
  refused = true;
  await submit();
  const dialog = root.querySelector("#runner-add-dialog")!;
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(root.querySelector("#runner-enroll-command")).toBeNull();
  expect(dialog.textContent).not.toContain("tok_en-123");
});

test("with no runners the list explains what a runner is and offers Add a runner", async () => {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) =>
    new URL(String(url), ORIGIN).pathname === "/api/runners"
      ? Response.json({ runners: [], serverVersion: null })
      : fallback(url as string, init)) as unknown as typeof fetch;
  asAdmin();
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  const empty = root.querySelector('[aria-labelledby="runners-empty-heading"]');
  expect(empty?.textContent).toContain("No runners are enrolled");
  expect(empty?.textContent).toContain("A runner is a Linux machine that runs the coding agents.");
  expect(empty?.querySelectorAll("ol > li")).toHaveLength(3);
  expect(root.querySelectorAll("[data-runner-add]")).toHaveLength(1);
  expect(empty?.querySelector("[data-runner-add]")).not.toBeNull();
  expect(root.querySelector("table")).toBeNull();
});

test("the setup state asks only for the runner listener environment", async () => {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) =>
    new URL(String(url), ORIGIN).pathname === "/api/runners"
      ? Response.json({ runners: [], setupRequired: true, workspaceReady: true })
      : fallback(url as string, init)) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  const setup = root.querySelector('[aria-labelledby="runner-setup-heading"]');
  expect(setup?.querySelector("h2")?.textContent).toBe("Set up remote runners");
  expect([...(setup?.querySelectorAll("ol > li") ?? [])].map((li) => li.textContent)).toEqual([
    "Set PAWS_RUNNER_HOST to the address runners connect to, and PAWS_RUNNER_PORT (usually 8788), in the Paws service environment, then restart Paws.",
  ]);
  expect(root.querySelector("h1")?.className).not.toContain("sr-only");
  expect(root.querySelector("h1")?.textContent).toBe("Runners");
  const check = setup?.querySelector("[data-runners-setup]");
  expect(check?.parentElement).toBe(setup?.querySelector("ol")?.parentElement);
  const details = setup?.querySelector("details");
  expect(details?.querySelector("summary")?.textContent).toBe("Setup details");
  expect(details?.textContent).toContain(
    "After setup, select Add a runner and run its command on the Linux runner.",
  );
  expect(setup?.textContent).not.toContain("runner-authority init");
});

async function mountWithAgents(role: string) {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/auth/session") return Response.json({ userId: "owner", role });
    if (path === "/api/workspaces/repositories") return Response.json({ repositories: [] });
    if (path === "/api/runners/coding-agents/update-all") {
      requests.push({ url: path, init });
      return Response.json({ requested: 1 });
    }
    if (path !== "/api/runners") return fallback(url as string, init);
    return Response.json({
      serverVersion: null,
      agentVersions: [{ agent: "claude", offered: "2.1.0", refused: [], checkedAt: Date.now() }],
      runners: [
        { ...runner, codingAgents: [{ agent: "claude", current: "2.0.0", pending: null }] },
      ],
    });
  }) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  return root;
}

test("Update coding agents opens the versions dialog and Update all runners posts update-all", async () => {
  const root = await mountWithAgents("admin");
  const open = root.querySelector<HTMLElement>("[data-agents-open]")!;
  expect(open.textContent).toBe("Update coding agents 1");
  expect(root.querySelector("#agents-dialog")).toBeNull();
  open.click();
  await settle();
  const dialog = root.querySelector<HTMLDialogElement>("#agents-dialog")!;
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("build-box2.0.0Newest eligible 2.1.0");
  dialog.querySelector<HTMLElement>("[data-agents-update-all]")!.click();
  await settle();
  const post = requests.find((request) => request.init?.method === "POST");
  expect(post?.url).toBe("/api/runners/coding-agents/update-all");
  expect(root.querySelector("#agents-dialog")?.textContent).toContain(
    "Sent 1 coding agent update to your runners.",
  );
  root.querySelector<HTMLElement>("[data-agents-close]")!.click();
  await settle();
  expect(root.querySelector("#agents-dialog")).toBeNull();
});

test("members who do not manage runners see the versions without Update all runners", async () => {
  const root = await mountWithAgents("member");
  root.querySelector<HTMLElement>("[data-agents-open]")!.click();
  await settle();
  const dialog = root.querySelector("#agents-dialog")!;
  expect(dialog.textContent).toContain("Offered 2.1.0");
  expect(dialog.querySelector("[data-agents-update-all]")).toBeNull();
});

const memberVm = (id: string, step: MemberVm["step"], patch: Partial<MemberVm> = {}): MemberVm => ({
  id,
  vmName: `${id}-paws`,
  userId: "owner",
  step,
  failure: null,
  runnerId: null,
  size: null,
  steps: [
    { step: "create", state: step === "create" ? "running" : "done", elapsedMs: 1000 },
    { step: "install", state: "pending", elapsedMs: null },
    { step: "enroll", state: "pending", elapsedMs: null },
    { step: "health", state: "pending", elapsedMs: null },
  ],
  ...patch,
});

async function mountWithVms(
  vms: MemberVm[],
  selected: string | null,
  refusal?: string,
  admin = false,
  creationProvider: { id: "exe-dev" | "boat"; label: string } | null = {
    id: "exe-dev",
    label: "exe.dev",
  },
) {
  if (admin) asAdmin();
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/runners/vm/pools")
      return Response.json({
        available: true,
        pools: [{ name: "build", region: null, status: null }],
      });
    if (!path.startsWith("/api/runners/vm")) return fallback(url as string, init);
    if (init?.method === "POST") requests.push({ url: path, init });
    if (refusal && init?.method === "POST")
      return Response.json({ error: refusal }, { status: 403 });
    return Response.json({ available: true, vm: null, vms, size: { cpu: 2 }, creationProvider });
  }) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", selected);
  await settle();
  return root;
}

function openRow(root: HTMLElement, id: string) {
  root.querySelector<HTMLElement>(`[data-runner-row="${id}"]`)!.click();
}

const posted = (path: string) =>
  requests
    .filter((request) => request.url === path)
    .map((request) => JSON.parse(String(request.init!.body)));

test.each([
  [{ vcpus: 4, memoryGb: 8, diskGb: 50 }, "4 vCPU · 8 GB · 50 GB disk"],
  [{ vcpus: 4, memoryGb: 8, diskGb: null }, "4 vCPU · 8 GB"],
  [{ vcpus: null, memoryGb: 8, diskGb: null }, "8 GB"],
  [null, "Size not reported yet"],
] as const)("shows a ready member VM's reported size (%j)", async (size, label) => {
  const root = await mountWithVms([memberVm("ready", "ready", { runnerId: RUNNER, size })], null);
  openRow(root, RUNNER);
  expect(root.querySelector("[data-runner-rail] [data-member-vm-size]")?.textContent).toBe(label);
});

test("shows the reported size in a member VM runner's details", async () => {
  const vm = memberVm("ready", "ready", {
    runnerId: RUNNER,
    size: { vcpus: 4, memoryGb: 8, diskGb: 50 },
  });
  const root = await mountWithVms([vm], RUNNER);
  expect(root.querySelector("[data-member-vm-size]")?.textContent).toBe(
    "4 vCPU · 8 GB · 50 GB disk",
  );
});

test("only VMs that are not Ready get a card, and Retry posts the card's id", async () => {
  const root = await mountWithVms(
    [
      memberVm("ready", "ready", { runnerId: RUNNER }),
      memberVm("setup", "create", { size: null }),
      memberVm("broken", "install", { failure: "install failed" }),
    ],
    null,
  );
  expect([...root.querySelectorAll("[data-member-vm]")].map((card) => card.textContent)).toEqual([
    expect.stringContaining("setup-paws"),
    expect.stringContaining("broken-paws"),
  ]);
  expect(root.textContent).not.toContain("ready-paws");
  expect(root.querySelector('[data-member-vm="create"] [data-member-vm-size]')).toBeNull();
  expect(root.querySelectorAll("[data-vm-retry]")).toHaveLength(1);
  root.querySelector<HTMLElement>('[data-vm-retry="broken"]')!.click();
  await settle();
  expect(posted("/api/runners/vm/retry")).toEqual([{ id: "broken" }]);
});

const MEMBERS = [
  { id: "zoe", name: "Zoe", active: 1, revokedAt: null },
  { id: "gone", name: "Gone", active: 1, revokedAt: 5 },
  { id: "idle", name: "Idle", active: 0, revokedAt: null },
  { id: "owner", name: "Owner", active: 1, revokedAt: null },
  { id: "ada", name: "Ada", active: 1, revokedAt: null },
];

const fire = (element: Element, type: string) =>
  element.dispatchEvent(new window.Event(type, { bubbles: true }) as unknown as Event);

test("Add a runner offers a member's runner, a member's cloud VM and a workspace VM host, each with its own body", async () => {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) =>
    new URL(String(url), ORIGIN).pathname === "/api/workspaces/members"
      ? Response.json({ members: MEMBERS })
      : fallback(url as string, init)) as unknown as typeof fetch;
  const root = await mountWithVms([], null, undefined, true);
  expect(root.querySelector("[data-vm-create]")).toBeNull();
  expect(root.textContent).not.toContain("Create VM");
  const open = async () => {
    root.querySelector<HTMLElement>("[data-runner-add]")!.click();
    expect(
      root.querySelector<HTMLButtonElement>('#runner-enrollment [type="submit"]')!.disabled,
    ).toBe(true);
    await settle();
  };
  const choose = async (choice: string) => {
    const radio = root.querySelector<HTMLInputElement>(`[data-runner-add-choice="${choice}"]`)!;
    radio.checked = true;
    fire(radio, "change");
    await settle();
  };
  const enroll = async () => {
    const input = root.querySelector<HTMLInputElement>('input[name="host-name"]')!;
    input.value = "box";
    fire(input, "input");
    fire(root.querySelector("#runner-enrollment")!, "submit");
    await settle();
  };
  await open();
  expect(
    [...root.querySelectorAll("[data-runner-add-choice]")].map((radio) =>
      radio.getAttribute("data-runner-add-choice"),
    ),
  ).toEqual(["personal", "vm", "vm_host"]);
  const options = () =>
    [...root.querySelectorAll<HTMLOptionElement>("[data-runner-member] option")].map((option) => [
      option.value,
      option.textContent,
    ]);
  expect(options()).toEqual([
    ["owner", "Owner (you)"],
    ["ada", "Ada"],
    ["zoe", "Zoe"],
  ]);
  const picker = root.querySelector<HTMLSelectElement>("[data-runner-member]")!;
  picker.value = "zoe";
  fire(picker, "change");
  await settle();
  await enroll();
  expect(posted("/api/runners/enrollments")).toEqual([
    { name: "box", kind: "personal", ownerUserId: "zoe" },
  ]);
  await choose("vm");
  const dialog = root.querySelector("#runner-add-dialog")!;
  expect(dialog.querySelector("#vm-create-size")?.textContent).toContain("2 CPUs");
  expect(root.querySelector<HTMLSelectElement>("[data-runner-member]")!.value).toBe("zoe");
  const pool = root.querySelector<HTMLSelectElement>("[data-vm-pool]")!;
  pool.value = "build";
  fire(pool, "change");
  root.querySelector<HTMLElement>("[data-vm-create-confirm]")!.click();
  await settle();
  expect(posted("/api/runners/vm")).toEqual([
    { memberUserId: "zoe", provider: "exe-dev", pool: "build" },
  ]);
  expect(root.querySelector("#runner-add-dialog")).toBeNull();
  await open();
  expect(root.querySelector<HTMLSelectElement>("[data-runner-member]")!.value).toBe("owner");
  await choose("vm_host");
  expect(root.querySelector("[data-runner-member]")).toBeNull();
  expect(
    [...root.querySelectorAll<HTMLInputElement>("[data-runner-vm-host]")].map((input) => [
      input.name,
      input.value,
    ]),
  ).toEqual([
    ["vmVcpus", "2"],
    ["vmMemoryGb", "4"],
    ["vmDiskGb", "30"],
  ]);
  await enroll();
  expect(posted("/api/runners/enrollments")[1]).toEqual({
    name: "box",
    kind: "vm_host",
    vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30 },
  });
});

test("Boat-backed member provisioning does not offer an exe.dev pool", async () => {
  const root = await mountWithVms([], null, undefined, true, { id: "boat", label: "Boat" });
  root.querySelector<HTMLElement>("[data-runner-add]")!.click();
  await settle();
  const choice = root.querySelector<HTMLInputElement>('[data-runner-add-choice="vm"]')!;
  choice.checked = true;
  fire(choice, "change");
  await settle();
  expect(root.querySelector("#runner-add-dialog")?.textContent).toContain(
    "The Boat plugin creates the VM",
  );
  expect(root.querySelector("[data-vm-pool]")).toBeNull();
  root.querySelector<HTMLElement>("[data-vm-create-confirm]")!.click();
  await settle();
  expect(posted("/api/runners/vm")).toEqual([{ memberUserId: "owner", provider: "boat" }]);
});

test("a member never gets the Add a runner dialog or the member list", async () => {
  const root = await mountWithVms([], null);
  expect(root.querySelector("[data-runner-add]")).toBeNull();
  expect(root.querySelector("#runner-add-dialog")).toBeNull();
  expect(root.querySelector("[data-runner-add-choice]")).toBeNull();
  expect(requests.some((request) => request.url === "/api/workspaces/members")).toBe(false);
});

test("a VM runner's page offers Delete VM and posts the VM's id", async () => {
  const root = await mountWithVms([memberVm("mine", "ready", { runnerId: RUNNER })], RUNNER);
  root.querySelector<HTMLElement>('[data-vm-delete="mine"]')!.click();
  await settle();
  root.querySelector<HTMLElement>("[data-vm-delete-confirm]")!.click();
  await settle();
  expect(posted("/api/runners/vm/delete")).toEqual([{ id: "mine" }]);
});

test("a runner that is not a member VM has no Delete VM", async () => {
  const root = await mountWithVms([memberVm("other", "ready", { runnerId: "elsewhere" })], RUNNER);
  expect(root.textContent).toContain("Execution history");
  expect(root.querySelector("[data-vm-delete]")).toBeNull();
});

test("the Runners page leaves member VM size settings to Workspace, for admins too", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/auth/session") return Response.json({ userId: "owner", role: "admin" });
    if (path === "/api/workspaces/repositories") return Response.json({ repositories: [] });
    if (path === "/api/settings/member-vm") requests.push({ url: path, init });
    return original(url, init);
  }) as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as never);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  expect(requests.some((request) => request.url === "/api/settings/member-vm")).toBe(false);
  expect(root.querySelector("[data-vm-size]")).toBeNull();
});

const HOST = "01JHOST00000000000000000AA";

const agentUpdates = {
  newRunners: true,
  daily: true,
  hourUtc: 10,
  agents: { claude: true, codex: true, grok: true },
  agentNames: ["claude", "codex", "grok"],
  lastDaily: "2026-12-01",
};

type SectionOptions = {
  runners: Runner[];
  grant?: { limit: number } | null;
  defaultLimit?: number;
  updates?: typeof agentUpdates;
  vms?: IssueVmRow[];
  noHosts?: boolean;
  providerSet?: boolean;
  prices?: { runners: { runnerId: string; monthlyUsd: number | null }[] };
};

function serveSections(role: string, options: SectionOptions) {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/auth/session") return Response.json({ userId: "owner", role });
    if (path === "/api/workspaces/repositories") return Response.json({ repositories: [] });
    if (path === "/api/settings/agent-updates") {
      requests.push({ url: path, init });
      return Response.json(options.updates ?? agentUpdates);
    }
    if (path === "/api/runners")
      return Response.json({ runners: options.runners, serverVersion: null });
    if (path === "/api/runners/vm")
      return Response.json({ available: true, vm: null, vms: [], size: {} });
    if (path === "/api/runners/vm/pools") return Response.json({ available: true, pools: [] });
    if (path === "/api/runners/issue-vms") return Response.json({ vms: options.vms ?? [] });
    if (path === "/api/settings/vm-providers")
      return Response.json({
        plugins: [{ id: "exe-dev", canPlace: true, status: { set: options.providerSet ?? false } }],
      });
    if (path === "/api/vm-hosts")
      return Response.json({
        hosts: options.noHosts
          ? []
          : [
              {
                id: HOST,
                name: "vm-host-1",
                status: "active",
                online: true,
                slots: { used: 2, total: 6 },
                vm: { vcpus: 2, memoryGb: 4, diskGb: 16 },
                addedBy: "Pascal",
              },
            ],
        grant: options.grant ?? null,
      });
    if (path === "/api/settings/issue-vm/members")
      return Response.json({ defaultLimit: options.defaultLimit ?? 2, members: [] });
    if (path === "/api/settings/runner-prices" && options.prices) {
      requests.push({ url: path, init });
      return Response.json(options.prices);
    }
    if (path.endsWith("/status") && init?.method === "POST") {
      requests.push({ url: path, init });
      return Response.json({ ok: true });
    }
    return fallback(url as string, init);
  }) as unknown as typeof fetch;
}

async function mountSections(role: string, options: SectionOptions) {
  serveSections(role, options);
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", null);
  await settle();
  return root;
}

const hostRunner: Runner = { ...runner, id: HOST, name: "vm-host-1", ownerUserId: "admin" };
const othersRunner: Runner = {
  ...runner,
  id: "01JOTHER000000000000000000",
  name: "dana-box",
  ownerUserId: "dana",
  ownerName: "Dana",
  agents: [{ agent: "claude", state: "signed-in" }],
};

test("an admin sees their runners, the hosts and members' runners, and the add control", async () => {
  const root = await mountSections("admin", { runners: [runner, hostRunner, othersRunner] });
  const sections = [...root.querySelectorAll<HTMLElement>("[data-runners-section]")];
  expect(sections.map((section) => section.dataset.runnersSection)).toEqual([
    "yours",
    "hosts",
    "members",
  ]);
  const [yours, hosts, members] = sections;
  expect(sections.map((section) => section.querySelector("h2")!.textContent)).toEqual([
    "Your runners1",
    "Workspace VM hosts1You can run 2 issues at once in issue VMs",
    "Members' runners1",
  ]);
  expect(yours!.querySelector(".runner-note.bad")?.textContent).toBe("Claude needs sign-in");
  expect(members!.querySelector(".runner-note")).toBeNull();
  expect([...yours!.querySelectorAll("[data-runner-row]")].map((row) => row.textContent)).toEqual([
    expect.stringContaining("build-box"),
  ]);
  const row = hosts!.querySelector(`[data-vm-host="${HOST}"]`)!;
  expect(row.textContent).toContain("vm-host-1");
  expect(row.textContent).toContain("VM host");
  expect(row.textContent).toContain("2/6 slots");
  expect(members!.querySelector(`[data-runner-row="${othersRunner.id}"]`)?.textContent).toContain(
    "Dana · Claude",
  );
  expect(root.querySelector("[data-runner-add]")).not.toBeNull();
  expect(root.querySelector("[data-vm-create]")).toBeNull();
});

test("a VM host's side panel shows its VM size, who added it and its controls", async () => {
  const root = await mountSections("admin", { runners: [runner, hostRunner] });
  openRow(root, HOST);
  const rail = root.querySelector(`[data-runner-rail="${HOST}"]`)!;
  expect(rail.textContent).toContain("2 of 6 slots in use");
  expect(rail.textContent).toContain("2 vCPUs · 4 GB");
  expect(rail.textContent).toContain("16 GB disk");
  expect(rail.textContent).toContain("Added byPascal");
  expect(rail.querySelector(`[data-focus="vm-host-size:${HOST}"]`)?.getAttribute("href")).toBe(
    "/dashboard/workspace/issue-vms",
  );
  for (const status of ["draining", "revoked"])
    expect(
      rail.querySelector(`[data-runner-status="${status}"][data-runner="${HOST}"]`),
    ).not.toBeNull();
});

test("a row opens the side panel, and the panel's link opens the runner's page", async () => {
  const root = await mountSections("admin", { runners: [runner, othersRunner] });
  expect(root.querySelector("[data-runner-rail]")).toBeNull();
  openRow(root, RUNNER);
  const rail = () => root.querySelector<HTMLElement>("[data-runner-rail]");
  expect(rail()?.dataset.runnerRail).toBe(RUNNER);
  expect(root.querySelector("[data-runner-row][data-selected]")?.textContent).toContain(
    "build-box",
  );
  expect(rail()!.querySelector(`[data-focus="rail-open:${RUNNER}"]`)?.getAttribute("href")).toBe(
    `/dashboard/runners/${RUNNER}`,
  );
  root.querySelector<HTMLElement>(`[data-focus="open:${othersRunner.id}"]`)!.click();
  expect(rail()?.dataset.runnerRail).toBe(othersRunner.id);
  root.querySelector<HTMLElement>("[data-runner-rail-close]")!.click();
  expect(rail()).toBeNull();
  openRow(root, RUNNER);
  openRow(root, RUNNER);
  expect(rail()).toBeNull();
});

test("a narrow window opens the runner's page instead of the side panel", async () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === "(max-width: 1023px)",
  })) as unknown as typeof window.matchMedia;
  try {
    const root = await mountSections("admin", { runners: [runner] });
    const link = root.querySelector<HTMLElement>(`[data-focus="open:${RUNNER}"]`)!;
    let followed = 0;
    link.addEventListener("click", (event) => {
      followed += Number(!event.defaultPrevented);
      event.preventDefault();
    });
    openRow(root, RUNNER);
    expect(followed).toBe(1);
    expect(root.querySelector("[data-runner-rail]")).toBeNull();
  } finally {
    window.matchMedia = original;
  }
});

test("j and k move through the rows, enter opens one, p pauses it and escape closes it", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  serveSections("admin", { runners: [runner, hostRunner, othersRunner] });
  window.document.body.append(root as never);
  const page = createRunners();
  page.mount(root, ORIGIN, "live", null);
  await settle();
  const chosen = () => root.querySelector<HTMLElement>("[data-selected]")?.dataset.runnerRow;
  const rail = () => root.querySelector<HTMLElement>("[data-runner-rail]")?.dataset.runnerRail;
  expect(page.shortcut("Enter")).toBe(false);
  expect(page.shortcut("p")).toBe(false);
  expect(page.shortcut("k")).toBe(true);
  expect(chosen()).toBe(RUNNER);
  page.shortcut("k");
  expect(chosen()).toBe(RUNNER);
  page.shortcut("j");
  expect(chosen()).toBe(HOST);
  page.shortcut("j");
  page.shortcut("j");
  expect(chosen()).toBe(othersRunner.id);
  expect(rail()).toBeUndefined();
  (document.activeElement as HTMLElement | null)?.blur();
  expect(page.shortcut("Enter")).toBe(true);
  expect(rail()).toBe(othersRunner.id);
  expect(page.shortcut("Escape")).toBe(true);
  expect(rail()).toBeUndefined();
  expect(page.shortcut("Escape")).toBe(false);
  expect(page.shortcut("x")).toBe(false);
  expect(page.shortcut("p")).toBe(true);
  await waitFor(() => requests.some(({ url }) => url.endsWith("/status")));
  const post = requests.find(({ url }) => url.endsWith("/status"))!;
  expect(post.url).toBe(`/api/runners/${othersRunner.id}/status`);
  expect(JSON.parse(String(post.init!.body))).toEqual({ status: "paused" });
});

test("prices come from the price settings, for admins only", async () => {
  const prices = { runners: [{ runnerId: RUNNER, monthlyUsd: 89 }] };
  const root = await mountSections("admin", { runners: [runner, othersRunner], prices });
  expect(root.querySelector(".runner-tally")?.textContent).toContain("$89/mo");
  expect(root.querySelector(`[data-runner-row="${RUNNER}"] .runner-price`)?.textContent).toBe(
    "$89/mo",
  );
  expect(
    root.querySelector(`[data-runner-row="${othersRunner.id}"] .runner-price`)?.textContent,
  ).toBe("—");
  requests.length = 0;
  const member = await mountSections("member", { runners: [runner], prices });
  expect(member.querySelector(".runner-price")).toBeNull();
  expect(requests.some(({ url }) => url === "/api/settings/runner-prices")).toBe(false);
});

test("a member sees their runners, the hosts and their allowance, without add or admin controls", async () => {
  const root = await mountSections("member", {
    runners: [runner, hostRunner, othersRunner],
    grant: { limit: 5 },
  });
  const sections = [...root.querySelectorAll<HTMLElement>("[data-runners-section]")];
  expect(sections.map((section) => section.dataset.runnersSection)).toEqual(["yours", "hosts"]);
  expect(sections[0]!.querySelectorAll("[data-runner-row]")).toHaveLength(1);
  expect(sections[0]!.querySelector(`[data-runner-row="${RUNNER}"]`)).not.toBeNull();
  expect(root.querySelector("[data-vm-allowance]")?.textContent).toBe(
    "You can run 5 issues at once in issue VMs",
  );
  openRow(root, HOST);
  expect(root.querySelector("[data-runner-rail]")?.textContent).toContain("2 of 6 slots in use");
  for (const selector of [
    "[data-runner-add]",
    "[data-vm-create]",
    "[data-runner-status]",
    '[data-runners-section="members"]',
    `[data-focus="vm-host-size:${HOST}"]`,
  ])
    expect(root.querySelector(selector)).toBeNull();
  expect(root.textContent).not.toContain("dana-box");
});

test("Issue VMs shows creating time, linked issues, capacity and the first failure line", async () => {
  const creating: IssueVmRow = {
    state: "creating",
    stateSince: Date.now() - 80_000,
    identifier: "PAS-1",
    title: "Build the index",
    memberName: "Dana",
    provider: "host",
    hostRunnerName: "vm-host-1",
    spec: { vcpus: 2, memoryGb: 4 },
    failure: null,
  };
  const root = await mountSections("admin", {
    runners: [
      runner,
      hostRunner,
      { ...othersRunner, agents: [{ agent: "claude", state: "unavailable", reason: "busy" }] },
    ],
    vms: [
      creating,
      {
        ...creating,
        state: "failed",
        identifier: "PAS-2",
        failure: "Capacity exhausted\nProvider trace",
      },
      { ...creating, identifier: "PAS-3", phase: "installing", runnerId: othersRunner.id },
      {
        ...creating,
        identifier: "PAS-4",
        phase: "failed",
        detail: "Installation failed: <script>alert(1)</script>",
      },
      {
        ...creating,
        identifier: "PAS-5",
        phase: "securing",
        detail: "Waiting for <provider> to confirm network protection.",
      },
      { ...creating, identifier: "PAS-6", phase: "booting" },
    ],
  });
  const [first, second, installing, failed, securing, booting] = root.querySelectorAll(
    '[data-runners-section="issue-vms"] li',
  );
  expect(first!.querySelector(".runner-state")?.textContent).toMatch(/^Creating · 1m \d+s$/);
  expect(first!.querySelector(".ds-glyph-running")).not.toBeNull();
  expect(first!.querySelector("a")?.getAttribute("href")).toBe("/dashboard/issues/PAS-1");
  expect(first!.textContent).toContain("Build the index");
  expect(first!.textContent).toContain("Dana · VM host · vm-host-1 · 2 vCPU / 4 GB");
  expect(second!.querySelector(".runner-state.bad")?.textContent).toBe("Failed");
  expect(second!.querySelector(".runner-note.bad")?.textContent).toBe("Capacity exhausted");
  expect(second!.textContent).not.toContain("Provider trace");
  expect(installing!.querySelector(".runner-state")?.textContent).toBe("Installing runner");
  expect(installing!.querySelector(".runner-note")?.textContent).toBe("Claude unavailable: busy");
  expect(installing!.querySelector(".ds-glyph-running")).not.toBeNull();
  expect(failed!.querySelector(".ds-glyph-human")).not.toBeNull();
  expect(failed!.querySelector(".runner-state")?.textContent).toBe("Failed");
  expect(failed!.querySelector(".runner-note.bad")?.textContent).toBe(
    "Installation failed: <script>alert(1)</script>",
  );
  expect(failed!.querySelector("script")).toBeNull();
  expect(securing!.querySelector(".runner-state")?.textContent).toBe("Checking network protection");
  expect(securing!.querySelector(".runner-note")?.textContent).toBe(
    "Waiting for <provider> to confirm network protection.",
  );
  expect(securing!.querySelector("provider")).toBeNull();
  expect(booting!.querySelector(".runner-state")?.textContent).toBe("Starting VM");
});

test.each([true, false])("empty Issue VMs with provider configured: %s", async (providerSet) => {
  const root = await mountSections("admin", { runners: [], noHosts: true, providerSet });
  const section = root.querySelector('[data-runners-section="issue-vms"]')!;
  if (providerSet) {
    expect(section).toBeNull();
    return;
  }
  expect(section.querySelector("p")?.textContent).toBe(
    "Issue VMs aren't set up. Enable a provider plugin in Workspace › Runner VMs or add a VM host.",
  );
  expect(section.querySelector("a")?.getAttribute("href")).toBe("/dashboard/workspace/runner-vms");
  section.querySelector<HTMLElement>("[data-add-vm-host]")!.click();
  expect(root.querySelector<HTMLInputElement>('[data-runner-add-choice="vm_host"]')?.checked).toBe(
    true,
  );
});

test("a member with no runner of their own sees the empty state and the default allowance", async () => {
  const root = await mountSections("member", { runners: [hostRunner], defaultLimit: 1 });
  expect(
    root.querySelector('[data-runners-section="yours"] [data-runners-empty]')?.textContent,
  ).toBe("You have no runner of your own. Your issues run in issue VMs.");
  expect(root.querySelector("[data-vm-allowance]")?.textContent).toBe(
    "You can run 1 issue at once in issue VMs",
  );
  expect(root.querySelector('[data-runners-section="yours"] [data-runner-row]')).toBeNull();
  expect(root.querySelector("[data-runner-add]")).toBeNull();
});

async function openAgentUpdates(root: HTMLElement) {
  root.querySelector<HTMLElement>("[data-agents-open]")!.click();
  await settle();
}

const putSettings = () =>
  requests
    .filter(
      (request) => request.url === "/api/settings/agent-updates" && request.init?.method === "PUT",
    )
    .map((request) => JSON.parse(String(request.init!.body)));

function changeField(form: HTMLElement, selector: string, value?: string) {
  const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  if (field.tagName === "INPUT") (field as HTMLInputElement).checked = value === "on";
  else (field as HTMLSelectElement).value = value!;
  field.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
}

test("an admin's Agent updates block loads the settings and starts saved", async () => {
  const root = await mountSections("admin", { runners: [runner] });
  await openAgentUpdates(root);
  const form = root.querySelector<HTMLElement>("[data-agent-updates]")!;
  expect(form).not.toBeNull();
  expect(form.textContent).toContain("Update new runners to the newest agents");
  expect(form.textContent).toContain("Update all runners daily");
  expect(form.querySelector<HTMLInputElement>('[name="newRunners"]')!.checked).toBe(true);
  expect(form.querySelector<HTMLInputElement>('[name="daily"]')!.checked).toBe(true);
  expect(form.querySelector<HTMLSelectElement>('[name="hourUtc"]')!.value).toBe("10");
  expect(form.textContent).toContain("Last daily run 2026-12-01 · next");
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
});

test("toggling daily and saving sends the PUT", async () => {
  const root = await mountSections("admin", { runners: [runner] });
  await openAgentUpdates(root);
  changeField(root.querySelector<HTMLElement>("[data-agent-updates]")!, '[name="daily"]');
  await settle();
  const form = root.querySelector<HTMLFormElement>("[data-agent-updates]")!;
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
  expect(putSettings()).toEqual([
    {
      newRunners: true,
      daily: false,
      hourUtc: 10,
      agents: { claude: true, codex: true, grok: true },
    },
  ]);
});

test("the hour picker sends hourUtc", async () => {
  const root = await mountSections("admin", { runners: [runner] });
  await openAgentUpdates(root);
  changeField(root.querySelector<HTMLElement>("[data-agent-updates]")!, '[name="hourUtc"]', "14");
  await settle();
  const form = root.querySelector<HTMLFormElement>("[data-agent-updates]")!;
  expect(form.querySelector<HTMLSelectElement>('[name="hourUtc"]')!.value).toBe("14");
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
  expect(putSettings()[0]!.hourUtc).toBe(14);
});

test("a member does not see the Agent updates block or load its settings", async () => {
  const root = await mountSections("member", { runners: [runner] });
  expect(root.querySelector("[data-agent-updates]")).toBeNull();
  expect(root.textContent).not.toContain("Agent updates");
  expect(requests.some((request) => request.url === "/api/settings/agent-updates")).toBe(false);
});

test("a waiting agent row shows the session count", async () => {
  const waiting: Runner = {
    ...runner,
    codingAgents: [
      {
        agent: "claude",
        current: "2.0.0",
        pending: {
          version: "2.1.0",
          status: "waiting",
          sessions: 2,
          error: null,
          requestedAt: 1,
        },
        reportedAt: 1,
      },
    ],
  };
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/runners") return Response.json({ runners: [waiting], serverVersion: null });
    return fallback(url as string, init);
  }) as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as never);
  createRunners().mount(root, ORIGIN, "live", RUNNER);
  await settle();
  const block = root.querySelector(`section[aria-labelledby="runner-${RUNNER}-agents"]`)!;
  expect(block.textContent).toContain("Update to 2.1.0 waiting for 2 sessions to end");
});

async function mountPriority(answer: (priority: number) => Response) {
  asAdmin();
  let stored = 5;
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url), ORIGIN).pathname;
    if (path === "/api/runners")
      return Response.json({ runners: [{ ...runner, priority: stored }], serverVersion: null });
    if (path !== `/api/runners/${RUNNER}/priority`) return fallback(url as string, init);
    requests.push({ url: path, init });
    const { priority } = JSON.parse(String(init!.body)) as { priority: number };
    const response = answer(priority);
    if (response.ok) stored = priority;
    return response;
  }) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", RUNNER);
  await waitFor(() => root.querySelector("form[data-runner-priority]") !== null);
  return root;
}

function savePriority(root: HTMLElement, value: string) {
  const input = root.querySelector<HTMLInputElement>('input[name="priority"]')!;
  input.value = value;
  input.dispatchEvent(new window.Event("input") as unknown as Event);
  root
    .querySelector<HTMLFormElement>("form[data-runner-priority]")!
    .dispatchEvent(new window.Event("submit", { cancelable: true }) as unknown as Event);
}

test("an admin saves a runner priority with PUT and sees the new value", async () => {
  const root = await mountPriority((priority) => Response.json({ priority }));
  expect(root.querySelector<HTMLInputElement>('input[name="priority"]')!.value).toBe("5");
  savePriority(root, "20");
  await waitFor(() => root.textContent!.includes("Runner priority saved."));
  const put = requests.find((request) => request.url === `/api/runners/${RUNNER}/priority`);
  expect(put?.init?.method).toBe("PUT");
  expect(JSON.parse(String(put!.init!.body))).toEqual({ priority: 20 });
  expect(root.querySelector<HTMLInputElement>('input[name="priority"]')!.value).toBe("20");
  expect(root.querySelector(".runner-meta")!.textContent).toContain("Priority 20");
});

test("a refused priority shows the server's error by the field and keeps the draft", async () => {
  const root = await mountPriority(() =>
    Response.json({ error: "Choose a priority from 0 to 100." }, { status: 400 }),
  );
  savePriority(root, "300");
  await waitFor(() => root.querySelector("form[data-runner-priority] + [role=alert]") !== null);
  expect(root.querySelector("form[data-runner-priority] + [role=alert]")!.textContent).toBe(
    "Choose a priority from 0 to 100.",
  );
  expect(root.querySelector<HTMLInputElement>('input[name="priority"]')!.value).toBe("300");
});

test("a member sees a runner priority as text, without the field", async () => {
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) =>
    new URL(String(url), ORIGIN).pathname === "/api/runners"
      ? Response.json({ runners: [{ ...runner, priority: 20 }], serverVersion: null })
      : fallback(url as string, init)) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
  createRunners().mount(root, ORIGIN, "live", RUNNER);
  await waitFor(() => root.querySelector(`[aria-labelledby="runner-${RUNNER}-settings"]`) !== null);
  expect(root.querySelector("form[data-runner-priority]")).toBeNull();
  expect(
    root.querySelector(`[aria-labelledby="runner-${RUNNER}-settings"]`)!.textContent,
  ).toContain("Priority 20");
});

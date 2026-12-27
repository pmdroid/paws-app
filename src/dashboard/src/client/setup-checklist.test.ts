import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { SETUP_API_PATH, type SetupResponse } from "../contract";
import { emptyOverview } from "../live/overview";
import { createPageLoader } from "./page-loader";
import { render } from "./render";
import { createResourceReader } from "./resource-reader";

const admin: SetupResponse = {
  role: "admin",
  linear: true,
  github: true,
  issueVms: false,
  issueVmAllowance: true,
  agent: false,
  delegated: false,
};

async function overview(setup: Response) {
  const route = { view: "overview" } as const;
  const pages = createPageLoader({
    reader: () => "viewer",
    signedIn: async () => true,
    resources: createResourceReader(async (path) =>
      path === SETUP_API_PATH ? setup : Response.json(emptyOverview()),
    ),
  });
  expect(await pages.load(route)).toBe("applied");
  const model = { route, phase: "ready", error: null, engineUrl: null } as const;
  const { content, banner } = render({ ...pages.data, ...model });
  const { document } = new Window();
  document.body.innerHTML = banner + content;
  return { document, checklist: document.querySelector("[data-setup-checklist]") };
}

test("a new workspace with no machine sees one next step", async () => {
  const { checklist } = await overview(Response.json(admin));
  const next = checklist?.querySelector('[aria-current="step"]');
  expect(next?.querySelector(".setup-step-title")?.textContent).toBe("Set up issue VMs");
  const [action] = next?.querySelectorAll("a") ?? [];
  expect(action?.getAttribute("href")).toBe("/workspace/issue-vms");
  expect(action?.textContent).toBe("Set up VMs");
  expect(next?.textContent).toContain("Work can't run yet.");
  expect(next?.querySelectorAll("a")).toHaveLength(1);
});

test("a local workspace is not asked to connect Linear or GitHub", async () => {
  const { checklist } = await overview(
    Response.json({ ...admin, linear: false, github: false, local: true }),
  );
  const titles = [...(checklist?.querySelectorAll(".setup-step-title") ?? [])].map(
    (title) => title.textContent,
  );
  expect(titles).toEqual(["Set up issue VMs", "Add your agent account", "Start your first work"]);
  expect(checklist?.textContent).toContain("It needs no repository.");
});

test("each unfinished step has its own action and only the current one is primary", async () => {
  const { checklist } = await overview(
    Response.json({ ...admin, github: false, workspace: "Acme" }),
  );
  const rows = [...(checklist?.querySelectorAll("li") ?? [])].map((row) => [
    row.querySelector(".setup-step-side")?.textContent ?? "",
    row.querySelector(".setup-step-side a")?.classList.contains("primary") ?? false,
  ]);
  expect(rows).toEqual([
    ["Connected as Acme", false],
    ["Connect GitHub", true],
    ["Set up VMs", false],
    ["Add account", false],
    ["", false],
  ]);
  expect(checklist?.querySelector(".setup-lede")?.textContent).toBe(
    "Three things are left before Paws can take work from Linear.",
  );
});

test("the lede says Paws is ready once only the first work is left", async () => {
  const { checklist } = await overview(Response.json({ ...admin, issueVms: true, agent: true }));
  expect(checklist?.querySelector(".setup-lede")?.textContent).toBe(
    "Paws is ready to take work from Linear.",
  );
});

test("an admin with issue VMs moves on to the agent account", async () => {
  const { checklist } = await overview(Response.json({ ...admin, issueVms: true }));
  expect(checklist?.querySelector('[aria-current="step"] .setup-step-title')?.textContent).toBe(
    "Add your agent account",
  );
  expect(checklist?.querySelector('a[href="/runners"]')).toBeNull();
});

test.each([
  [false, "You have no issue VM allowance. An admin must give you one before your work can run."],
  [true, "Your work waits until an admin sets up issue VMs."],
])(
  "a member is told who can get them an issue VM (allowance %s)",
  async (issueVmAllowance, hint) => {
    const member = { ...admin, role: "member", github: false, issueVmAllowance };
    const { checklist } = await overview(Response.json(member));
    const [agent, vm, ...rest] = checklist?.querySelectorAll("li") ?? [];
    expect(rest).toEqual([]);
    expect(agent?.querySelector(".setup-step-title")?.textContent).toBe("Add your agent account");
    expect(agent?.querySelector("a")?.getAttribute("href")).toBe("/settings/agent-accounts");
    expect(vm?.querySelector(".setup-step-title")?.textContent).toBe("Get an issue VM");
    expect(vm?.textContent).toContain(hint);
    expect(vm?.querySelector("a")).toBeNull();
  },
);

test("an admin without an allowance is sent to set one", async () => {
  const { checklist } = await overview(Response.json({ ...admin, issueVmAllowance: false }));
  expect(checklist?.querySelector('[aria-current="step"]')?.textContent).toContain(
    "You have no issue VM allowance. Set one in Workspace › Issue VMs.",
  );
});

const steps = (checklist: Awaited<ReturnType<typeof overview>>["checklist"]) =>
  [...(checklist?.querySelectorAll("li") ?? [])].map((row) => [
    row.querySelector(".setup-step-title")?.textContent,
    row.querySelector("a")?.getAttribute("href") ?? null,
  ]);

test("a Paws without plugins first asks for a coding agent and a place to run work", async () => {
  const plugins = { codeHost: "ready", agent: "missing", place: "missing" };
  const { checklist } = await overview(Response.json({ ...admin, plugins }));
  expect(steps(checklist).slice(2, 4)).toEqual([
    ["Add a place to run work", "/workspace/plugins"],
    ["Add a coding agent", "/workspace/plugins"],
  ]);
  expect(checklist?.textContent).toContain("Your own Linux machine needs none");
});

test("installed plugins ask for a restart, and then the usual steps follow", async () => {
  const waiting = { codeHost: "ready", agent: "restart", place: "restart" };
  const { checklist } = await overview(Response.json({ ...admin, plugins: waiting }));
  expect(steps(checklist).slice(2, 4)).toEqual([
    ["Add a place to run work", "/workspace/plugins"],
    ["Add a coding agent", "/workspace/plugins"],
  ]);
  expect(checklist?.textContent).toContain("Restart Paws to start it.");
  expect(checklist?.querySelector('a[href="/workspace/plugins"]')?.textContent).toBe(
    "Restart Paws",
  );
  const running = { codeHost: "ready", agent: "ready", place: "ready" };
  const after = await overview(Response.json({ ...admin, plugins: running }));
  expect(steps(after.checklist).slice(2, 4)).toEqual([
    ["Set up issue VMs", "/workspace/issue-vms"],
    ["Add your agent account", "/settings/agent-accounts"],
  ]);
});

test("without the GitHub plugin, installing it comes before the GitHub connection", async () => {
  const plugins = { codeHost: "missing", agent: "ready", place: "ready" };
  const gitHubSteps = async (state: string) => {
    const setup = { ...admin, github: false, plugins: { ...plugins, codeHost: state } };
    const { checklist } = await overview(Response.json(setup));
    return steps(checklist).filter(([title]) => title?.includes("GitHub"));
  };
  expect(await gitHubSteps("missing")).toEqual([
    ["Install the GitHub plugin", "/workspace/plugins"],
  ]);
  expect(await gitHubSteps("restart")).toEqual([
    ["Install the GitHub plugin", "/workspace/plugins"],
  ]);
  expect(await gitHubSteps("ready")).toEqual([
    ["Connect the GitHub App", "/workspace/integrations"],
  ]);
});

test("a machine of your own is a place to run work, and needs no plugin", async () => {
  const plugins = { codeHost: "ready", agent: "ready", place: "missing" };
  const { checklist } = await overview(Response.json({ ...admin, issueVms: true, plugins }));
  expect(checklist?.textContent).not.toContain("Add a place to run work");
});

test.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "a member learns that an admin has to add a coding agent (workspace pays %s, work saved %s)",
  async (workspacePays, delegated) => {
    const plugins = { codeHost: "ready", agent: "missing", place: "ready" };
    const member = { ...admin, role: "member", workspacePays, delegated, plugins };
    const { checklist } = await overview(Response.json(member));
    expect(checklist?.textContent).toContain("An admin has to add a coding agent.");
    expect(checklist?.querySelector("a")).toBeNull();
  },
);

test("a member with an agent account and an issue VM sees no checklist", async () => {
  const ready = { ...admin, role: "member", agent: true, issueVms: true };
  expect((await overview(Response.json(ready))).checklist).toBeNull();
});

test("a failed setup request leaves Overview visible without the checklist", async () => {
  const { document, checklist } = await overview(new Response(null, { status: 503 }));
  expect(document.querySelector("h1")?.textContent).toBe("Overview");
  expect(checklist).toBeNull();
});

test("an admin of a workspace with no Linear sets up with GitHub and starts the first work here", async () => {
  const ready = { ...admin, linear: false, issueVms: true, agent: true };
  const { checklist } = await overview(Response.json(ready));
  const titles = [...(checklist?.querySelectorAll(".setup-step-title") ?? [])].map(
    (b) => b.textContent,
  );
  expect(titles).toEqual([
    "Sign in with GitHub",
    "Connect the GitHub App and choose repositories",
    "Set up issue VMs",
    "Add your agent account",
    "Start your first work",
  ]);
  expect(checklist?.textContent).not.toContain("Linear");
  const next = checklist?.querySelector('[aria-current="step"]');
  expect(next?.querySelector(".setup-step-title")?.textContent).toBe("Start your first work");
  expect(next?.querySelector("a")?.getAttribute("href")).toBe("/issues");
});

test("members get one existing sign-in link per unmet requirement even after starting work", async () => {
  const member = { ...admin, role: "member", agent: true, delegated: true, issueVms: true };
  const accountNeeds = [
    { agent: "claude", type: "api_key", state: "wrong_type" },
    { agent: "codex", type: "subscription", state: "expired" },
    { agent: "opencode", type: "either", state: "missing" },
  ];
  const { checklist } = await overview(Response.json({ ...member, accountNeeds }));
  expect(checklist?.querySelectorAll('a[href="/settings/agent-accounts"]')).toHaveLength(3);
  expect(checklist?.textContent).toContain("Connect Claude");
  expect(checklist?.textContent).toContain("different sign-in type. Sign in with an API key.");
  expect(checklist?.textContent).toContain("expired. Sign in with a subscription.");
  expect(checklist?.textContent).toContain("Connect OpenCode");
  expect(checklist?.textContent).not.toContain("Add your agent account");
  expect((await overview(Response.json({ ...member, accountNeeds: [] }))).checklist).toBeNull();
});

test("when the workspace pays, nobody is asked for an agent account", async () => {
  const pays = { ...admin, issueVms: true, workspacePays: true };
  const forAdmin = await overview(Response.json(pays));
  expect(forAdmin.checklist?.textContent).not.toContain("agent account");
  expect(forAdmin.checklist?.querySelector('[aria-current="step"]')?.textContent).toContain(
    "Delegate your first issue",
  );
  const member = { ...pays, role: "member" };
  const forMember = await overview(Response.json(member));
  expect(forMember.checklist?.textContent).toBe("Your workspace pays for agent work.");
  expect(forMember.checklist?.querySelector("a")).toBeNull();
  for (const [issueVmAllowance, hint] of [
    [true, "waits until an admin sets up issue VMs"],
    [false, "You have no issue VM allowance"],
  ] as const) {
    const waiting = await overview(Response.json({ ...member, issueVms: false, issueVmAllowance }));
    expect(waiting.checklist?.textContent).toContain(hint);
  }
  const started = await overview(Response.json({ ...member, delegated: true }));
  expect(started.checklist).toBeNull();
});

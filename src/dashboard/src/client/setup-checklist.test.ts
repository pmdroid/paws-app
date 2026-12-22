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
  ownRunner: false,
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

test("an admin can set up issue VMs or add a personal runner when compute is next", async () => {
  const { checklist } = await overview(Response.json(admin));
  const next = checklist?.querySelector('[aria-current="step"]');
  expect(next?.querySelector(".setup-step-title")?.textContent).toBe("Set up issue VMs");
  const [alternative, action] = next?.querySelectorAll("a") ?? [];
  expect(action?.getAttribute("href")).toBe("/workspace/issue-vms");
  expect(action?.textContent).toBe("Set up VMs");
  expect(alternative?.textContent).toBe("Or add a personal runner");
  expect(alternative?.getAttribute("href")).toBe("/runners");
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

test("a member sees only the agent account step and waits if compute is unavailable", async () => {
  const { checklist } = await overview(Response.json({ ...admin, role: "member", github: false }));
  expect(checklist?.querySelectorAll("li")).toHaveLength(1);
  const step = checklist?.querySelector("li");
  expect(step?.querySelector(".setup-step-title")?.textContent).toBe("Add your agent account");
  expect(step?.querySelector("a")?.getAttribute("href")).toBe("/settings/agent-accounts");
  expect(step?.textContent).toContain("Your issues wait until an admin sets up issue VMs.");
});

test("a member with an agent account sees no checklist", async () => {
  const { checklist } = await overview(Response.json({ ...admin, role: "member", agent: true }));
  expect(checklist).toBeNull();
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

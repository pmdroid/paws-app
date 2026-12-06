import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { OVERVIEW_API_PATH, SETUP_API_PATH, type SetupResponse } from "../contract";
import { emptyOverview } from "../live/overview";
import { createPageLoader } from "./page-loader";
import { render } from "./render";
import { createResourceReader } from "./resource-reader";

const admin: SetupResponse = {
  role: "admin",
  github: true,
  issueVms: false,
  ownRunner: false,
  agent: false,
  delegated: false,
};

async function overview(setup: SetupResponse | Response | Error) {
  const route = { view: "overview" } as const;
  const pages = createPageLoader({
    reader: () => "viewer",
    signedIn: async () => true,
    alerts: async () => [],
    resources: createResourceReader(async (path) => {
      if (path === OVERVIEW_API_PATH) return Response.json(emptyOverview());
      expect(path).toBe(SETUP_API_PATH);
      if (setup instanceof Error) throw setup;
      return setup instanceof Response ? setup : Response.json(setup);
    }),
  });
  expect(await pages.load(route)).toBe("applied");
  const { content, banner } = render({
    ...pages.data,
    route,
    phase: "ready",
    error: null,
    engineUrl: null,
  });
  const { document } = new Window();
  document.body.innerHTML = banner + content;
  return { document, checklist: document.querySelector("[data-setup-checklist]") };
}

test("an admin can set up issue VMs or add a personal runner when compute is next", async () => {
  const { checklist } = await overview(admin);
  const next = checklist?.querySelector('[aria-current="step"]');
  expect(checklist?.querySelectorAll("li")).toHaveLength(5);
  expect(next?.querySelector("b")?.textContent).toBe("Set up issue VMs");
  const [action, alternative] = next?.querySelectorAll("a") ?? [];
  expect(action?.getAttribute("href")).toBe("/workspace/issue-vms");
  expect(alternative?.textContent).toBe("Or add a personal runner");
  expect(alternative?.getAttribute("href")).toBe("/runners");
  expect(alternative?.classList.contains("btn")).toBe(false);
});

test.each([{ issueVms: true }, { ownRunner: true }])(
  "an admin with compute ready moves on to the agent account (%j)",
  async (compute) => {
    const { checklist } = await overview({ ...admin, ...compute });
    expect(checklist?.querySelector('[aria-current="step"] b')?.textContent).toBe(
      "Add your agent account",
    );
    expect(checklist?.textContent).not.toContain("Enroll a runner");
    expect(checklist?.querySelector('a[href="/runners"]')).toBeNull();
  },
);

test("a member sees only the agent account step and waits if compute is unavailable", async () => {
  const { checklist } = await overview({ ...admin, role: "member", github: false });
  expect(checklist?.querySelectorAll("li")).toHaveLength(1);
  const step = checklist?.querySelector("li");
  expect(step?.querySelector("b")?.textContent).toBe("Add your agent account");
  expect(step?.querySelector("a")?.getAttribute("href")).toBe("/settings/agent-accounts");
  expect(step?.textContent).toContain("The Claude or Codex account your issues run on.");
  expect(step?.textContent).toContain("Your issues wait until an admin sets up issue VMs.");
});

test("a member with an agent account sees no checklist", async () => {
  const { checklist } = await overview({ ...admin, role: "member", agent: true });
  expect(checklist).toBeNull();
});

test.each([new Response(null, { status: 503 }), new Error("Offline")])(
  "a failed setup request leaves Overview visible without the checklist",
  async (failure) => {
    const { document, checklist } = await overview(failure);
    expect(document.querySelector("h1")?.textContent).toBe("Overview");
    expect(checklist).toBeNull();
  },
);

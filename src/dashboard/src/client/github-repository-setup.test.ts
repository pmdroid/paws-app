import { afterEach, beforeEach, expect } from "bun:test";
import { waitFor } from "../../../../test/wait-for";
import { domEnvironment } from "./dom-environment";
import { initializeGitHubRepositorySetup } from "./github-repository-setup";
import { settingsPageShown } from "./settings-loads";
import { initializeWorkspaceGitHub } from "./workspace-github";

const environment = domEnvironment("http://127.0.0.1:8787/dashboard/settings/integrations", [
  "window",
  "document",
  "sessionStorage",
  "HTMLElement",
  "Event",
]);
const test = environment.test;
const realFetch = globalThis.fetch;
let puts: unknown[];

beforeEach(() => {
  puts = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function serve(status: string, setup: Record<string, unknown>) {
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (String(url) === "/api/workspaces/github-app") return Response.json({ configured: true });
    if (String(url) === "/api/workspaces/github-connect")
      return Response.json({ status, repositoryCount: 2, lastDelivery: null });
    if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)));
    return Response.json(setup);
  }) as typeof fetch;
}

async function mount(ready: (root: Element) => unknown, member = false) {
  const root = environment.window.document.createElement("div");
  environment.window.document.body.append(root as never);
  if (member) initializeWorkspaceGitHub(root as unknown as HTMLElement, "t");
  else initializeGitHubRepositorySetup(root as unknown as HTMLElement, "t");
  settingsPageShown("integrations");
  await waitFor(() => ready(root as unknown as Element), { what: "the GitHub section to load" });
  return root;
}

test("a connected workspace shows the Connected badge and the cached selector without sign-in or refresh", async () => {
  serve("connected", {
    signedIn: true,
    cached: true,
    installationId: "7",
    repositories: [
      { repository: "acme/api", private: true },
      { repository: "acme/web", private: false },
    ],
    teams: [{ id: "t1", name: "Core", key: "COR" }],
    mappings: [{ repository: "acme/api", teamId: "t1" }],
    refreshedAt: Date.now(),
  });
  const root = await mount((section) => section.querySelector("[data-badge] .pill"));
  expect(root.querySelector("[data-badge] .pill")?.textContent).toBe("Connected");
  expect(root.querySelector("[data-badge]")?.textContent).toContain("acme");
  expect(root.querySelector("[data-status]")?.textContent).toContain("Updated just now.");
  expect(root.querySelector("[data-login],[data-refresh],[data-install]")).toBeNull();
  expect(root.textContent).not.toContain("Signed in as");
  const boxes = [
    ...(root as unknown as HTMLElement).querySelectorAll<HTMLInputElement>('input[name="mapping"]'),
  ];
  expect(boxes.map((box) => [box.dataset.repository, box.checked])).toEqual([
    ["acme/api", true],
    ["acme/web", false],
  ]);
  boxes[1]!.click();
  root
    .querySelector("form")!
    .dispatchEvent(
      new environment.window.Event("submit", { bubbles: true, cancelable: true }) as never,
    );
  await waitFor(
    () => root.querySelector("[data-feedback]")?.textContent === "Repository access saved.",
    { what: "the repository access save" },
  );
  expect(puts).toEqual([
    {
      installationId: "7",
      mappings: [
        { repository: "acme/api", teamId: "t1" },
        { repository: "acme/web", teamId: "t1" },
      ],
    },
  ]);
});

test("a workspace without GitHub keeps Sign in with GitHub", async () => {
  serve("needs_connection", { signedIn: false, mappings: [] });
  const root = await mount(
    (section) =>
      section.querySelector("[data-status]")?.textContent ===
      "Sign in with GitHub to choose your repositories.",
  );
  expect(root.querySelector("[data-login]")?.textContent).toBe("Sign in with GitHub");
  expect(root.querySelector("[data-badge] .pill")).toBeNull();
});

test("a member of a connected workspace sees the badge and the mapped repositories read-only", async () => {
  serve("connected", {
    repositories: [
      { repository: "acme/api", teamId: "t1" },
      { repository: "acme/api", teamId: "t2" },
      { repository: "acme/web", teamId: "t1" },
    ],
  });
  const root = await mount(
    (section) => section.querySelector("[data-github-repositories] li"),
    true,
  );
  expect(root.querySelector("[data-github-status] .pill")?.textContent).toBe("Connected");
  expect(root.querySelector("[data-github-status]")?.textContent).toContain("acme");
  expect(
    [...root.querySelectorAll("[data-github-repositories] li")].map((li) => li.textContent),
  ).toEqual(["acme/api", "acme/web"]);
  expect(
    root.querySelector("input, select, [data-github-refresh], [data-github-connect]"),
  ).toBeNull();
});

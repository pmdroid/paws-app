import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { initializeCodeHostRepositories, type SetupHost } from "./code-host-repositories";
import { unmountReactRoots } from "./react-roots";

const GLOBALS = ["window", "document", "sessionStorage", "HTMLElement", "Event"];
const GITHUB: SetupHost = {
  id: "code-host:github",
  label: "GitHub",
  app: "GitHub App",
  hosts: ["github.com"],
  permissionsUrl: "https://github.com/settings/installations",
};
const FORGE: SetupHost = {
  id: "code-host:forge",
  label: "Forge",
  app: "Forge connection",
  hosts: ["forge.example"],
  permissionsUrl: null,
};
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let puts: unknown[];

beforeEach(() => {
  window = new Window({
    url: "http://127.0.0.1:8787/dashboard/workspace/plugins/code-host/github",
  });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  puts = [];
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function serve(status: string, setup: Record<string, unknown>) {
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (String(url) === "/api/workspaces/github-connect")
      return Response.json({ status, repositoryCount: 2, lastDelivery: null });
    if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)));
    return Response.json(setup);
  }) as typeof fetch;
}

async function mount(localOwner = false, host = GITHUB, setup = false) {
  const root = window.document.createElement("div");
  if (setup) root.setAttribute("data-setup-github", "");
  window.document.body.append(root as never);
  initializeCodeHostRepositories(root as unknown as HTMLElement, "t", host, localOwner);
  for (
    let i = 0;
    i < 20 && !root.querySelector("form, [data-login], [data-install], [data-signin]");
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 5));
  return root;
}

test("a connected workspace shows Connected and the cached selector without sign-in or refresh", async () => {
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
  const root = await mount();
  expect(root.querySelector("[data-status] .ds-status")?.textContent).toBe("Connected · acme");
  expect(root.querySelector("[data-status] .settings-ok .ds-glyph")).not.toBeNull();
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
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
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

test("without Linear each repository is offered to every member, not to Linear teams", async () => {
  serve("connected", {
    signedIn: true,
    cached: true,
    installationId: "7",
    repositories: [
      { repository: "acme/api", private: true },
      { repository: "acme/web", private: false },
    ],
    teams: [{ id: "w1", name: "Paws", key: "" }],
    mappings: [{ repository: "acme/api", teamId: "w1" }],
    refreshedAt: Date.now(),
  });
  const root = await mount();
  expect(root.textContent).not.toContain("Linear");
  expect(root.querySelector("th:last-child")?.textContent).toBe("Available to");
  const boxes = [
    ...(root as unknown as HTMLElement).querySelectorAll<HTMLInputElement>('input[name="mapping"]'),
  ];
  expect(boxes.map((box) => box.parentElement?.textContent)).toEqual([
    "Every member",
    "Every member",
  ]);
  boxes[1]!.click();
  root
    .querySelector("form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(puts).toEqual([
    {
      installationId: "7",
      mappings: [
        { repository: "acme/api", teamId: "w1" },
        { repository: "acme/web", teamId: "w1" },
      ],
    },
  ]);
});

test("a workspace without GitHub keeps Sign in with GitHub", async () => {
  serve("needs_connection", { signedIn: false, mappings: [] });
  const root = await mount();
  expect(root.querySelector("[data-login]")?.textContent).toBe("Sign in with GitHub");
  expect(root.querySelector("[data-status] .ds-status")?.textContent).toBe("Not connected");
});

test("an unavailable connection is a calm row that keeps both ways on", async () => {
  globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
  const root = await mount();
  expect(root.querySelector("[data-status]")?.textContent).toBe("GitHub connection unavailable");
  expect(root.querySelector("[data-status] .ds-glyph-human")).not.toBeNull();
  expect([...root.querySelectorAll("[data-actions] button")].map((b) => b.textContent)).toEqual([
    "Sign in with GitHub",
    "Refresh repositories",
  ]);
});

test("a reason from the server shows under the unavailable connection", async () => {
  globalThis.fetch = (async () =>
    Response.json(
      { error: "GitHub is over its limit." },
      { status: 503 },
    )) as unknown as typeof fetch;
  const root = await mount();
  expect(root.querySelector("[data-status] .ds-hint")?.textContent).toBe(
    "GitHub is over its limit.",
  );
});

test("more than one page of repositories can be paged and searched", async () => {
  serve("needs_repositories", {
    signedIn: true,
    login: "aisha",
    installationId: "7",
    installations: [{ id: "7", account: "acme" }],
    repositories: Array.from({ length: 30 }, (_, i) => ({
      repository: `acme/repo-${String(i).padStart(2, "0")}`,
      private: true,
    })),
    teams: [{ id: "t1", name: "Core", key: "COR" }],
    mappings: [],
  });
  const root = (await mount()) as unknown as HTMLElement;
  const shown = () => root.querySelectorAll("tbody tr").length;
  expect(root.querySelector("[data-status]")?.textContent).toContain("Signed in as @aisha.");
  expect([shown(), root.querySelector("[data-page]")?.textContent]).toEqual([
    25,
    "1–25 of 30 repositories",
  ]);
  root.querySelector<HTMLButtonElement>("[data-next]")!.click();
  expect(shown()).toBe(5);
  const search = root.querySelector<HTMLInputElement>('[name="repositorySearch"]')!;
  search.value = "repo-07";
  search.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  expect(shown()).toBe(1);
  expect(root.querySelector<HTMLElement>("[data-paging]")!.hidden).toBe(true);
  search.value = "nothing";
  search.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  expect(root.querySelector("[data-repository-rows]")?.textContent).toBe(
    "No matching repositories.",
  );
});

test("a stale installation starts authorized reconnect with the workspace CSRF token", async () => {
  const authorizationUrl = "https://github.com/login/oauth/authorize?state=reconnect";
  const requests: RequestInit[] = [];
  const navigated = Promise.withResolvers<string>();
  const assign = spyOn(window.location, "assign").mockImplementation((url) => {
    navigated.resolve(String(url));
  });
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (String(url) === "/api/workspaces/repository-setup")
      return Response.json({ reconnect: { installationId: "2" } });
    if (String(url) === "/api/workspaces/github-connect" && init?.method === "POST") {
      requests.push(init);
      return Response.json({ authorizationUrl });
    }
    return Response.json({ status: "needs_connection" });
  }) as typeof fetch;

  try {
    await mount();
    expect(await navigated.promise).toBe(authorizationUrl);
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]?.headers).get("x-paws-csrf")).toBe("t");
    expect(JSON.parse(String(requests[0]?.body))).toEqual({ installationId: "2" });
  } finally {
    assign.mockRestore();
  }
});

test("a missing installation offers the GitHub App install link", async () => {
  const installationUrl = "https://github.com/apps/fixture-paws/installations/new";
  serve("needs_installation", { installationUrl });
  const root = await mount();
  const link = root.querySelector("[data-install]");
  expect(link?.textContent).toBe("Install the GitHub App");
  expect(link?.getAttribute("href")).toBe(installationUrl);
  expect(root.querySelector("form, [data-login]")).toBeNull();
});

test("an expired session reopens a local Paws or offers GitHub sign-in", async () => {
  globalThis.fetch = (async () =>
    Response.json({
      status: "needs_connection",
      requiresSignIn: true,
    })) as unknown as typeof fetch;
  const root = await mount();
  expect(root.querySelector("[data-signin]")?.getAttribute("href")).toBe("/auth/github");
  const local = await mount(true);
  const reopen = local.querySelector("[data-signin]");
  expect(reopen?.getAttribute("href")).toBe("/dashboard/workspace/plugins/code-host/github");
  expect(reopen?.textContent).toBe("Open this page again");
});

test("a repository without access is named, with a link to change it", async () => {
  globalThis.fetch = (async (url: URL | string) =>
    Response.json(
      String(url) === "/api/workspaces/github-connect"
        ? {
            status: "needs_connection",
            withoutAccess: [
              { repository: "acme/api", missingPermissions: ["Checks"] },
              { repository: "acme/old", missingPermissions: [] },
            ],
          }
        : { signedIn: false, mappings: [] },
    )) as typeof fetch;
  const root = await mount();
  const access = root.querySelector("[data-access]")!;
  expect([...access.querySelectorAll(".ds-status")].map((entry) => entry.textContent)).toEqual([
    "acme/api: the GitHub App needs Read and write access to Checks",
    "acme/old: the GitHub App has no access",
  ]);
  expect(access.querySelector("a")?.textContent).toBe("Change permissions on GitHub");
  expect(access.querySelector("a")?.getAttribute("href")).toBe(GITHUB.permissionsUrl);
});

test("the saved repositories stay on the page while GitHub doesn't answer", async () => {
  globalThis.fetch = (async (url: URL | string) =>
    String(url) === "/api/workspaces/repositories"
      ? Response.json({
          repositories: [
            { repository: "acme/api", teamId: "t1" },
            { repository: "acme/web", teamId: "t1" },
          ],
        })
      : Response.json({ error: "GitHub didn't answer." }, { status: 502 })) as typeof fetch;
  const root = await mount();
  expect(root.querySelector("[data-status]")?.textContent).toContain("GitHub didn't answer.");
  expect(
    [...root.querySelectorAll("[data-saved-repositories] li")].map((entry) => entry.textContent),
  ).toEqual(["acme/api", "acme/web"]);
  expect(root.querySelector("form")).toBeNull();
});

test("a code host with another name offers its repositories on the same screen", async () => {
  serve("needs_repositories", {
    signedIn: true,
    login: "aisha",
    installationId: "7",
    installations: [{ id: "7", account: "acme" }],
    repositories: [{ repository: "acme/api", private: true }],
    teams: [{ id: "t1", name: "Core", key: "" }],
    mappings: [],
  });
  const root = await mount(false, FORGE);
  expect(root.querySelector("tbody")?.textContent).toContain("acme/api");
  expect(root.textContent).toContain("Paws opens pull requests with its Forge connection.");
  expect(root.querySelector("[data-login]")?.textContent).toBe("Switch Forge account");
  expect(root.textContent).not.toContain("GitHub");
});

test("a link outside the code host's own sites is refused", async () => {
  serve("needs_installation", { installationUrl: "https://github.com/apps/x/installations/new" });
  const root = await mount(false, FORGE);
  expect(root.querySelector("[data-install]")).toBeNull();
  expect(root.querySelector("[data-status]")?.textContent).toContain(
    "Forge connection unavailable",
  );
});

test("setup keeps repository access in full-width rows and reopens the connection on reauthorization", async () => {
  serve("connected", {
    signedIn: true,
    cached: true,
    installationId: "7",
    repositories: [{ repository: "acme/web", private: false }],
    teams: [{ id: "t1", name: "Core", key: "COR" }],
    mappings: [],
  });
  const root = (await mount(false, GITHUB, true)) as unknown as HTMLElement;
  const panel = root.querySelector("details")!;
  expect(panel.open).toBeFalse();
  expect(panel.querySelector("[data-status]")?.textContent).toContain("Connected");
  expect(root.querySelector("[data-repository-rows] .ds-setting")?.textContent).toContain(
    "acme/web",
  );
  const mapping = root.querySelector<HTMLInputElement>('[name="mapping"]')!;
  mapping.click();
  expect(root.querySelector("[data-selection]")?.textContent).toBe("1 repository selected");
  globalThis.fetch = (async (_url: URL | string) =>
    Response.json(
      { code: "reauth_required", error: "Sign in again" },
      { status: 401 },
    )) as typeof fetch;
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await window.happyDOM.waitUntilComplete();
  expect(panel.open).toBeTrue();
  expect(panel.querySelector("[data-signin]")).not.toBeNull();
});

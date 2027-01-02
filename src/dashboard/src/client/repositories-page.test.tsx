import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import type { RepositoryChecksView, RepositoryProblem } from "../repository-checks";
import { unmountReactRoots } from "./react-roots";
import type { ViewStatus } from "./issue-tracker";
import { ProjectRepositories, RepositoriesPage } from "./repositories-page";
import { ProjectsPage } from "./projects-page";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "requestAnimationFrame"] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const VIEW: RepositoryChecksView = {
  repository: "acme/web",
  mainCommit: "4f0c2d19aa",
  policyDigest: "sha256:1",
  checks: [
    {
      id: "test",
      kind: "command",
      file: ".agents/closeout.yaml",
      paths: ["src/**"],
      except: ["src/**/*.md"],
      skippedBy: ["docs"],
      addedBy: [],
    },
    {
      id: "site/e2e",
      kind: "command",
      file: "apps/site/checks.yaml",
      after: ["test"],
      optional: true,
      skippedBy: [],
      addedBy: ["docs"],
    },
  ],
  routes: [{ name: "small-docs", profile: "docs" }],
};
let window: Window;
let root: HTMLElement;
let calls: string[];
let answer: (path: string) => Response;

beforeEach(() => {
  window = new Window({ url: "https://paws.example.test/dashboard/repositories" });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  root = document.body.appendChild(document.createElement("div"));
  calls = [];
  globalThis.fetch = (async (path: string) => {
    calls.push(path);
    return answer(path);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const text = () => root.textContent ?? "";
const shows = (part: string) => waitFor(() => text().includes(part), { what: part });
function open(repository: string | null, view?: Partial<RepositoryChecksView>) {
  if (view) answer = () => Response.json({ ...VIEW, ...view });
  renderMarkup(root, <RepositoriesPage repository={repository} />, { preserveEdits: false });
}

test("groups checks into stages and identifies the file that defines each one", async () => {
  open("acme/web", {});
  await shows("site/e2e");
  const sections = [...root.querySelectorAll("section[aria-label]")];
  expect(sections.map((entry) => entry.getAttribute("aria-label"))).toEqual([
    "Preview",
    "Commands",
  ]);
  const check = (id: string) => root.querySelector(`[data-check="${id}"]`)!.textContent;
  expect(check("test")).toContain("Source.agents/closeout.yaml");
  expect(check("test")).toContain("Skipped by profiledocs");
  expect(check("test")).toContain("Applies tosrc/**Excludessrc/**/*.md");
  expect(check("site/e2e")).toContain("Sourceapps/site/checks.yaml");
  expect(check("site/e2e")).toContain("Optional");
  expect(check("site/e2e")).toContain("RequirestestAdded by profiledocs");
});

const policy = { probes: 0, preparation: [], profiles: [], groups: [] };

test("the pipeline locates each command and summarizes mixed execution", async () => {
  open("acme/web", {
    policy: { ...policy, probes: 3 },
    checks: [{ ...VIEW.checks[0]!, runInCi: true }, VIEW.checks[1]!],
  });
  await shows("Runner and CI");
  expect(root.querySelector(".pipe-control [aria-live]")?.textContent).toBe(
    "2 Closeout checks · 0 setup · 3 probes",
  );
  const ci = root.querySelector('[data-check="test"]')!;
  expect(ci.querySelector("summary")?.textContent).toContain("CI");
  expect(ci.textContent).toContain("ExecutionPull request CI");
  expect(root.querySelector('[data-check="site/e2e"]')?.textContent).toContain("ExecutionRunner");
});

test("local folders always execute commands on the runner", async () => {
  open("_local/app", {
    policy,
    folder: { name: "app", branch: "main" },
    checks: [{ ...VIEW.checks[0]!, runInCi: true }],
  });
  await shows("Test locationRunner");
  expect(text()).not.toContain("Pull request CI");
  expect(root.querySelector('[data-check="test"] summary')?.textContent).not.toContain("CI");
});

test("a pipeline with only CI commands reports pull request CI", async () => {
  open("acme/web", { policy, checks: [{ ...VIEW.checks[0]!, runInCi: true }] });
  await shows("Test locationPull request CI");
});

test("shows an invalid policy's message, and says when there is no policy", async () => {
  open("acme/web", { checks: [], policyDigest: null, error: "items must be a list" });
  await shows("items must be a list");
  expect(text()).not.toContain("has no checks");
  expect(root.querySelector("form")).toBeNull();
  open("acme/api", { repository: "acme/api", checks: [], policyDigest: null });
  await shows("This repository has no checks.");
});

const PAWS = ".agents/paws.yaml";
const CLOSEOUT = ".agents/closeout.yaml";

/* Why: Each error names the other file or another kind, so a page that reads it marks the wrong one. */
test.each<[RepositoryProblem, string, { flag: string; why: string; review: string }]>([
  [
    { file: PAWS, kind: "missing" },
    "closeout.yaml has no ci_fix_attempts",
    { flag: "Missing policy", why: "Review policy", review: "paws.yaml" },
  ],
  [
    { file: PAWS, kind: "invalid" },
    "Use run_in in .agents/closeout.yaml, which is missing",
    { flag: "Invalid policy", why: "Review policy", review: "paws.yaml" },
  ],
  [
    { file: PAWS, kind: "invalid", setting: "ci_fix_attempts" },
    "the value is missing",
    { flag: "Invalid policy", why: "Invalid CI fix limit", review: "paws.yaml" },
  ],
  [
    { file: CLOSEOUT, kind: "invalid" },
    ".agents/paws.yaml is missing ci_fix_attempts",
    { flag: "Invalid policy", why: "Review policy", review: "closeout.yaml" },
  ],
  [
    { file: CLOSEOUT, kind: "unreadable" },
    "paws.yaml is missing",
    { flag: "Invalid policy", why: "Review policy", review: "closeout.yaml" },
  ],
  [
    { file: PAWS, kind: "install" },
    "closeout.yaml is missing",
    { flag: "Invalid policy", why: "Review policy", review: "paws.yaml" },
  ],
])("%j is shown from its fields", async (problem, error, { flag, why, review }) => {
  const digest = problem.file === CLOSEOUT ? null : VIEW.policyDigest;
  const broken = { ...VIEW, checks: [], policyDigest: digest, error, problem };
  answer = (path) =>
    Response.json(path === "/api/repositories" ? { repositories: ["acme/web"] } : broken);
  let status: ViewStatus | null = null;
  const draw = (page: Parameters<typeof renderMarkup>[1]) =>
    renderMarkup(root, page, { preserveEdits: false });
  const summary = (next: ViewStatus | null) => void (status = next);

  draw(<RepositoriesPage key="list" repository={null} summary={summary} />);
  await shows(flag);
  await waitFor(() => status?.detail !== undefined, { what: "the summary" });
  expect(root.querySelector(".repo-count")?.textContent).toBe(why);
  expect(status).toMatchObject({ label: "1 invalid policy", detail: `Review ${review}` });

  draw(<ProjectRepositories key="project" repositories={["acme/web"]} />);
  await shows(`Work paused · ${why}`);
  expect(root.querySelector(".repo-flag")?.textContent).toBe(flag);

  draw(<RepositoriesPage key="one" repository="acme/web" summary={summary} />);
  await shows("Policy needs attention");
  expect(text()).toContain(error);
  await waitFor(() => status?.label === "Invalid policy", { what: "the summary" });
  expect(status).toMatchObject({ label: "Invalid policy", detail: `Review ${review}` });
  const files = [...root.querySelectorAll("aside div.file-link")].map((row) => [
    row.firstChild?.textContent,
    row.querySelector(".repo-flag")?.textContent,
  ]);
  expect(files).toEqual([
    ["paws.yaml", problem.file === PAWS ? "Invalid policy" : "Ready"],
    ["closeout.yaml", problem.file === CLOSEOUT ? "Invalid policy" : "Ready"],
  ]);
});

test("marks a check whose plugin is missing", async () => {
  const hold = "blackbox needs the black-box-verifier plugin, which isn't installed.";
  const plugin = { id: "black-box-verifier", label: "black-box-verifier", hold };
  open("acme/web", {
    checks: [{ ...VIEW.checks[0]!, id: "blackbox", kind: "verify", plugin }],
  });
  await shows("Holds work");
  expect(text()).toContain(hold);
});

test("previews a change and says why a check doesn't run", async () => {
  answer = (path) =>
    Response.json(
      path.includes("?paths=")
        ? {
            ...VIEW,
            preview: {
              checks: [
                { id: "test", runs: false, reason: "skipped by profile docs of route small-docs" },
                { id: "site/e2e", runs: true },
              ],
            },
          }
        : VIEW,
    );
  open("acme/web");
  await shows("Which checks would run?");
  expect(root.querySelector(".repo-preview [role=tooltip]")?.textContent).toContain(
    "max_lines and minChangedLines aren't checked",
  );
  expect(root.querySelector(".repo-preview .ds-hint")?.textContent).toContain(
    "skips checks that need line counts",
  );
  root.querySelector("textarea")!.value = "docs/a.md\ndocs/b.md";
  root.querySelector<HTMLSelectElement>("select[name=route]")!.value = "small-docs";
  root
    .querySelector("form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await shows("skipped by profile docs of route small-docs");
  expect(calls.at(-1)).toBe(
    "/api/repositories/acme/web/checks?paths=docs%2Fa.md&paths=docs%2Fb.md&route=small-docs&policy=1",
  );
  expect(root.querySelector('[data-preview="site/e2e"]')?.getAttribute("data-active")).toBe("true");
  expect(root.querySelector('[data-preview="test"]')?.getAttribute("data-active")).toBe("false");
});

test("lists repositories, and shows why one can't be opened", async () => {
  answer = () => Response.json({ repositories: ["acme/web"] });
  open(null);
  await shows("acme/web");
  expect(root.querySelector("a")!.getAttribute("href")).toBe("/repositories/acme/web");
  answer = () => Response.json({ error: "Paws has no such repository for you." }, { status: 404 });
  open("acme/secret");
  await shows("Paws has no such repository for you.");
});

test("a failed read can be tried again, on the first load and in the preview", async () => {
  const busy = () => Response.json({ error: "Paws can't read main right now." }, { status: 503 });
  answer = busy;
  open("acme/web");
  await shows("can't read main");
  answer = () => Response.json({ ...VIEW, rulecheck: "enforce" });
  root.querySelector("button")!.click();
  await shows("Which checks would run?");
  expect(text()).toContain("work waits until it passes");
  expect(text()).not.toContain("can't read main");
  answer = busy;
  root.querySelector("textarea")!.value = "docs/a.md";
  const submit = () =>
    root
      .querySelector("form")!
      .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  submit();
  await shows("can't read main");
  answer = () => Response.json({ ...VIEW, preview: { checks: [{ id: "test", runs: true }] } });
  submit();
  await waitFor(
    () => root.querySelector('[data-preview="test"]')?.getAttribute("data-active") === "true",
    { what: "the retried check runs" },
  );
  expect(text()).toContain("For docs/a.md:");
});

function projects(admin: boolean, folders?: { id: string; name: string; branch: string }[]) {
  const data: Record<string, unknown> = {
    "/api/setup": { role: admin ? "admin" : "member", local: true },
    "/api/repositories": { repositories: [] },
    "/api/work": { canStart: false, reason: "No runner available" },
    "/api/agents": { agents: [] },
    "/api/runners/issue-vms": { allowance: null },
    "/api/settings/vm-providers": { plugins: [] },
    "/api/local-repositories": { folders: folders ?? [] },
  };
  answer = (path) => Response.json(data[path] ?? null);
  renderMarkup(root, <ProjectsPage admin={admin} />, { preserveEdits: false });
}

test("Projects offers no workspace controls or folder discovery to members", async () => {
  projects(false);
  await shows("No projects yet");
  expect(text()).toContain("Your workspace admin");
  expect(text()).not.toContain("Add project");
  expect(root.querySelector('a[href*="workspace"]')).toBeNull();
  expect(calls).not.toContain("/api/local-repositories");
  expect(calls).not.toContain("/api/settings/vm-providers");
  expect(root.querySelector(".project-runner-button")).toBeNull();
});

test("Projects lists personal folders when a missing runner hides start options", async () => {
  projects(true, [{ id: "local:123", name: "atlas", branch: "main" }]);
  await shows("atlas");
  expect(text()).toContain("main · Local folder");
  expect(text()).toContain("No runner available");
  expect(calls).toContain("/api/local-repositories");
  expect(text()).not.toContain("local:123");
});

test("cancelling Add project does not change setup or register a folder", async () => {
  projects(true);
  await shows("No projects yet");
  const initial = [...calls];
  root.querySelector<HTMLButtonElement>(".project-primary")!.click();
  await shows("Inspect project");
  const cancel = [...root.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  );
  cancel!.click();
  await shows("No projects yet");
  expect(calls).toEqual(initial);
});

test("runner preparation loads on an admin’s explicit request without enrolling a host", async () => {
  projects(true);
  await shows("No projects yet");
  expect(calls).not.toContain("/api/settings/vm-providers");
  root.querySelector<HTMLButtonElement>(".project-runner-button")!.click();
  await shows("This Linux machine");
  await waitFor(() => calls.includes("/api/settings/vm-providers"), { what: "provider list" });
  expect(calls).not.toContain("/api/runners/enrollments");
});

test("tracker projects are fetched after choosing a target, and saved with their own identity", async () => {
  projects(true, [{ id: "local:123", name: "atlas", branch: "main" }]);
  await shows("Issue routing");
  expect(calls).not.toContain("/api/work/project-routes");
  let save: unknown;
  globalThis.fetch = (async (path: string, input: RequestInit) => {
    calls.push(path);
    if (input.method === "PUT") {
      save = JSON.parse(String(input.body));
      return Response.json({ revision: 4 });
    }
    return Response.json({
      source: "source",
      label: "Tracker",
      installId: "install",
      connectedAt: 12,
      revision: 3,
      next: null,
      projects: [{ id: "project", name: "Platform", repository: null }],
    });
  }) as unknown as typeof fetch;
  root.querySelector<HTMLButtonElement>(".project-list button")!.click();
  await shows("Platform");
  const select = root.querySelector("select")!;
  select.value = "project";
  select.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await shows("Link project");
  [...root.querySelectorAll("button")]
    .find((button) => button.textContent === "Link project")!
    .click();
  await shows("Project linked.");
  expect(save).toEqual({
    source: "source",
    installId: "install",
    connectedAt: 12,
    expectedRevision: 3,
    projectId: "project",
    repository: "local:123",
    enabled: true,
    cursor: null,
  });
  expect(calls).not.toContain("/api/work/proposals");
});

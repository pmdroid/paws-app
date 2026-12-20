import { setSettingsAdmin } from "./settings-pages";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { MergeSettingsView } from "../merge-settings";
import { createMergeSettings } from "./merge-settings";
import { unmountReactRoots } from "./react-roots";

const MERGING: MergeSettingsView = {
  default: { order: "queue", mainMoved: "overlap" },
  ciFixAttempts: 5,
  source: { source: "environment", variable: "PAWS_DEFAULT_CI_FIX_ATTEMPTS" },
};

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { url: string; method: string; body: unknown }[];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: "http://127.0.0.1:8787/settings/merging" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.body.innerHTML = '<div id="page-chrome"></div>';
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: path, method, body });
    if (path !== "/api/settings/merging") throw new Error(`Unexpected request to ${path}`);
    return Response.json({ ...MERGING, ...body });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function mount(invalidate = () => {}): HTMLElement {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(root as never);
  createMergeSettings(invalidate).mount(root, "http://127.0.0.1:8787");
  return root;
}

function setValue(root: HTMLElement, name: string, value: string) {
  const field = root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  field.value = value;
  field.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
}

function submit(root: HTMLElement) {
  root
    .querySelector("#merge-settings-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
}

test("Merging displays the host CI fix count and saves only editable settings", async () => {
  let completed = Promise.withResolvers<void>();
  const root = mount(() => completed.resolve());
  await completed.promise;

  const checks = root.querySelector("#merge-pull-request-checks-group")!;
  expect(checks.querySelector("summary")?.textContent).toContain("5 CI fix attempts");
  expect(checks.querySelector("[data-env-source] .ds-hint")?.textContent).toBe(
    "Set by PAWS_DEFAULT_CI_FIX_ATTEMPTS. Change it in the service environment.",
  );
  expect(checks.textContent).toContain("limits.ci_fix_attempts in paws.yaml overrides it.");
  expect(checks.querySelector("input, select, textarea, button")).toBeNull();

  setValue(root, "default-main", "green");
  completed = Promise.withResolvers<void>();
  submit(root);
  await completed.promise;
  expect(requests.map(({ url, method }) => `${method} ${url}`)).toEqual([
    "GET /api/settings/merging",
    "PUT /api/settings/merging",
  ]);
  expect(requests[1]!.body).toEqual({ default: { order: "queue", mainMoved: "green" } });
  expect(document.querySelector("#merge-feedback [role=status]")?.textContent).toContain(
    "Merging settings saved.",
  );
});

test("drafts survive server validation, and the saved body leaves repository settings and project lanes out", async () => {
  const original = globalThis.fetch;
  let invalid = true;
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/api/settings/merging")) {
      if (init?.method === "PUT") {
        if (invalid) return Response.json({ error: "Merging settings refused" }, { status: 400 });
        return original(url, init);
      }
      return Response.json({
        ...MERGING,
        repositories: { "acme/app": { packages: ["apps/*"], reviewApps: ["review-bot"] } },
        highRiskPaths: [{ repository: "acme/app", paths: ["src/auth/**"] }],
        highRiskRepositories: [
          {
            repository: "acme/app",
            paths: ["src/auth/**"],
            file: { state: "missing", commit: "a" },
          },
        ],
        ignoredComments: [
          { repository: "acme/app", ignoreCommentBots: ["codecov[bot]"], ignoreCommentMarkers: [] },
        ],
        parallelFiles: [{ repository: "acme/app", paths: ["src/a.ts"] }],
        projects: { abc: { lane: "repository" } },
      });
    }
    return original(url, init);
  }) as typeof fetch;
  const root = mount();
  await settle();
  expect(root.querySelector("textarea")).toBeNull();
  expect(root.querySelector("#merge-repository-settings")!.textContent).toBe(
    "Repository merge settings, including how long Paws collects pull request comments, live in merge: in each repository's .agents/paws.yaml.",
  );
  expect(root.querySelector("#project-lane-0")).toBeNull();
  setValue(root, "default-main", "green");
  submit(root);
  await settle();
  expect(document.querySelector("#merge-feedback [role=alert]")?.textContent).toContain(
    "Merging settings refused",
  );
  expect(root.querySelector<HTMLSelectElement>("#default-main")!.value).toBe("green");
  invalid = false;
  submit(root);
  await settle();
  expect(requests.find((request) => request.method === "PUT")?.body).toEqual({
    default: { ...MERGING.default, mainMoved: "green" },
  });
});

test("the conflict hold switch and rule save from the form, and an out-of-range number saves nothing", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/api/settings/merging") && init?.method !== "PUT") {
      requests.push({ url: "/api/settings/merging", method: "GET", body: undefined });
      return Response.json({
        ...MERGING,
        overlapHold: true,
        conflictProneAfter: 2,
        conflictProneDays: 7,
        hotFiles: [
          { repository: "acme/app", path: "src/a.ts", conflicts: 2, items: [], held: true },
        ],
      });
    }
    return original(url, init);
  }) as typeof fetch;
  const root = mount();
  await settle();
  const hold = root.querySelector<HTMLInputElement>('[name="overlap-hold"]')!;
  hold.checked = false;
  hold.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  expect(root.querySelector('[name="hot-hold"]')).toBeNull();
  setValue(root, "merge-conflict-prone-days", "31");
  submit(root);
  await settle();
  expect(requests.filter(({ method }) => method === "PUT")).toEqual([]);
  expect(root.querySelector("#merge-conflict-prone-days-error")!.textContent).toBe(
    "Must be a whole number from 1 to 30",
  );
  setValue(root, "merge-conflict-prone-after", "4");
  setValue(root, "merge-conflict-prone-days", "14");
  submit(root);
  await settle();
  expect(requests.find(({ method }) => method === "PUT")?.body).toMatchObject({
    overlapHold: false,
    conflictProneAfter: 4,
    conflictProneDays: 14,
  });
});

test("a 409 on save shows the API's message and reloads the settings", async () => {
  const message = "Set by PAWS_DEFAULT_CI_FIX_ATTEMPTS. Change it in the service environment.";
  let completed = Promise.withResolvers<void>();
  const root = mount(() => completed.resolve());
  await completed.promise;
  expect(root.querySelector("#merge-pull-request-checks [data-env-source]")).not.toBeNull();
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    if (init.method === "PUT") {
      requests.push({ url: new URL(String(url)).pathname, method: "PUT", body: init.body });
      return Response.json({ error: message }, { status: 409 });
    }
    return original(url, { ...init, method: "GET" });
  }) as typeof fetch;
  setValue(root, "default-main", "green");
  completed = Promise.withResolvers<void>();
  submit(root);
  await completed.promise;
  expect(requests.map(({ method }) => method)).toEqual(["GET", "PUT", "GET"]);
  expect(document.querySelector("#merge-feedback [role=alert]")?.textContent).toBe(message);
  expect(root.querySelector<HTMLSelectElement>('[name="default-main"]')?.value).toBe("overlap");
});

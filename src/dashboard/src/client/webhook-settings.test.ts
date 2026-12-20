import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { settleReactWork } from "./settle-react";
import { createWebhookSettings } from "./webhook-settings";
import type { WebhookSetupInvite } from "./webhook-setup";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";

const ENGINE = "https://paws.example.test";
const EVENT = "question.opened";
const ROOT = "/api/settings/webhooks";
const SECRET = "test-only-creation-secret";
const SETUP_TOKEN = "test-only-setup-token";
const EXPIRY = Date.UTC(2026, 11, 20, 23, 30);
let window: Window;
let restoreFetch: typeof fetch;
let settings: ReturnType<typeof createWebhookSettings>;
let root: HTMLElement;
let subscription: {
  id: string;
  url: string;
  projectId: string | null;
  events: string[];
  enabled: boolean;
  verified: boolean;
  deliveries: unknown[];
} | null;
let failedTest: boolean;
let failedRead: boolean;
let setupView: WebhookSetupInvite | null | undefined;
let failAfterSetup: boolean;
let projects: { id: string; name: string }[];
let calls: { path: string; method: string; body?: unknown; csrf: string | null }[];

beforeEach(() => {
  window = new Window({ url: ENGINE });
  globalThis.window = window as unknown as typeof globalThis.window;
  globalThis.document = window.document as unknown as Document;
  window.document.head.innerHTML = '<meta name="paws-csrf" content="fixture-csrf">';
  root = document.createElement("div");
  document.body.append(root);
  settings = createWebhookSettings();
  subscription = null;
  failedTest = false;
  setupView = undefined;
  failAfterSetup = false;
  failedRead = false;
  projects = [{ id: "p", name: "Sample Project" }];
  calls = [];
  restoreFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ path, method, body, csrf: new Headers(init?.headers).get("x-paws-csrf") });
    if (method === "GET") {
      return failedRead
        ? Response.json({}, { status: 503 })
        : Response.json({
            projects,
            subscriptions: subscription ? [subscription] : [],
            eventTypes: [EVENT],
            setup: setupView,
          });
    }
    if (path === `${ROOT}/setup`) {
      if (method === "DELETE") {
        setupView = null;
        return Response.json({ revoked: true });
      }
      if (setupView) return Response.json({}, { status: 409 });
      const draft = body as Pick<WebhookSetupInvite, "projectId" | "events" | "callbackOrigin">;
      setupView = { ...draft, expiresAt: EXPIRY, state: "issued" };
      if (failAfterSetup) failedRead = true;
      return Response.json({ token: SETUP_TOKEN, expiresAt: EXPIRY }, { status: 201 });
    }
    if (path === ROOT) {
      subscription = {
        id: "sub",
        url: "https://consumer.example.test/events",
        projectId: (body as { projectId: string | null }).projectId,
        events: [EVENT],
        enabled: false,
        verified: false,
        deliveries: [],
      };
      return Response.json({ secret: SECRET, subscription }, { status: 201 });
    }
    if (!subscription) return Response.json({}, { status: 404 });
    if (path.endsWith("/test")) {
      if (failedTest) return Response.json({ error: "private detail" }, { status: 422 });
      subscription.verified = true;
      subscription.deliveries = [
        { eventId: "one", type: "webhook.test", status: "delivered", attemptedAt: 123 },
      ];
    } else if (path.endsWith("/enable")) {
      subscription.enabled = true;
    } else if (path.endsWith("/disable")) {
      subscription.enabled = false;
    } else if (path.endsWith("/rotate")) {
      subscription.enabled = false;
      subscription.verified = false;
      return Response.json({ secret: "new-test-secret", subscription });
    } else if (method === "DELETE") {
      subscription = null;
      return Response.json({ deleted: true });
    }
    return Response.json({ subscription });
  }) as typeof fetch;
});

afterEach(async () => {
  settings.mount(null, null);
  await settleReactWork();
  globalThis.fetch = restoreFetch;
  await window.happyDOM.close();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
  setSettingsAdmin(false);
});

const press = async (selector: string) => {
  root.querySelector<HTMLButtonElement>(selector)!.click();
  await settleReactWork();
};
const action = (name: string) => `[data-webhook-action="${name}"]`;
const change = (selector: string, value: string) => {
  const input = root.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
};
const create = async (project: string | null = "p") => {
  settings.mount(root, ENGINE);
  await settleReactWork();
  change("#webhook-url", "https://consumer.example.test/events");
  if (project !== null) change("#webhook-project", project);
  const checkbox = root.querySelector<HTMLInputElement>('input[name="events"]')!;
  checkbox.checked = true;
  checkbox.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  root
    .querySelector("form")!
    .dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
    );
  await settleReactWork();
};

test("admins can create, test, enable, disable, rotate and remove a project webhook", async () => {
  await create();
  expect(calls[1]).toEqual({
    path: ROOT,
    method: "POST",
    csrf: "fixture-csrf",
    body: { url: "https://consumer.example.test/events", projectId: "p", events: [EVENT] },
  });
  expect(root.querySelector<HTMLInputElement>("#webhook-secret")?.value).toBe(SECRET);
  expect(root.querySelector<HTMLButtonElement>(action("test"))?.disabled).toBe(true);
  await press("[data-webhook-dismiss]");
  expect(root.innerHTML).not.toContain(SECRET);
  expect(root.querySelector<HTMLButtonElement>(action("enable"))?.disabled).toBe(true);
  failedTest = true;
  await press(action("test"));
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("didn’t accept");
  expect(root.textContent).not.toContain("private detail");
  expect(root.querySelector<HTMLButtonElement>(action("enable"))?.disabled).toBe(true);
  failedTest = false;
  await press(action("test"));
  expect(root.textContent).toContain("Delivered");
  expect(root.querySelector<HTMLButtonElement>(action("enable"))?.disabled).toBe(false);
  await press(action("enable"));
  expect(root.textContent).toContain("Enabled");
  await press(action("disable"));
  expect(root.textContent).toContain("Disabled");
  await press(action("rotate"));
  expect(calls.some(({ path }) => path.endsWith("/rotate"))).toBe(false);
  await press("[data-webhook-confirm]");
  expect(root.querySelector<HTMLInputElement>("#webhook-secret")?.value).toBe("new-test-secret");
  await press("[data-webhook-dismiss]");
  expect(root.textContent).toContain("Unverified");
  await press(action("remove"));
  await press("[data-webhook-cancel]");
  expect(calls.some(({ method }) => method === "DELETE")).toBe(false);
  await press(action("remove"));
  await press("[data-webhook-confirm]");
  expect(root.textContent).toContain("No subscriptions configured.");
});

test("a webhook left on All projects is created with no project, even before Paws knows one", async () => {
  projects = [];
  await create(null);
  expect(root.querySelector<HTMLSelectElement>("#webhook-project")?.required).toBe(false);
  expect(calls[1]?.body).toEqual({
    url: "https://consumer.example.test/events",
    projectId: null,
    events: [EVENT],
  });
  await press("[data-webhook-dismiss]");
  expect(root.querySelector('section[aria-label="Webhook for All projects"] h3')?.textContent).toBe(
    "All projects",
  );
});

test("a refresh failure after creation doesn’t lose the one-time secret, and leaving clears it", async () => {
  settings.mount(root, ENGINE);
  await settleReactWork();
  failedRead = true;
  await create();
  expect(root.querySelector<HTMLInputElement>("#webhook-secret")?.value).toBe(SECRET);
  settings.mount(null, ENGINE);
  expect(root.querySelector<HTMLInputElement>("#webhook-secret")?.value).toBe("");
  failedRead = false;
  settings.mount(root, ENGINE);
  await settleReactWork();
  expect(root.querySelector("#webhook-secret")).toBeNull();
});

test("the Webhooks settings view is only rendered for workspace administrators", () => {
  expect(renderSettingsPage("webhooks")).not.toContain("webhook-settings");
  setSettingsAdmin(true);
  expect(renderSettingsPage("webhooks")).toContain("webhook-settings");
});

async function submitSetup() {
  root
    .querySelector("#webhook-setup-form")!
    .dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
    );
  await settleReactWork();
}

function chooseSetupEvent() {
  const event = root.querySelector<HTMLInputElement>('#webhook-setup-form input[name="events"]')!;
  event.checked = true;
  event.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
}

test("an admin can mint, copy, dismiss and revoke a project-scoped setup token", async () => {
  setupView = null;
  let copied = "";
  Object.defineProperty(window.navigator, "clipboard", {
    value: {
      writeText: async (text: string) => {
        copied = text;
      },
    },
  });
  settings.mount(root, ENGINE);
  await settleReactWork();
  const form = root.querySelector<HTMLFormElement>("#webhook-setup-form")!;
  expect(form.querySelector<HTMLSelectElement>("select")?.required).toBe(true);
  await submitSetup();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Choose one project");
  change("#webhook-setup-project", "p");
  chooseSetupEvent();
  change("#webhook-setup-origin", "https://hoot.example.test/events?danger=1");
  await submitSetup();
  expect(calls.filter(({ method }) => method === "POST")).toHaveLength(0);
  change("#webhook-setup-origin", "https://hoot.example.test/");
  await submitSetup();
  expect(calls.find(({ path, method }) => path === `${ROOT}/setup` && method === "POST")).toEqual({
    path: `${ROOT}/setup`,
    method: "POST",
    csrf: "fixture-csrf",
    body: { projectId: "p", events: [EVENT], callbackOrigin: "https://hoot.example.test" },
  });
  expect(root.querySelector<HTMLInputElement>("#webhook-setup-token")?.value).toBe(SETUP_TOKEN);
  expect(root.innerHTML).not.toContain(SETUP_TOKEN);
  await press("[data-webhook-setup-copy]");
  expect(copied).toBe(SETUP_TOKEN);
  expect(root.textContent).toContain("Setup token copied.");
  await press("[data-webhook-setup-dismiss]");
  expect(root.querySelector("#webhook-setup-token")).toBeNull();
  expect(root.innerHTML).not.toContain(SETUP_TOKEN);
  expect(root.textContent).toContain("Pending setup token");
  expect(root.querySelector("[data-webhook-setup-revoke]")).not.toBeNull();
  expect(root.querySelector("#webhook-setup-form")).toBeNull();
  await press("[data-webhook-setup-revoke]");
  expect(calls.find(({ method }) => method === "DELETE")).toEqual({
    path: `${ROOT}/setup`,
    method: "DELETE",
    csrf: "fixture-csrf",
    body: undefined,
  });
  expect(root.textContent).toContain("Pending setup token revoked.");
  expect(root.querySelector("#webhook-setup-form")).not.toBeNull();
});

test("a failed refresh keeps the new token only in the immediate view", async () => {
  setupView = null;
  failAfterSetup = true;
  settings.mount(root, ENGINE);
  await settleReactWork();
  change("#webhook-setup-project", "p");
  chooseSetupEvent();
  await submitSetup();
  expect(root.querySelector<HTMLInputElement>("#webhook-setup-token")?.value).toBe(SETUP_TOKEN);
  expect(calls.find(({ method }) => method === "POST")?.body).toEqual({
    projectId: "p",
    events: [EVENT],
  });
  const token = root.querySelector<HTMLInputElement>("#webhook-setup-token")!;
  window.dispatchEvent(new window.Event("pagehide"));
  await settleReactWork();
  expect(token.value).toBe("");
  expect(root.querySelector("#webhook-setup-token")).toBeNull();
  settings.mount(null, ENGINE);
  failedRead = false;
  settings.mount(root, ENGINE);
  await settleReactWork();
  expect(root.querySelector("#webhook-setup-token")).toBeNull();
  expect(root.textContent).toContain("Pending setup token");
});

test("completed setup points to subscriptions without a token or unsupported revoke", async () => {
  setupView = { state: "completed", expiresAt: EXPIRY, projectId: "p", events: [EVENT] };
  settings.mount(root, ENGINE);
  await settleReactWork();
  expect(root.textContent).toContain("A callback was registered");
  expect(
    root.querySelector("#webhook-setup-form, #webhook-setup-token, [data-webhook-setup-revoke]"),
  ).toBeNull();
  expect(root.querySelector("#webhook-form")).not.toBeNull();
});

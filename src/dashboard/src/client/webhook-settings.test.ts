import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { settleReactWork } from "./settle-react";
import { createWebhookSettings } from "./webhook-settings";
import type { WebhookSetupInvite } from "./webhook-setup";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";

const ENGINE = "https://paws.example.test";
const EVENT = "question.opened";
const ROOT = "/api/settings/webhooks";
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
let hoot = false;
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
  hoot = false;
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
            hoot,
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
const useExisting = async (projectId: string | null = "p") => {
  subscription = {
    id: "sub",
    url: "https://consumer.example.test/events",
    projectId,
    events: [EVENT],
    enabled: false,
    verified: false,
    deliveries: [],
  };
  settings.mount(root, ENGINE);
  await settleReactWork();
};

test("receiver setup is the only create flow, even with no mapped Linear projects", async () => {
  setupView = null;
  projects = [];
  await useExisting(null);
  expect(root.querySelectorAll("form")).toHaveLength(1);
  expect(root.querySelector("#webhook-setup-form")).not.toBeNull();
  expect(root.querySelector("#webhook-form, #webhook-url, #webhook-setup-project")).toBeNull();
  expect(root.textContent).toContain("Connect a receiver");
  expect(root.textContent).not.toContain("Hoot");
  expect(
    root.querySelector('section[aria-label="Webhook for All projects"] .ds-setting span')
      ?.textContent,
  ).toBe("All projects");
  expect(root.textContent).toContain("Subscriptions");
  chooseSetupEvent();
  await submitSetup();
  expect(calls.filter(({ method }) => method === "POST")).toEqual([
    {
      path: `${ROOT}/setup`,
      method: "POST",
      csrf: "fixture-csrf",
      body: { projectId: null, events: [EVENT] },
    },
  ]);
});

test("admins can still test, enable, disable, rotate, and remove an existing webhook", async () => {
  await useExisting();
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

test("a subscription shows its state, its message and its deliveries in its own row", async () => {
  await useExisting();
  const row = () => root.querySelector('section[aria-label="Webhook for Sample Project"]')!;
  expect(row().querySelector(".ds-hint")?.textContent).toBe("Blocking question opened");
  expect(row().querySelector(".ds-status")?.textContent).toBe("Unverified");
  expect(row().textContent).toContain("No deliveries yet.");
  await press(action("test"));
  expect(row().querySelector('[role="status"]')?.textContent).toBe(
    "The endpoint accepted the test event.",
  );
  expect([...row().querySelectorAll("tbody td")].map((cell) => cell.textContent)).toEqual([
    "Endpoint test",
    "Delivered",
    expect.stringMatching(/^1 Jan, \d\d:\d\d$/),
  ]);
  await press(action("remove"));
  expect(root.querySelector("[data-webhook-confirm]")?.textContent).toBe("Remove");
  await press("[data-webhook-confirm]");
  expect(root.querySelector('[role="status"]')?.textContent).toBe("Webhook removed.");
});

test("Refresh deliveries sits in the page header and Try again shows after a failed read", async () => {
  const header = document.createElement("div");
  header.id = "settings-head-actions";
  document.body.prepend(header);
  failedRead = true;
  await useExisting();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load webhooks.");
  expect(root.querySelector("[data-webhook-refresh]")?.textContent).toBe("Try again");
  failedRead = false;
  await press("[data-webhook-refresh]");
  expect(root.querySelector("[data-webhook-refresh]")).toBeNull();
  const refresh = header.querySelector<HTMLButtonElement>("[data-webhook-refresh]")!;
  expect(refresh.textContent).toBe("Refresh deliveries");
  const reads = calls.length;
  refresh.click();
  await settleReactWork();
  expect(calls).toHaveLength(reads + 1);
});

test("a refresh failure after rotation doesn’t lose the one-time secret, and leaving clears it", async () => {
  await useExisting();
  await press(action("rotate"));
  failedRead = true;
  await press("[data-webhook-confirm]");
  expect(root.querySelector<HTMLInputElement>("#webhook-secret")?.value).toBe("new-test-secret");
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

test("the page names where Hoot takes the token only while Hoot is installed", async () => {
  setupView = null;
  hoot = true;
  await useExisting(null);
  expect(root.textContent).toContain("Paste a one-time token into Hoot under Connections → Paws.");
});

test("an admin can mint, copy, dismiss and revoke a workspace-wide setup token", async () => {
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
  expect(form.textContent).toContain("All projects");
  await submitSetup();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Choose at least one event");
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
    body: { projectId: null, events: [EVENT], callbackOrigin: "https://hoot.example.test" },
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
  chooseSetupEvent();
  await submitSetup();
  expect(root.querySelector<HTMLInputElement>("#webhook-setup-token")?.value).toBe(SETUP_TOKEN);
  expect(calls.find(({ method }) => method === "POST")?.body).toEqual({
    projectId: null,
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
  expect(root.querySelector("#webhook-form")).toBeNull();
  expect(root.textContent).toContain("Subscriptions");
});

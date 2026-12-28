import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { initializeConnections } from "./connections-settings";
import { mountPluginPage } from "./plugin-settings";
import { unmountReactRoots } from "./react-roots";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";

type Who = "admin" | "member" | "other";
type Own = { revision: number; values: object };
type Site = AsyncDisposable & {
  origin: string;
  people: Record<Who, { cookie: string; csrf: string }>;
  fake: {
    pressed: { id: string; context: { memberId?: string; secrets: Map<string, string> } }[];
    answer: () => Promise<object>;
  };
  entry(who: Who): Promise<{ workspace: object; bindings: { version: number }[]; member: Own }>;
  save(revision: number, values: object): Promise<{ status: number }>;
  put(who: Who, revision: number, values: object, more?: object): Promise<{ status: number }>;
};
/* Why: An import would bring the server's code into the dashboard's type check, which knows browsers and not the server. */
const { id, settingsPluginFixture } = require("../../../../test/settings-plugin-fixture") as {
  id: string;
  settingsPluginFixture(): Promise<Site>;
};

const GLOBALS = [
  "window",
  "document",
  "location",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const PEM = "-----BEGIN KEY-----\nfirst-private-line\nsecond-private-line\n-----END KEY-----\n";

let site: Site;
let window: Window;
let calls: { method: string; path: string; body: Record<string, unknown> }[];
let opened: string[];

/* Why: The pages talk to a real Paws with the plugin that uses every part, so a page and its server can't drift apart. */
beforeEach(async () => {
  site = await settingsPluginFixture();
  window = new Window({ url: `${site.origin}/dashboard/workspace/plugins` });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  calls = [];
  opened = [];
  spyOn(window.location, "assign").mockImplementation((url) => void opened.push(String(url)));
});
afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  clearSettingsLoads();
  setSettingsAdmin(true);
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
  await site[Symbol.asyncDispose]();
});

function signIn(who: Who) {
  const { cookie, csrf } = site.people[who];
  document.head.innerHTML = `<meta name="paws-csrf" content="${csrf}">`;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const { pathname, href } = new URL(input, site.origin);
    const headers = new Headers(init.headers);
    // Why: A request with a cookie of its own is the test's, not the page's.
    if (headers.has("cookie")) return await realFetch(href, init);
    const { method = "GET", body } = init;
    if (method !== "GET") calls.push({ method, path: pathname, body: JSON.parse(String(body)) });
    headers.set("cookie", cookie);
    headers.set("origin", site.origin);
    return await realFetch(href, { ...init, headers });
  }) as typeof fetch;
}
async function openPage(who: Who) {
  await unmountReactRoots();
  signIn(who);
  setSettingsAdmin(who === "admin");
  document.body.innerHTML = renderSettingsPage("plugins", id);
  const root = document.querySelector<HTMLElement>("#plugin-page")!;
  mountPluginPage(root, site.origin, createRunnerVmKeys(), () => {});
  await waitFor(() => document.querySelector("[data-plugin-settings]"), { what: "the page" });
  await settleReactWork();
}
async function openConnections(who: Who) {
  await unmountReactRoots();
  clearSettingsLoads();
  signIn(who);
  setSettingsAdmin(who === "admin");
  document.body.innerHTML = '<div id="connections-settings"></div>';
  initializeConnections(document.querySelector<HTMLElement>("#connections-settings")!, {
    csrfToken: site.people[who].csrf,
    local: false,
    codeHostMissing: false,
  });
  settingsPageShown("connections");
  await waitFor(own, { what: "the plugin's section" });
  await settleReactWork();
}

const text = () => document.body.textContent ?? "";
const shows = (part: string) => waitFor(() => text().includes(part), { what: part });
const own = () => document.querySelector<HTMLElement>(`[data-personal-plugin="${id}"]`);
const control = (label: string) =>
  document.querySelector<HTMLInputElement>(`:is(input, select, textarea)[aria-label="${label}"]`)!;
const button = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === label,
  );
const options = (label: string) =>
  [...(control(label) as unknown as HTMLSelectElement).options].map((option) => option.textContent);
const secretForm = (label: string) =>
  document.querySelector<HTMLFormElement>(`form[aria-label="Secret: ${label}"]`)!;
const puts = () => calls.filter(({ method }) => method === "PUT").map(({ body }) => body);
const pressed = () => site.fake.pressed.map((press) => press.id);
async function fill(field: HTMLInputElement, value: string) {
  field.focus();
  const names = { SELECT: "HTMLSelectElement", TEXTAREA: "HTMLTextAreaElement" } as const;
  const name = names[field.tagName as keyof typeof names] ?? "HTMLInputElement";
  Object.getOwnPropertyDescriptor(window[name].prototype, "value")!.set!.call(field, value);
  const event =
    field.tagName === "SELECT"
      ? new window.Event("change", { bubbles: true })
      : new window.KeyboardEvent("keyup", { bubbles: true });
  field.dispatchEvent(event as never);
  await settleReactWork();
}
const presets = () => document.querySelector<HTMLInputElement>("select[aria-describedby]")!;
async function click(label: string, within?: ParentNode) {
  button(label, within)!.click();
  await settleReactWork();
}

test("an admin sees every part of a plugin in one order", async () => {
  await openPage("admin");
  const places = [
    "Not connected",
    "Test connection",
    "Open Sample",
    "Webhook address",
    "Callback address",
    "Access key",
    "Signing key",
    "Account file",
    "Fill in for …",
    "Minutes between checks",
    "Region",
    "Language: workspace default",
    "Start label: workspace default",
    "acme/api",
    "acme/web",
    "Settings › Connections",
  ].map((part) => {
    expect(text()).toContain(part);
    return text().indexOf(part);
  });
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(control("Nickname")).toBeNull();
  expect(button("Disconnect")).toBeUndefined();
  const link = [...document.querySelectorAll("a")].find((a) => a.textContent === "Open Sample")!;
  expect(link.getAttribute("href")).toBe("https://app.sample.example/settings");
  expect(control("Webhook address").value).toBe(
    "https://paws.example/webhooks/events/workspace/sample",
  );
  expect(control("Webhook address").readOnly).toBe(true);
  expect(control("Callback address")).toBeNull();
  expect(text()).toContain("Shows here once Paws has a public address for it.");
  expect([control("Access key").type, control("Signing key").tagName]).toEqual([
    "password",
    "TEXTAREA",
  ]);
  expect(control("Account file").type).toBe("file");
});

test("a member's plugin page has no form and no button of an admin", async () => {
  await openPage("member");
  expect(document.querySelector("form, input, select, textarea, fieldset")).toBeNull();
  expect([...document.querySelectorAll("button")].map((entry) => entry.textContent)).toEqual([
    "Refresh",
  ]);
  expect(text()).not.toContain("Webhook address");
  expect(text()).toContain("acme/web");
  expect(text()).not.toContain("acme/api");
  await click("Refresh");
  await shows("Done.");
  expect(calls.map(({ body }) => body)).toEqual([{ pluginId: id, action: "refresh" }]);
});

test("a preset fills the form and saves nothing until Save", async () => {
  await openPage("admin");
  await fill(presets(), "us");
  expect(control("Team").value).toBe("core");
  expect(control("Region").value).toBe("1");
  expect(calls).toEqual([]);
  expect((await site.entry("admin")).workspace).toEqual({});
  await fill(control("Team"), "ops");
  expect(presets().value).toBe("");
  await click("Save settings");
  await shows("Settings saved.");
  const values = { region: "us", team: "ops", language: "en" };
  expect(puts()).toEqual([{ id, expectedRevision: 0, values }]);
  expect((await site.entry("admin")).workspace).toEqual(values);
});

test("a button gets the form and the keys as they are on the page, and saves neither", async () => {
  await openPage("admin");
  await fill(control("Region"), "1");
  await fill(control("Access key"), " typed-access ");
  await click("Test connection");
  await shows("Reached");
  expect(document.querySelector('[role="group"]')!.textContent).toContain("Working");
  expect(calls).toEqual([
    {
      method: "POST",
      path: "/api/settings/plugins/actions",
      body: {
        pluginId: id,
        action: "test",
        values: { region: "us" },
        secrets: { access: "typed-access" },
      },
    },
  ]);
  const entry = await site.entry("admin");
  expect(entry.workspace).toEqual({});
  expect(entry.bindings.map(({ version }) => version)).toEqual([0, 0, 0]);
  expect(control("Region").value).toBe("1");
});

test("a button can't be pressed twice, and the reason of a failure shows next to it", async () => {
  await openPage("admin");
  const waiting = Promise.withResolvers<void>();
  site.fake.answer = async () => {
    await waiting.promise;
    throw new Error("no");
  };
  button("Test connection")!.focus();
  await click("Test connection");
  expect(button("Test connection")!.disabled).toBe(true);
  expect(text()).toContain("Test connection: waiting for the plugin…");
  waiting.resolve();
  await shows("The plugin couldn't do this. Try again.");
  const group = document.querySelector('[role="group"]')!;
  expect(group.querySelector('[role="alert"]')).not.toBeNull();
  expect(button("Test connection")!.disabled).toBe(false);
  expect(pressed()).toEqual(["test"]);
});

test("Connect opens only an https page, and Disconnect asks first", async () => {
  await openPage("admin");
  await click("Connect");
  await waitFor(() => opened.length === 1, { what: "the page of the service" });
  expect(opened).toEqual(["https://app.sample.example/connect"]);

  await openPage("admin");
  expect(text()).toContain("WorkspaceSample");
  await fill(control("Team"), "ops");
  await click("Disconnect");
  expect(text()).toContain("Paws stops getting messages.");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await click("Cancel");
  expect(pressed()).toEqual(["connect"]);
  await click("Disconnect");
  await click("Disconnect");
  await shows("Done.");
  await shows("Not connected");
  expect(button("Disconnect")).toBeUndefined();
  expect(control("Team").value).toBe("ops");

  // Security: The page checks the address again, so it holds if the server's own check ever has a mistake.
  const { fetch } = globalThis;
  for (const url of ["http://app.sample.example/", "javascript:alert(1)", "/connect"]) {
    globalThis.fetch = (async () =>
      Response.json({ result: { kind: "open", url } })) as unknown as typeof fetch;
    await click("Connect");
    expect(text()).toContain("This opens another page. Unsaved changes are lost.");
    await click("Connect");
    await shows("its address isn’t https.");
  }
  globalThis.fetch = fetch;
  expect(opened).toHaveLength(1);
});

test("no secret is on the page after it is saved, and the unsaved form stays", async () => {
  await openPage("admin");
  await fill(control("Team"), "ops");
  await fill(control("Access key"), "line-private-1");
  await click("Save", secretForm("Access key"));
  await shows("Credential saved.");
  await fill(control("Signing key"), PEM);
  await click("Save", secretForm("Signing key"));
  await waitFor(() => button("Remove", secretForm("Signing key")), { what: "the signing key" });

  const file = control("Account file");
  const give = async (content: string) => {
    const chosen = new File([content], "account.json");
    Object.defineProperty(file, "files", { value: [chosen], configurable: true });
    file.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
    await settleReactWork();
  };
  await give("x".repeat(65_537));
  expect(text()).toContain("This file is too large to be a key.");
  expect(button("Save", secretForm("Account file"))!.disabled).toBe(true);
  await give('{"key":"file-private-3"}');
  expect(document.body.innerHTML).not.toContain("file-private-3");
  await click("Save", secretForm("Account file"));
  await waitFor(() => button("Remove", secretForm("Account file")), { what: "the file" });

  expect(control("Team").value).toBe("ops");
  for (const label of ["Access key", "Signing key", "Account file"])
    expect(control(label).value).toBe("");
  for (const part of ["line-private-1", "first-private-line", "file-private-3"])
    expect(document.body.innerHTML).not.toContain(part);
  const secrets = calls.map(({ body }) => body.secret);
  expect(secrets).toEqual(["line-private-1", PEM, '{"key":"file-private-3"}']);
  await click("Save settings");
  await shows("Settings saved.");
  await click("Test connection");
  await shows("Reached");
  const { context } = site.fake.pressed.at(-1)!;
  expect([...context.secrets.values()]).toEqual(secrets as string[]);
});

test("someone else's save is noticed, also after a key was saved in between", async () => {
  await openPage("admin");
  await fill(control("Team"), "ops");
  expect((await site.save(0, { region: "us", team: "core" })).status).toBe(200);
  await fill(control("Access key"), "line-private-1");
  await click("Save", secretForm("Access key"));
  await shows("Credential saved.");
  await click("Save settings");
  await shows("Settings changed. Reload before saving again.");
  expect(control("Team").value).toBe("ops");
  await click("Reload");
  await waitFor(() => control("Team").value === "core", { what: "the saved team" });
});

test("an admin sets the values of one repository", async () => {
  await openPage("admin");
  const cells = () =>
    [...document.querySelectorAll("[data-repository-value]")].map((cell) => cell.textContent);
  expect(cells()).toEqual([
    "Workspace default (paws)",
    "Not set",
    "Workspace default (paws)",
    "Not set",
  ]);
  await click("Edit acme/web");
  const form = document.querySelector<HTMLFormElement>('form[aria-label="Settings for acme/web"]')!;
  expect(document.activeElement).toBe(control("Start label"));
  expect(form.textContent).toContain("Leave empty to use the workspace default (paws).");
  expect(button("Save", form)!.disabled).toBe(true);
  await fill(control("Branch"), "next");
  await click("Save", form);
  await shows("Saved the settings for acme/web.");
  expect(puts()).toEqual([
    { pluginId: id, repository: "acme/web", expectedRevision: 0, values: { branch: "next" } },
  ]);
  expect(cells().slice(2)).toEqual(["Workspace default (paws)", "next"]);
  expect(document.activeElement).toBe(button("Edit acme/web")!);

  await click("Edit acme/web");
  await fill(control("Branch"), "");
  await fill(control("Start label"), "ready");
  const other = { repository: "acme/web" };
  expect((await site.put("admin", 1, { branch: "theirs" }, other)).status).toBe(200);
  const again = document.querySelector<HTMLFormElement>("form[aria-label^='Settings for']")!;
  await click("Save", again);
  await shows("Settings changed. Reload before saving again.");
  expect(control("Start label").value).toBe("ready");
  await click("Reload", again);
  await waitFor(() => control("Branch").value === "theirs", { what: "the other admin's value" });
  await click("Cancel", again);
  expect(cells().slice(2)).toEqual(["Workspace default (paws)", "theirs"]);
});

for (const who of ["admin", "member"] as const)
  test(`${who === "admin" ? "an admin" : "a member"} sets their own values under Connections`, async () => {
    expect((await site.save(0, { language: "de" })).status).toBe(200);
    await openConnections(who);
    expect(own()!.querySelector("h2")!.textContent).toBe("sample");
    expect(own()!.textContent).toContain("Not connected");
    expect(options("Language")).toEqual(["Use workspace default (de)", "en", "de"]);
    for (const part of ["Region", "Test connection", "Refresh", "Access key"])
      expect(own()!.textContent).not.toContain(part);
    await fill(control("Language"), "0");
    await fill(control("Nickname"), "Ada");
    await click("Save", own()!);
    await shows("Saved.");
    expect(puts()).toEqual([
      { pluginId: id, expectedRevision: 0, values: { language: "en", nickname: "Ada" } },
    ]);
    await fill(control("Language"), "-1");
    await click("Save", own()!);
    await waitFor(() => puts().length === 2, { what: "the second save" });
    expect(puts()[1]).toEqual({ pluginId: id, expectedRevision: 1, values: { nickname: "Ada" } });
    await settleReactWork();
    expect((await site.entry(who)).member).toMatchObject({
      revision: 2,
      values: { nickname: "Ada" },
    });
    expect((await site.entry("other")).member).toMatchObject({ revision: 0, values: {} });
    await waitFor(() => !button("Save", own()!), { what: "the saved form" });

    await click("Link", own()!);
    await waitFor(() => opened.length === 1, { what: "the page of the service" });
    await openConnections(who);
    expect(own()!.textContent).toContain("Connected");
    await click("Unlink", own()!);
    await waitFor(() => button("Link", own()!), { what: "Link" });
    expect(site.fake.pressed.map(({ context }) => context.memberId)).toEqual([who, who]);
  });

test("an address can be copied, and is selected where the browser doesn't allow it", async () => {
  await openPage("admin");
  const written: string[] = [];
  let allowed = true;
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(value: string) {
        if (!allowed) throw new Error("not allowed");
        written.push(value);
      },
    },
  });
  await click("Copy Webhook address");
  expect(text()).toContain("Copied.");
  expect(written).toEqual([control("Webhook address").value]);
  allowed = false;
  await click("Copy Webhook address");
  expect(text()).toContain("It is selected, so you can copy it.");
});

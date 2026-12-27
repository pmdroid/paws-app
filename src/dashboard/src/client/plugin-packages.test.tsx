import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { mountPluginPackages, type PluginListing } from "./plugin-packages";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const tracker = {
  package: "@acme/paws-tracker",
  version: "1.0.0",
  id: "acme-tracker",
  kind: "issue-provider" as const,
  label: "Acme Tracker",
  needs: ["network"],
  source: "npm" as "npm" | "clone",
  rebuildable: false,
  installedAt: 1,
  state: "running" as const,
  problem: null,
  runnerCopy: false,
};
let window: Window;
let root: HTMLElement;
let listing: PluginListing;
let pages: { id: string; label: string }[] | null;
let switches:
  | { revision: number; entries: { id: string; label: string; enabled: boolean }[] }
  | undefined;
let admin: boolean;
let calls: { method: string; body: unknown }[];
let answers: (() => Response | Promise<Response>)[];

beforeEach(() => {
  window = new Window({ url: "https://paws.example.test/dashboard/workspace/plugins" });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  root = document.body.appendChild(document.createElement("div"));
  listing = {
    canInstall: true,
    bundled: [{ id: "linear", kind: "issue-provider", label: "Linear" }],
    plugins: [],
    moved: [],
    available: [],
  };
  pages = [];
  switches = undefined;
  admin = true;
  calls = [];
  answers = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/settings/plugins" && init.method === "GET")
      return pages
        ? Response.json({ admin, repositories: [], entries: pages, switches })
        : Response.json({ error: "Paws is restarting." }, { status: 503 });
    if (init.method === "GET") return Response.json(listing);
    const { body } = init;
    calls.push({
      method: init.method!,
      body:
        body instanceof ArrayBuffer
          ? `${url.search}${Buffer.from(body)}`
          : JSON.parse(String(body)),
    });
    return answers.shift()!();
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
const button = (label: string) =>
  [...root.querySelectorAll("button")].find(
    (entry) => entry.textContent === label || entry.getAttribute("aria-label") === label,
  )!;
const type = (id: string, value: string) => {
  const input = root.querySelector<HTMLInputElement>(`#${id}`)!;
  input.focus();
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
    input,
    value,
  );
  input.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }) as never);
};
async function open() {
  mountPluginPackages(root, "https://paws.example.test");
  await shows("Included with Paws");
}
async function check(version: string, needs: string[], plugin: object = {}) {
  const { package: name, id, kind, label } = { ...tracker, ...plugin };
  answers.push(() =>
    Response.json({ preview: { package: name, version, id, kind, label, needs } }),
  );
  type("plugin-package-name", name);
  type("plugin-package-version", version);
  await settleReactWork();
  button("Check package").click();
  await shows("Only install plugins you trust.");
}

test("a bundled connected app shows its plugin kind", async () => {
  listing.bundled.push({ id: "hoot", kind: "connected-app", label: "Hoot" });
  await open();
  expect(text()).toContain("Connected app");
});

test("an admin checks a package, reads the warning and installs it once", async () => {
  await open();
  expect(text()).toContain("No plugins installed yet.");
  expect(text()).toContain("Linear");
  await check("1.0.0", ["network"]);
  expect(text()).toContain("Tracker · @acme/paws-tracker");
  expect(text()).toContain("It needs: network.");

  const { promise, resolve } = Promise.withResolvers<Response>();
  answers.push(() => promise);
  const install = button("Install plugin");
  install.click();
  install.click();
  listing.plugins = [{ ...tracker, state: "waiting_for_restart" }];
  resolve(Response.json({ installed: {} }));
  await shows("Acme Tracker 1.0.0 is installed. Restart Paws to start it.");
  expect(text()).toContain("Waiting for restart");
  expect(calls).toEqual([
    { method: "POST", body: { package: tracker.package, version: "1.0.0", preview: true } },
    { method: "POST", body: { package: tracker.package, version: "1.0.0" } },
  ]);
});

test("an admin installs a file, and the page says that it came from one", async () => {
  listing.plugins = [{ ...tracker, source: "file" }];
  await open();
  expect(text()).toContain("version 1.0.0 · installed from a file");
  const { package: name, version, id, kind, label, needs } = tracker;
  answers.push(() =>
    Response.json({ preview: { package: name, version, id, kind, label, needs } }),
  );
  const input = root.querySelector<HTMLInputElement>("#plugin-package-file")!;
  Object.defineProperty(input, "files", {
    value: [new File(["a new build"], "acme-paws-tracker-1.0.0.tgz")],
  });
  input.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await shows("From a file. Paws can't check who made it");
  expect(text()).toContain("It replaces the installed build of the same version.");
  answers.push(() => Response.json({ installed: {} }));
  button("Update plugin").click();
  await shows("Acme Tracker 1.0.0 is installed. Restart Paws to start it.");
  expect(calls).toEqual([
    { method: "POST", body: "?preview=1a new build" },
    { method: "POST", body: "a new build" },
  ]);
});

test("a refused package shows the reason and installs nothing", async () => {
  await open();
  answers.push(() =>
    Response.json({ error: "This package isn't a Paws plugin." }, { status: 400 }),
  );
  type("plugin-package-name", "left-pad");
  type("plugin-package-version", "1.0.0");
  await settleReactWork();
  button("Check package").click();
  await waitFor(() => root.querySelector('[role="alert"]') !== null, { what: "the reason" });
  expect(root.querySelector('[role="alert"]')!.textContent).toBe(
    "This package isn't a Paws plugin.",
  );
  expect(button("Install plugin")).toBeUndefined();
});

test("an update names both versions and what is new", async () => {
  listing.plugins = [tracker];
  await open();
  button("Update Acme Tracker").click();
  await check("2.0.0", ["network", "files"]);
  expect(text()).toContain("Version 1.0.0 → 2.0.0");
  expect(text()).toContain("New in this version: files.");
  expect(button("Update plugin")).toBeDefined();
});

test("our agent's package says that runners use their own copy for now", async () => {
  const agent = { ...tracker, kind: "agent-provider" as const };
  const problem = "The plugin failed to start.";
  const own = "Runners use their own copy of this agent for now.";
  const claude = "@pmdroid/paws-plugin-claude";
  const codex = "@pmdroid/paws-plugin-codex";
  listing.plugins = [
    { ...agent, id: "claude", package: claude, label: "Claude", runnerCopy: true },
    { ...agent, id: "codex", package: codex, label: "Codex", state: "failed", problem },
  ];
  await open();
  expect(text()).toContain(`${claude} · version 1.0.0. ${own}`);
  expect(text()).toContain(`${codex} · version 1.0.0. ${problem}`);
  expect(text()).not.toContain(`${problem} ${own}`);
});

test("a failed start shows its reason and the version that runs instead", async () => {
  listing.plugins = [
    tracker,
    {
      ...tracker,
      version: "2.0.0",
      installedAt: 2,
      state: "failed",
      problem: "The plugin took too long to start.",
    },
  ];
  await open();
  expect(text()).toContain("Failed to start");
  expect(text()).toContain("The plugin took too long to start. Version 1.0.0 is running instead.");
});

test("removing asks first and says what still uses the plugin", async () => {
  listing.plugins = [tracker];
  await open();
  button("Remove Acme Tracker").click();
  await settleReactWork();
  expect(calls).toEqual([]);
  answers.push(() =>
    Response.json(
      { error: "This plugin is still connected. Disconnect it first." },
      { status: 400 },
    ),
  );
  button("Remove Acme Tracker").click();
  await shows("This plugin is still connected. Disconnect it first.");
  expect(calls).toEqual([{ method: "DELETE", body: { package: tracker.package } }]);
});

const orbit = {
  package: "@acme/paws-orbit",
  version: "1.0.0",
  source: "npm" as "npm" | "clone",
  id: "orbit",
  kind: "issue-provider" as const,
  label: "Orbit",
  bundled: true,
};

test("an admin installs a plugin that leaves Paws with one button", async () => {
  listing.moved = [orbit];
  await open();
  expect(text()).toContain("This plugin will no longer ship with Paws.");
  answers.push(() => {
    listing.moved = [];
    return Response.json({ installed: { package: orbit.package, version: orbit.version } });
  });
  button("Install Orbit").click();
  await shows("Orbit 1.0.0 is installed. Restart Paws to start it.");
  expect(calls).toEqual([
    { method: "POST", body: { package: "@acme/paws-orbit", version: "1.0.0" } },
  ]);
  expect(text()).not.toContain("Needs its own package");
});

test("one button installs the packages of all agents in use, also after one of them failed", async () => {
  const agent = (id: string, label: string) => ({
    ...orbit,
    package: `@acme/paws-${id}`,
    id,
    kind: "agent-provider" as const,
    label,
  });
  listing.moved = [agent("lantern", "Lantern"), orbit, agent("quill", "Quill")];
  await open();
  expect(text()).toContain("Work for Lantern, Quill waits until their packages are installed.");
  expect(button("Install Quill")).toBeUndefined();
  answers.push(
    () => Response.json({ error: "npm is down." }, { status: 400 }),
    () => {
      listing.moved = [{ ...agent("lantern", "Lantern"), bundled: false }, orbit];
      return Response.json({ installed: {} });
    },
  );
  button("Install Lantern, Quill").click();
  await shows("Lantern: npm is down.");
  await shows("Quill 1.0.0 is installed. Restart Paws to start it.");
  expect(text()).toContain("Work for Lantern waits until its package is installed.");
  answers.push(() => {
    listing.moved = [orbit];
    return Response.json({ installed: {} });
  });
  button("Install Lantern").click();
  await shows("Lantern 1.0.0 is installed. Restart Paws to start it.");
  expect(calls.map(({ body }) => (body as { package: string }).package)).toEqual([
    "@acme/paws-lantern",
    "@acme/paws-quill",
    "@acme/paws-lantern",
  ]);
  expect(button("Install Orbit")).toBeDefined();
});

test("a new Paws offers its known plugins, and all of them need one restart", async () => {
  const agent = {
    ...orbit,
    package: "@acme/paws-quill",
    id: "quill",
    kind: "agent-provider" as const,
    label: "Quill",
    bundled: false,
  };
  listing.available = [agent, { ...orbit, bundled: false }];
  await open();
  for (const label of ["Quill", "Orbit"]) {
    answers.push(() => Response.json({ installed: {} }));
    button(`Install ${label}`).click();
    await shows(`${label} 1.0.0 is installed.`);
  }
  expect(text()).toContain("You can install more before you restart.");
  expect(calls.map(({ body }) => body)).toEqual([
    { package: "@acme/paws-quill", version: "1.0.0" },
    { package: "@acme/paws-orbit", version: "1.0.0" },
  ]);
});

test("a member sees that work waits and that an admin has to act", async () => {
  listing.canInstall = false;
  listing.moved = [{ ...orbit, bundled: false }];
  await open();
  expect(text()).toContain(
    "This plugin no longer ships with Paws, so its work waits. An admin has to install its package.",
  );
  expect(button("Install Orbit")).toBeUndefined();
});

test("a plugin that isn't on npm yet asks for its file", async () => {
  listing.moved = [{ ...orbit, version: null, source: null, bundled: false }];
  listing.available = [
    { ...orbit, version: null, source: null, package: "@acme/paws-quill", label: "Quill" },
  ];
  await open();
  expect(text()).toContain("Install @acme/paws-orbit from a file, then restart Paws.");
  expect(text()).toContain("@acme/paws-quill · install it from a file");
  expect(button("Install Orbit")).toBeUndefined();
  expect(button("Install Quill")).toBeUndefined();
});

test("a plugin that Paws builds from its own source installs, and updates, with one button", async () => {
  const quill = { ...orbit, package: "@acme/paws-quill", id: "quill", label: "Quill" };
  listing.bundled = [];
  listing.available = [{ ...quill, source: "clone", bundled: false }];
  mountPluginPackages(root, "https://paws.example.test");
  await shows("@acme/paws-quill · version 1.0.0 · built from this Paws’ source");
  expect(text()).not.toContain("Included with Paws");
  const answer = (version: string, unchanged: boolean) => () => {
    listing.available = [];
    listing.plugins = [
      { ...tracker, ...quill, version, source: "clone", rebuildable: true, state: "running" },
    ];
    return Response.json({ installed: { package: quill.package, version }, unchanged });
  };
  answers.push(answer("1.0.0", false));
  button("Install Quill").click();
  await shows("Quill 1.0.0 is installed. Restart Paws to start it.");
  expect(text()).toContain("version 1.0.0 · built from this Paws’ source");
  answers.push(answer("1.0.0", true));
  button("Update Quill").click();
  await shows("Quill 1.0.0 is up to date.");
  expect(text()).not.toContain("Restart Paws to start it.");
  answers.push(answer("1.1.0", false));
  button("Update Quill").click();
  await shows("Quill 1.1.0 is installed. Restart Paws to start it.");
  expect(calls).toEqual(
    Array(3).fill({ method: "POST", body: { package: "@acme/paws-quill", source: "clone" } }),
  );
});

test("someone who can't install sees the list without the form", async () => {
  listing = { ...listing, canInstall: false, plugins: [tracker] };
  await open();
  expect(text()).toContain("Acme Tracker");
  expect(root.querySelector("form")).toBeNull();
  expect(root.querySelectorAll("button")).toHaveLength(0);
});

test("each running plugin links to its own settings page", async () => {
  listing.plugins = [tracker, { ...tracker, id: "harbor", kind: "vm-provider", label: "Harbor" }];
  pages = [
    { id: "issue-provider:acme-tracker", label: "Acme Tracker" },
    { id: "issue-provider:linear", label: "Linear" },
    { id: "agent-provider:quill", label: "Quill" },
  ];
  await open();
  const links = [...root.querySelectorAll('a[aria-label^="Settings of"]')].map((link) => [
    link.getAttribute("aria-label"),
    link.getAttribute("href"),
  ]);
  expect(links).toEqual([
    ["Settings of Acme Tracker", "/workspace/plugins/issue-provider/acme-tracker"],
    ["Settings of Linear", "/workspace/plugins/issue-provider/linear"],
    ["Settings of Quill", "/workspace/plugins/agent-provider/quill"],
  ]);
  expect(text()).toContain("Other plugins");
});

test("the plugin list still opens when the settings can't be read", async () => {
  pages = null;
  await open();
  expect(text()).toContain("Linear");
  expect(text()).toContain("so their links are missing. Reload to try again.");
  expect(root.querySelector('a[aria-label^="Settings of"]')).toBeNull();
});

test("a switch saves the exact revision and shows refusal without changing the state", async () => {
  switches = {
    revision: 3,
    entries: [{ id: "issue-provider:linear", label: "Linear", enabled: true }],
  };
  await open();
  const control = () =>
    root.querySelector<HTMLInputElement>(
      '[role="switch"][aria-label="Use Linear in this workspace"]',
    )!;
  expect(control().checked).toBe(true);
  answers.push(() =>
    Response.json({ error: "Disconnect Linear before turning it off." }, { status: 409 }),
  );
  control().click();
  await shows("Disconnect Linear before turning it off.");
  expect(control().checked).toBe(true);
  expect(calls).toEqual([
    { method: "PUT", body: { id: "issue-provider:linear", enabled: false, expectedRevision: 3 } },
  ]);
  answers.push(() => {
    switches = {
      revision: 4,
      entries: [{ id: "issue-provider:linear", label: "Linear", enabled: false }],
    };
    return Response.json({ status: 200 });
  });
  await waitFor(() => !control().disabled, { what: "switch is editable" });
  control().click();
  await waitFor(() => control().checked === false && !control().disabled, {
    what: "off state saved",
  });
  expect(text()).not.toContain("Disconnect Linear before turning it off.");
});

test("members see workspace plugin state without a switch", async () => {
  admin = false;
  listing.canInstall = false;
  switches = {
    revision: 1,
    entries: [{ id: "issue-provider:linear", label: "Linear", enabled: false }],
  };
  await open();
  expect(text()).toContain("Off for this workspace");
  expect(root.querySelector('[role="switch"]')).toBeNull();
});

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
  source: "npm" as const,
  installedAt: 1,
  state: "running" as const,
  problem: null,
  bundledCopy: null,
};
let window: Window;
let root: HTMLElement;
let listing: PluginListing;
let pages: { id: string; label: string }[] | null;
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
    bundled: [{ id: "linear", kind: "issue-provider", label: "Linear", version: null }],
    plugins: [],
    moved: [],
    outdatedRunners: [],
    available: [],
  };
  pages = [];
  calls = [];
  answers = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/settings/plugins")
      return pages
        ? Response.json({ admin: true, repositories: [], entries: pages })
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
  listing.bundled.push({ id: "hoot", kind: "connected-app", label: "Hoot", version: null });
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

test("a package for an agent that ships with Paws says which copy work uses", async () => {
  const agent = { ...tracker, kind: "agent-provider" as const, bundledCopy: "1.0.0" };
  const problem = "The plugin failed to start.";
  listing.plugins = [
    {
      ...agent,
      id: "claude",
      package: "@pmdroid/paws-plugin-claude",
      label: "Claude",
      version: "3.0.0",
    },
    {
      ...agent,
      id: "codex",
      package: "@pmdroid/paws-plugin-codex",
      label: "Codex",
      state: "failed",
      problem,
    },
  ];
  listing.bundled.push({
    id: "opencode",
    kind: "agent-provider",
    label: "OpenCode",
    version: "1.0.0",
  });
  await open();
  const own = "Work uses the copy that ships with Paws, version 1.0.0.";
  expect(text()).toContain(`@pmdroid/paws-plugin-claude · version 3.0.0. ${own}`);
  expect(text()).toContain("Not in use yet");
  expect(text()).toContain(`${problem} ${own}`);
  expect(text()).toContain("Coding agent · version 1.0.0");
  const unused = "Work stays on the copy that ships with Paws for now.";
  for (const id of ["opencode", "codex"]) {
    await check("3.1.0", [], { package: `@pmdroid/paws-plugin-${id}`, id, kind: "agent-provider" });
    expect(text()).toContain(unused);
    button("Cancel").click();
    await settleReactWork();
  }
  await check("1.0.0", [], { id: "acme", kind: "agent-provider" });
  expect(text()).not.toContain(unused);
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
  listing.outdatedRunners = ["den", "attic"];
  await open();
  expect(text()).toContain("These agents will no longer ship with Paws.");
  expect(text()).toContain("These runners can't run packages yet: den, attic. Update them first.");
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
  expect(text()).toContain("Work for Lantern waits until the package is installed.");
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
  listing.moved = [{ ...orbit, version: null, bundled: false }];
  listing.available = [{ ...orbit, package: "@acme/paws-quill", label: "Quill", version: null }];
  await open();
  expect(text()).toContain("Install @acme/paws-orbit from a file, then restart Paws.");
  expect(text()).toContain("@acme/paws-quill · install it from a file");
  expect(button("Install Orbit")).toBeUndefined();
  expect(button("Install Quill")).toBeUndefined();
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

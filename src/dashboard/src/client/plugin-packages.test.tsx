import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { PLUGIN_KINDS } from "../../../plugins/api";
import { pluginKindLabel } from "./plugin-groups";
import { mountPluginPackages, type PluginListing } from "./plugin-packages";
import { openPluginsWithNote } from "./plugin-requests";
import type { PluginSummary } from "./plugin-state";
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
  source: "npm" as "npm" | "clone" | "file",
  sha256: "0123456789abcdef".repeat(4),
  rebuildable: false,
  installedAt: 1,
  state: "running" as const,
  problem: null,
};
let window: Window;
let root: HTMLElement;
let listing: PluginListing;
let pages: PluginSummary[] | null;
let health: Record<string, object>;
let switches:
  | { revision: number; entries: { id: string; label: string; enabled: boolean }[] }
  | undefined;
let opened: string[] = [];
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
    needsRestart: false,
    pluginsOff: false,
    plugins: [],
    moved: [],
    available: [],
  };
  pages = [];
  health = {};
  switches = undefined;
  calls = [];
  opened = [];
  answers = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.search === "?health=1") return Response.json({ health });
    if (url.pathname === "/api/settings/plugins" && init.method === "GET")
      return pages
        ? Response.json({ repositories: [], entries: pages, switches })
        : Response.json({ error: "Paws is restarting." }, { status: 503 });
    if (url.pathname === "/api/settings/restart")
      return Response.json({ refusal: null, instance: "one", live: ["one"], working: 0 });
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
  mountPluginPackages(root, "https://paws.example.test", (path) => opened.push(path));
  await waitFor(
    () => !!text() && text() !== "Manage packages" && !text().includes("Loading plugins…"),
    { what: "the page" },
  );
}
const asPage = ({
  id,
  kind,
  ...plugin
}: Omit<typeof tracker, "state" | "problem">): PluginSummary => ({
  ...plugin,
  id: `${kind}:${id}`,
  state: "running",
});
const row = (label: string) =>
  [...root.querySelectorAll("[data-plugin-group] .ds-setting")].find(
    (entry) => entry.querySelector("a")?.textContent === label,
  )!;
async function check(version: string, needs: string[], plugin: object = {}, parts?: object) {
  const {
    package: name,
    id,
    kind,
    label,
    data,
    words,
  } = {
    ...{ ...tracker, data: undefined as object[] | undefined, words: undefined as unknown },
    ...plugin,
  };
  answers.push(() =>
    Response.json({
      preview: { package: name, version, id, kind, label, needs, data, parts, words },
    }),
  );
  type("plugin-package-name", name);
  type("plugin-package-version", version);
  await settleReactWork();
  button("Check package").click();
  await shows("Only install plugins you trust.");
}

test("an admin checks a package, reads the warning and installs it once", async () => {
  await open();
  expect(text()).toContain("No plugins installed yet.");
  await check("1.0.0", ["network"]);
  expect(text()).toContain("Tracker · @acme/paws-tracker");
  expect(text()).toContain("It needs: network.");

  const { promise, resolve } = Promise.withResolvers<Response>();
  answers.push(() => promise);
  const install = button("Install plugin");
  install.click();
  install.click();
  listing.plugins = [{ ...tracker, state: "waiting_for_restart" }];
  pages = [{ ...asPage(tracker), state: "waiting_for_restart" }];
  resolve(Response.json({ installed: {} }));
  await shows("Acme Tracker 1.0.0 is installed. Restart Paws to start it.");
  expect(row("Acme Tracker").textContent).toContain("Starts after a restart");
  expect(calls).toEqual([
    { method: "POST", body: { package: tracker.package, version: "1.0.0", preview: true } },
    { method: "POST", body: { package: tracker.package, version: "1.0.0" } },
  ]);
});

test("the check says what an extension does, and marks the tools that change things", async () => {
  await open();
  await check(
    "1.0.0",
    ["tools.write"],
    {},
    {
      check: true,
      programs: [
        { name: "gitleaks", version: "8.30.1", hosts: [] },
        { name: "osv-scanner", version: "2.8.1", hosts: ["api.osv.dev"] },
      ],
      events: ["review.completed"],
      tools: [
        { name: "find", changes: false },
        { name: "file_issue", changes: true },
      ],
      skills: ["triage"],
      data: ["notes"],
      page: "Findings",
      signals: true,
      servers: true,
      triggers: ["A new ticket"],
      steps: [
        { title: "Look for the same", by: "code", outside: false, states: [] },
        { title: "Write a plan", by: "helper", outside: false, states: [] },
        { title: "Look into the code", by: "agent", outside: false, states: [] },
        {
          ...{ title: "Answer the ticket", by: "code", outside: true },
          states: [
            {
              ...{ name: "sending", means: "working", line: "Sent {done} to {host}", who: null },
              ...{ outside: "Sent {done}", detail: "It said {answer}" },
              facts: [
                { name: "done", kind: "count" },
                { name: "host", kind: "name" },
                { name: "answer", kind: "text" },
              ],
            },
            {
              ...{ name: "refused", means: "problem", line: "{host} refused it", who: "admin" },
              ...{ outside: null, detail: null, facts: [{ name: "host", kind: "name" }] },
            },
          ],
        },
      ],
    },
  );
  expect(text()).toContain("Workflows can start with: A new ticket.");
  expect(text()).toContain(
    "Steps for workflows: Look for the same, Write a plan (asks the background helpers), Look into the code (uses a coding agent on a virtual machine), Answer the ticket (changes something outside of Paws).",
  );
  expect(text()).toContain(
    "“Answer the ticket” says while it works: “Sent {done} to {host}”. Other places see “Sent {done}”. Inside Paws it adds “It said {answer}”. May leave Paws: done. Stays in Paws: host and answer.",
  );
  expect(text()).toContain(
    "“Answer the ticket” says when it fails: “{host} refused it”. Other places see no words of it. Stays in Paws: host. An admin has to act.",
  );
  expect(text()).toContain("It checks finished work.");
  expect(text()).toContain("It runs gitleaks 8.30.1, without internet access.");
  expect(text()).toContain("It runs osv-scanner 2.8.1, which may reach api.osv.dev.");
  expect(text()).toContain("Tools for agents: find, file_issue (changes things).");
  expect(text()).toContain("stay off until an admin allows changes");
  expect(text()).toContain("Skills for the coding agent: triage.");
  expect(text()).toContain("It keeps data in Paws: notes.");
  expect(text()).toContain("It adds the page “Findings”.");
  expect(text()).toContain("It proposes or starts work from what it hears.");
  expect(text()).toContain("It gives agents tools from the MCP servers that an admin adds");
});

test("the check shows every line that a VM provider lets Paws say", async () => {
  await open();
  const words = {
    stages: ["Acme makes the VM", "Acme starts the VM"],
    failures: [
      { line: "The VM at Acme was not ready in time", who: null },
      { line: "Acme refused the key", who: "admin" },
    ],
  };
  await check("1.0.0", ["network"], {
    ...{ id: "acme", kind: "vm-provider", label: "Acme", words },
  });
  expect(text()).toContain(
    "While it works on a VM, Paws says: “Acme makes the VM”, “Acme starts the VM”.",
  );
  expect(text()).toContain("When a VM fails, Paws says: “The VM at Acme was not ready in time”.");
  expect(text()).toContain(
    "When a VM fails, Paws says: “Acme refused the key”. An admin has to act.",
  );
});

test("an admin installs a file, and the page says that it came from one", async () => {
  listing.plugins = [{ ...tracker, source: "file" }];
  await open();
  expect(text()).toContain(
    "version 1.0.0 · installed from a file · build 0123456789ab · needs network.",
  );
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
  answers.push(() => {
    listing.plugins = [{ ...tracker, source: "file", state: "waiting_for_restart" }];
    return Response.json({ installed: {} });
  });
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

test("an update that changes the rows says that Paws converts them", async () => {
  const told = "Paws converts the saved rows of findings for this version.";
  const data = [
    { name: "findings", version: 1 },
    { name: "notes", version: 1 },
  ];
  listing.plugins = [{ ...tracker, data, rows: 1_200 }];
  await open();
  button("Update Acme Tracker").click();
  await check("2.0.0", ["network"], { data: [{ name: "findings", version: 2 }, data[1]] });
  expect(text()).toContain(told);
  expect(text()).toContain("the new version doesn’t start and all rows stay as they are.");
  await check("1.1.0", ["network"], { data });
  await waitFor(() => !text().includes(told), { what: "the other version" });
});

test("a failed start shows its reason and the version that runs instead", async () => {
  pages = [
    {
      ...asPage(tracker),
      version: "2.0.0",
      state: "failed",
      reason: "The plugin took too long to start.",
      runningVersion: "1.0.0",
    },
  ];
  await open();
  expect(row("Acme Tracker").textContent).toContain("Failed to start");
  expect(row("Acme Tracker").textContent).toContain(
    "The plugin took too long to start. Version 1.0.0 is running instead.",
  );
});

test("removing asks first and says what still uses the plugin", async () => {
  listing.plugins = [tracker];
  await open();
  button("Remove Acme Tracker").click();
  await settleReactWork();
  expect(calls).toEqual([]);
  answers.push(() =>
    Response.json(
      { error: "This plugin is still in use. Disconnect it or turn it off on its page first." },
      { status: 400 },
    ),
  );
  button("Remove Acme Tracker").click();
  await shows("This plugin is still in use. Disconnect it or turn it off on its page first.");
  expect(calls).toEqual([{ method: "DELETE", body: { package: tracker.package } }]);
});

test("removing keeps the plugin's data unless the admin ticks the box", async () => {
  listing.plugins = [{ ...tracker, data: [{ name: "findings", version: 1 }], rows: 1_200 }];
  await open();
  expect(text()).not.toContain("Also delete its data");
  button("Remove Acme Tracker").click();
  await shows("Also delete its data (1,200 rows)");
  const box = [...root.querySelectorAll("label")]
    .find((label) => label.textContent.includes("Also delete its data"))!
    .querySelector("input")!;
  expect(box.checked).toBe(false);
  box.click();
  await settleReactWork();
  answers.push(() => Response.json({ error: "Try again." }, { status: 400 }));
  button("Remove Acme Tracker").click();
  await shows("Try again.");
  expect(calls).toEqual([
    { method: "DELETE", body: { package: tracker.package, deleteData: true } },
  ]);
});

const orbit = {
  package: "@acme/paws-orbit",
  version: "1.0.0",
  source: "npm" as "npm" | "clone",
  id: "orbit",
  kind: "issue-provider" as const,
  label: "Orbit",
};

test("an admin installs the package of a plugin in use with one button", async () => {
  listing.moved = [orbit];
  await open();
  expect(text()).toContain("This plugin isn’t installed, so its work waits.");
  answers.push(() => {
    listing.moved = [];
    listing.plugins = [{ ...tracker, ...orbit, state: "waiting_for_restart" }];
    return Response.json({ installed: { package: orbit.package, version: orbit.version } });
  });
  button("Install Orbit").click();
  await shows("Orbit 1.0.0 is installed. Restart Paws to start it.");
  expect(calls).toEqual([
    { method: "POST", body: { package: "@acme/paws-orbit", version: "1.0.0" } },
  ]);
  expect(text()).not.toContain("Needs its own package");
});

test("a plugin that names others opens its page once it is installed, and an update doesn't", async () => {
  listing.available = [{ ...orbit, id: "orbit" }];
  await open();
  const line = { key: "extension:tools", state: "install" };
  const answer = () => {
    listing.available = [];
    listing.plugins = [{ ...tracker, ...orbit, state: "waiting_for_restart" }];
    pages = [{ ...asPage({ ...tracker, ...orbit }), worksWith: [line] }];
    return Response.json({ installed: { package: orbit.package, version: orbit.version } });
  };
  answers.push(answer);
  button("Install Orbit").click();
  await waitFor(() => opened.length > 0, { what: "the plugin's page" });
  expect(opened).toEqual([`/workspace/plugins/${orbit.kind}/${orbit.id}`]);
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
      listing.moved = [agent("lantern", "Lantern"), orbit];
      return Response.json({ installed: {} });
    },
  );
  button("Install Lantern, Quill").click();
  await shows("Lantern: npm is down.");
  await shows("Quill 1.0.0 is installed.");
  expect(text()).toContain("Work for Lantern waits until its package is installed.");
  answers.push(() => {
    listing.moved = [orbit];
    return Response.json({ installed: {} });
  });
  button("Install Lantern").click();
  await shows("Lantern 1.0.0 is installed.");
  expect(calls.map(({ body }) => (body as { package: string }).package)).toEqual([
    "@acme/paws-lantern",
    "@acme/paws-quill",
    "@acme/paws-lantern",
  ]);
  expect(button("Install Orbit")).toBeDefined();
});

test("a new Paws offers its known plugins, and says which of them need a restart", async () => {
  const agent = {
    ...orbit,
    package: "@acme/paws-quill",
    id: "quill",
    kind: "agent-provider" as const,
    label: "Quill",
  };
  listing.available = [agent, orbit];
  await open();
  answers.push(() => Response.json({ installed: {} }));
  button("Install Quill").click();
  await shows("Quill 1.0.0 is installed.");
  expect(text()).not.toContain("before you restart");
  answers.push(() => {
    listing.plugins = [{ ...tracker, ...orbit, state: "waiting_for_restart" }];
    return Response.json({ installed: {} });
  });
  button("Install Orbit").click();
  await shows("Orbit 1.0.0 is installed.");
  expect(text()).toContain("You can install more before you restart.");
  expect(calls.map(({ body }) => body)).toEqual([
    { package: "@acme/paws-quill", version: "1.0.0" },
    { package: "@acme/paws-orbit", version: "1.0.0" },
  ]);
});

test("every plugin kind that Paws knows has a name, and an unknown one reads as a plugin", () => {
  for (const kind of PLUGIN_KINDS) expect(pluginKindLabel(kind)).not.toBe("Plugin");
  expect(pluginKindLabel("future-kind")).toBe("Plugin");
});

test("the plugins on offer show the name of their kind", async () => {
  listing.available = [
    ["vault", "secrets-provider"],
    ["tools", "agent-tool"],
    ["ci", "extension"],
    ["next", "future-kind"],
  ].map(([id, kind]) => ({
    ...orbit,
    package: `@acme/paws-${id}`,
    id: id!,
    kind: kind!,
    label: id!,
  }));
  await open();
  await shows("@acme/paws-next");
  for (const part of [
    "Secrets provider · @acme/paws-vault",
    "Agent tool · @acme/paws-tools",
    "Extension · @acme/paws-ci",
    "Plugin · @acme/paws-next",
  ])
    expect(text()).toContain(part);
  expect(text()).not.toContain("undefined");
});

test("with several workspaces, a missing plugin says why nobody can install it here", async () => {
  listing.canInstall = false;
  listing.moved = [orbit];
  await open();
  expect(text()).toContain(
    "This plugin isn’t installed, so its work waits. This Paws has more than one workspace, so no single workspace can install it.",
  );
  expect(button("Install Orbit")).toBeUndefined();
});

test("a plugin that isn't on npm yet asks for its file", async () => {
  listing.moved = [{ ...orbit, version: null, source: null }];
  listing.available = [
    { ...orbit, version: null, source: null, package: "@acme/paws-quill", label: "Quill" },
  ];
  await open();
  expect(text()).toContain("Install @acme/paws-orbit from a file.");
  expect(text()).toContain("@acme/paws-quill · install it from a file");
  expect(button("Install Orbit")).toBeUndefined();
  expect(button("Install Quill")).toBeUndefined();
});

test("a plugin that Paws builds from its own source installs, and updates, with one button", async () => {
  const quill = { ...orbit, package: "@acme/paws-quill", id: "quill", label: "Quill" };
  listing.available = [{ ...quill, source: "clone" }];
  mountPluginPackages(root, "https://paws.example.test", (path) => opened.push(path));
  await shows("@acme/paws-quill · version 1.0.0 · built from this Paws’ source");
  const answer = (version: string, unchanged: boolean) => () => {
    const state = version === "1.0.0" ? "running" : "waiting_for_restart";
    listing.available = [];
    listing.plugins = [
      { ...tracker, ...quill, version, source: "clone", rebuildable: true, state },
    ];
    return Response.json({ installed: { package: quill.package, version }, unchanged });
  };
  answers.push(answer("1.0.0", false));
  button("Install Quill").click();
  await shows("Quill 1.0.0 is installed.");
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
  pages = [asPage(tracker)];
  await open();
  expect(text()).toContain("Acme Tracker");
  expect(root.querySelector("form")).toBeNull();
  expect(root.querySelectorAll("button")).toHaveLength(0);
});

test("the catalog connects agents with the providers offered by the workspace", async () => {
  pages = [
    {
      id: "agent-provider:editor",
      label: "Editor",
      defaultProvider: {
        current: "models",
        choices: [
          { id: "models", label: "Model service" },
          { id: "alternative", label: "Alternative" },
        ],
      },
    },
    { id: "inference-provider:models", label: "Model service" },
    { id: "inference-provider:alternative", label: "Alternative" },
  ];
  await open();
  const hints = [...root.querySelectorAll("[data-plugin-group] .ds-hint")].map(
    (el) => el.textContent,
  );
  expect(hints).toEqual([
    "Inference provider · Editor",
    "Coding agent · Model service",
    "Inference provider · Editor",
  ]);
});

test("every plugin shows once, under the job of its kind, and its name opens its page", async () => {
  const jobs: Record<(typeof PLUGIN_KINDS)[number], string> = {
    "issue-provider": "Trackers and code",
    "code-host": "Trackers and code",
    "agent-provider": "Agents and models",
    "inference-provider": "Agents and models",
    "model-catalog": "Agents and models",
    stage: "Checks",
    language: "Checks",
    "vm-provider": "Machines",
    network: "Machines",
    "agent-tool": "Tools and secrets",
    "secrets-provider": "Tools and secrets",
    "connected-app": "Tools and secrets",
    extension: "Tools and secrets",
    exporter: "Reports",
  };
  pages = PLUGIN_KINDS.map((kind) => ({ id: `${kind}:sample`, label: `Sample ${kind}` }));
  switches = {
    revision: 1,
    entries: [{ id: "agent-provider:sample", label: "Sample", enabled: true }],
  };
  await open();
  const shown = [...root.querySelectorAll("[data-plugin-group]")].flatMap((group) =>
    [...group.querySelectorAll(".ds-setting a")].map((link) => [
      link.getAttribute("href"),
      group.querySelector("h2")!.textContent,
    ]),
  );
  expect(shown).toHaveLength(PLUGIN_KINDS.length);
  expect(Object.fromEntries(shown)).toEqual(
    Object.fromEntries(
      Object.entries(jobs).map(([kind, job]) => [`/workspace/plugins/${kind}/sample`, job]),
    ),
  );
  expect([...root.querySelectorAll("[data-plugin-group] h2")].map((h) => h.textContent)).toEqual([
    "Trackers and code",
    "Agents and models",
    "Checks",
    "Machines",
    "Tools and secrets",
    "Reports",
  ]);
});

test("the catalogue and package manager have separate views", async () => {
  listing.plugins = [tracker];
  pages = [asPage(tracker)];
  await open();
  const catalog = root.querySelector<HTMLElement>("[data-catalog-list]")!;
  const manager = root.querySelector<HTMLElement>("[data-package-manager]")!;
  expect(catalog.hidden).toBe(false);
  expect(manager.hidden).toBe(true);
  button("Manage packages").click();
  await waitFor(() => !manager.hidden, { what: "manager" });
  expect(catalog.hidden).toBe(true);
  button("Back to plugins").click();
  await waitFor(() => !catalog.hidden, { what: "catalogue" });
  const headings = [...root.querySelectorAll("h2, h3")].map((h) => h.textContent);
  expect(headings.slice(0, 3)).toEqual([
    "Trackers and code",
    "Update or remove",
    "Install a plugin",
  ]);
});

test("two plugins with one name show their packages", async () => {
  pages = [
    asPage(tracker),
    asPage({ ...tracker, id: "other", package: "@example/tracker" }),
    asPage({ ...tracker, id: "orbit", package: "@acme/paws-orbit", label: "Orbit" }),
  ];
  await open();
  const listed = root.querySelector("[data-plugin-group]")!.textContent;
  expect(listed).toContain("@acme/paws-tracker");
  expect(listed).toContain("@example/tracker");
  expect(listed).not.toContain("@acme/paws-orbit");
});

test("each plugin shows its health, and one that doesn't run isn't checked", async () => {
  pages = [
    asPage(tracker),
    asPage({ ...tracker, id: "orbit", label: "Orbit" }),
    { ...asPage({ ...tracker, id: "fern", label: "Fern" }), state: "off" },
  ];
  health = {
    "issue-provider:acme-tracker": { state: "working", checkedAt: null },
    "issue-provider:orbit": { state: "failing", checkedAt: null, text: "The key was refused." },
  };
  await open();
  await waitFor(() => row("Orbit").textContent.includes("Not working"), { what: "health" });
  expect(row("Acme Tracker").textContent).toContain("Working");
  expect(row("Orbit").textContent).toContain("The key was refused.");
  expect(row("Fern").textContent).toContain("Paws was started with PAWS_PLUGINS=off.");
  expect(row("Fern").textContent).toContain("Not checked");
});

test("a failed answer keeps the list's place, and Try again loads it", async () => {
  pages = null;
  await open();
  expect(text()).toContain("Paws can’t load the plugin list. Paws is restarting.");
  expect(root.querySelector("#plugin-package-name")).not.toBeNull();
  pages = [asPage(tracker)];
  button("Try again").click();
  await waitFor(() => row("Acme Tracker"), { what: "the list" });
  expect(text()).not.toContain("Paws can’t load the plugin list.");
});

test("a note from the page of a removed plugin shows once", async () => {
  openPluginsWithNote(() => {}, "Orbit isn’t installed.");
  await open();
  expect(root.querySelector('[role="status"]')!.textContent).toBe("Orbit isn’t installed.");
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

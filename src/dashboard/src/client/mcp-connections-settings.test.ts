import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { unmountReactRoots } from "./react-roots";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "confirm"] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;

const ACTIVE = {
  id: "g1",
  label: "Ada's laptop",
  client: "Claude Code",
  scopes: ["paws:read"],
  repositories: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  expiresAt: "2027-01-01T10:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  state: "active",
};

beforeEach(() => {
  clearSettingsLoads();
  window = new Window({ url: "https://paws.example/dashboard/settings/account" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? () => true
          : (window as unknown as Record<string, unknown>)[name];
  }
});

afterEach(async () => {
  await unmountReactRoots();
  settingsPageShown(null);
  globalThis.fetch = realFetch;
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = saved.get(name);
  await window.happyDOM.close();
});

async function shown(answer: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init ? { init } : {}) });
    return Response.json(answer(url, init));
  }) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  initializeMcpConnections(root, "csrf");
  settingsPageShown("account");
  const section = root.querySelector<HTMLElement>("#mcp-connections")!;
  for (let round = 0; round < 100 && section.textContent?.includes("Loading"); round++)
    await settleReactWork(1);
  return { section, calls };
}

test("with no connections it explains how to connect a client", async () => {
  const { section } = await shown(() => ({ connections: [] }));
  expect(section.querySelector("h2")?.textContent).toBe("MCP connections");
  expect(section.textContent).toContain(
    "claude mcp add --transport http paws https://paws.example/mcp",
  );
  expect(section.querySelector("[data-revoke]")).toBeNull();
});

test("lists connections and revokes one with the CSRF header", async () => {
  let revoked = false;
  const { section, calls } = await shown((url) => {
    if (url.endsWith("/revoke")) {
      revoked = true;
      return { revoked: true };
    }
    return {
      connections: [
        revoked ? { ...ACTIVE, state: "revoked", revokedAt: "2026-12-21T10:00:00.000Z" } : ACTIVE,
        { ...ACTIVE, id: "g2", label: "Old", state: "expired", repositories: ["acme/app"] },
      ],
    };
  });
  const rows = section.querySelectorAll("[data-connection]");
  expect(rows.length).toBe(2);
  expect(rows[0]!.textContent).toContain("Ada's laptop");
  expect(rows[0]!.textContent).toContain("Claude Code");
  expect(rows[0]!.textContent).toContain("Active");
  expect(rows[0]!.textContent).toContain("Last usedNever");
  expect(rows[1]!.textContent).toContain("Expired");
  expect(rows[1]!.textContent).toContain("acme/app");
  expect(rows[1]!.querySelector("[data-revoke]")).toBeNull();
  rows[0]!.querySelector<HTMLButtonElement>("[data-revoke]")!.click();
  for (let round = 0; round < 100 && !section.textContent?.includes("Connection revoked."); round++)
    await settleReactWork(1);
  const post = calls.find((call) => call.url === "/api/mcp-connections/revoke")!;
  const init = post.init!;
  expect(init.method).toBe("POST");
  expect((init.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf");
  expect(JSON.parse(String(init.body))).toEqual({ id: "g1" });
  expect(section.querySelector("[data-connection]")!.textContent).toContain("Revoked");
  expect(section.querySelector("[data-revoke]")).toBeNull();
});

test("a declined confirmation sends nothing", async () => {
  (globalThis as Record<string, unknown>).confirm = () => false;
  const { section, calls } = await shown(() => ({ connections: [ACTIVE] }));
  section.querySelector<HTMLButtonElement>("[data-revoke]")!.click();
  await settleReactWork(1);
  expect(calls.map((call) => call.url)).toEqual(["/api/mcp-connections"]);
});

test("shows a write connection's approved repositories and saves a change", async () => {
  const write = {
    ...ACTIVE,
    scopes: ["paws:runtime:read", "paws:work:write"],
    startRepositories: ["acme/app"],
    startableRepositories: ["acme/api", "acme/app"],
  };
  let chosen: string[] | null = null;
  const { section, calls } = await shown((url, init) => {
    if (url.endsWith("/start-repositories")) {
      chosen = (JSON.parse(String(init!.body)) as { startRepositories: string[] })
        .startRepositories;
      return { startRepositories: chosen };
    }
    return {
      connections: [{ ...write, startRepositories: chosen ?? write.startRepositories }, ACTIVE],
    };
  });
  const rows = section.querySelectorAll("[data-connection]");
  expect(rows[0]!.textContent).toContain("Can add and start work");
  expect(rows[0]!.textContent).toContain("Starts approved in advance in acme/app.");
  expect(rows[1]!.querySelector("[data-write]")).toBeNull();
  expect(rows[1]!.textContent).toContain("Can read Paws");
  const form = rows[0]!.querySelector<HTMLFormElement>("[data-start-form]")!;
  expect(form.hidden).toBe(true);
  rows[0]!.querySelector<HTMLButtonElement>("[data-edit-starts]")!.click();
  expect(form.hidden).toBe(false);
  for (const input of form.querySelectorAll<HTMLInputElement>('input[name="start-repository"]'))
    input.checked = input.value === "acme/api";
  form.dispatchEvent(new window.Event("submit", { cancelable: true }) as unknown as Event);
  for (
    let round = 0;
    round < 100 && !section.textContent?.includes("Approved repositories saved.");
    round++
  )
    await settleReactWork(1);
  const post = calls.find((call) => call.url === "/api/mcp-connections/start-repositories")!;
  expect(post.init!.method).toBe("POST");
  expect((post.init!.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf");
  expect(JSON.parse(String(post.init!.body))).toEqual({
    id: "g1",
    startRepositories: ["acme/api"],
  });
  expect(section.querySelector("[data-start-repositories]")!.textContent).toBe(
    "Starts approved in advance in acme/api.",
  );
});

test("a write connection with no approved repositories says starts wait", async () => {
  const { section } = await shown(() => ({
    connections: [
      {
        ...ACTIVE,
        scopes: ["paws:runtime:read", "paws:work:write"],
        startRepositories: [],
        startableRepositories: [],
      },
    ],
  }));
  expect(section.textContent).toContain("Every start waits for your approval.");
  expect(section.querySelector("[data-edit-starts]")).toBeNull();
});

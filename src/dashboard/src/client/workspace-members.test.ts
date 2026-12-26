import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAccess } from "./workspace";
import {
  createMembersSettings,
  type MemberFilter,
  type WorkspaceMemberRow,
} from "./workspace-members";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "window",
  "navigator",
  "Node",
  "Element",
  "Event",
  "MouseEvent",
  "document",
  "location",
  "sessionStorage",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLDialogElement",
  "HTMLFormElement",
  "HTMLSelectElement",
  "CSS",
] as const;
const saved = new Map<string, unknown>();
let window: Window;
let requests: { url: string; init: RequestInit | undefined }[];
let members: WorkspaceMemberRow[];
let userId: string | null;

const NOW = Date.UTC(2026, 10, 4, 12);

function member(input: Partial<WorkspaceMemberRow> & { id: string }): WorkspaceMemberRow {
  return {
    name: input.id,
    email: `${input.id}@example.com`,
    role: "member",
    active: 1,
    revokedAt: null,
    revokedBy: null,
    revokedByName: null,
    lastSignInAt: NOW,
    runners: 0,
    openItems: 0,
    ...input,
  };
}

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/settings/members" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="">';
  requests = [];
  userId = "ada";
  members = [
    member({ id: "ada", name: "Ada Admin", role: "admin" }),
    member({ id: "bo", name: "Bo Builder", runners: 2, openItems: 3, lastSignInAt: null }),
    member({
      id: "cy",
      name: "Cy Gone",
      revokedAt: NOW,
      revokedBy: "ada",
      revokedByName: "Ada Admin",
    }),
    member({ id: "di", name: "Di Left", active: 0 }),
  ];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (String(url) === "/api/auth/session")
      return userId === null
        ? new Response(null, { status: 404 })
        : Response.json({
            userId,
            role: "admin",
            workspaceId: "w",
            csrfToken: "csrf-1",
            workspaces: [],
          });
    requests.push({ url: String(url), init });
    return init?.method === "PUT"
      ? Response.json({ ok: true })
      : Response.json({ members: structuredClone(members) });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function open(user: string | null = "ada") {
  userId = user;
  await initializeWorkspaceAccess(() => "members");
  window.document.body.innerHTML =
    '<div id="settings-head-actions"></div><div id="members-settings"></div>';
  const root = window.document.querySelector("#members-settings") as unknown as HTMLElement;
  createMembersSettings().mount(root);
  await settle();
  return root;
}

function row(root: HTMLElement, id: string): HTMLElement {
  return root.querySelector<HTMLElement>(`tr[data-member="${id}"]`)!;
}

const refresh = () =>
  window.document.querySelector("#settings-head-actions button") as unknown as HTMLButtonElement;

function click(element: Element) {
  element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
}

function puts() {
  return requests
    .filter((request) => request.init?.method === "PUT")
    .map((request) => ({
      url: request.url,
      csrf: new Headers(request.init!.headers).get("x-paws-csrf"),
      body: JSON.parse(String(request.init!.body)) as unknown,
    }));
}

test("the table renders name, email, role, status, last sign-in, runners and open items", async () => {
  const root = await open();
  expect([...root.querySelectorAll("th")].map((cell) => cell.textContent)).toEqual([
    "Member",
    "Role",
    "Status",
    "Last sign-in",
    "Runners",
    "Open items",
  ]);
  const cells = [...row(root, "bo").querySelectorAll("td")].map((cell) => cell.textContent);
  expect(cells[0]).toContain("Bo Builder");
  expect(cells[0]).toContain("bo@example.com");
  expect(cells[1]).toStartWith("Member");
  expect(cells[2]).toBe("Active");
  expect(cells[3]).toBe("Never");
  expect(cells[4]).toBe("2");
  expect(cells[5]).toBe("3");
  expect(row(root, "cy").textContent).toContain("Revoked");
  expect(row(root, "cy").textContent).toContain("by Ada Admin");
  expect(row(root, "cy").querySelector("time")!.getAttribute("datetime")).toBe(
    new Date(NOW).toISOString(),
  );
  expect(row(root, "di").textContent).toContain("Not in Linear");
});

test("the filter shows all, active or revoked members", async () => {
  const root = await open();
  const shown = () =>
    [...root.querySelectorAll("tbody tr")].map((tr) => tr.getAttribute("data-member"));
  const button = (filter: MemberFilter) =>
    root.querySelector<HTMLButtonElement>(`[data-member-filter="${filter}"]`)!;
  expect([...root.querySelectorAll("[data-member-filter]")].map((tab) => tab.textContent)).toEqual([
    "All4",
    "Active2",
    "Revoked1",
  ]);
  expect(shown()).toEqual(["ada", "bo", "cy", "di"]);
  click(button("active"));
  expect(shown()).toEqual(["ada", "bo"]);
  button("revoked").focus();
  click(button("revoked"));
  expect(shown()).toEqual(["cy"]);
  expect(button("revoked").getAttribute("aria-pressed")).toBe("true");
  expect(button("all").getAttribute("aria-pressed")).toBe("false");
  expect(window.document.activeElement as unknown).toBe(button("revoked"));
});

test("a role change puts the new role with the CSRF token", async () => {
  members[1] = member({ id: "bo", name: "Bo Builder" });
  members.push(member({ id: "eve", name: "Eve Admin", role: "admin" }));
  const root = await open();
  const change = row(root, "bo").querySelector<HTMLButtonElement>("[data-member-role]")!;
  expect(change.textContent).toBe("Make admin");
  click(change);
  await settle();
  expect(puts()).toEqual([
    { url: "/api/workspaces/members", csrf: "csrf-1", body: { userId: "bo", role: "admin" } },
  ]);
  expect(root.querySelector("[data-members-feedback]")!.textContent).toBe(
    "Bo Builder is now an admin.",
  );
});

test("revoke confirms with the counts, then puts revoked with the CSRF token", async () => {
  const root = await open();
  click(row(root, "bo").querySelector("[data-member-revoke]")!);
  const dialog = root.querySelector<HTMLDialogElement>("dialog")!;
  expect(dialog.open).toBe(true);
  const items = [...dialog.querySelectorAll("li")].map((item) => item.textContent);
  expect(items).toEqual([
    "Signed out of Paws now.",
    "2 runners revoked.",
    "3 open items stopped.",
    "Can't sign in or delegate to Paws again until an admin restores access.",
  ]);
  expect(puts()).toEqual([]);
  click(dialog.querySelector("[data-member-confirm]")!);
  await settle();
  expect(puts()).toEqual([
    { url: "/api/workspaces/members", csrf: "csrf-1", body: { userId: "bo", revoked: true } },
  ]);
});

test("cancelling the revoke dialog changes nothing", async () => {
  const root = await open();
  click(row(root, "bo").querySelector("[data-member-revoke]")!);
  click(root.querySelector("dialog")!.querySelector('[value="cancel"]')!);
  expect(root.querySelector<HTMLDialogElement>("dialog")!.open).toBe(false);
  await settle();
  expect(puts()).toEqual([]);
});

test("a revoked row restores access", async () => {
  const root = await open();
  expect(row(root, "cy").querySelector("[data-member-revoke]")).toBeNull();
  expect(row(root, "cy").querySelector("[data-member-role]")).toBeNull();
  click(row(root, "cy").querySelector("[data-member-restore]")!);
  await settle();
  expect(puts()).toEqual([
    { url: "/api/workspaces/members", csrf: "csrf-1", body: { userId: "cy", revoked: false } },
  ]);
});

test("your own row can change your role but not revoke you", async () => {
  members.push(member({ id: "eve", name: "Eve Admin", role: "admin" }));
  const root = await open();
  expect(row(root, "ada").querySelector("[data-member-revoke]")).toBeNull();
  expect(row(root, "ada").querySelector("[data-member-role]")?.textContent).toBe("Make member");
  expect(row(root, "ada").textContent).toContain("(you)");
  expect(row(root, "eve").querySelector("[data-member-revoke]")).not.toBeNull();
});

test("a member who left Linear can only be revoked", async () => {
  const root = await open();
  const menu = row(root, "di").querySelector("[popover]")!;
  expect([...menu.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Revoke access",
  ]);
});

test("the last admin has no menu, and the page says why", async () => {
  const root = await open("bo");
  const last = row(root, "ada");
  expect(last.querySelector("button")).toBeNull();
  expect(last.querySelectorAll("td")[1]!.textContent).toBe("Admin");
  expect(root.querySelector("[data-members-table]")!.textContent).toContain(
    "The workspace must keep an active admin.",
  );
});

test("the menu button names the member and opens the menu of that row", async () => {
  const root = await open();
  const button = row(root, "bo").querySelector("button")!;
  expect(button.textContent).toBe("Member, change role or access for Bo Builder");
  expect(button.getAttribute("popovertarget")).toBe(row(root, "bo").querySelector("[popover]")!.id);
});

test("Refresh members reads the list again and keeps it when that fails", async () => {
  const root = await open();
  expect(refresh().textContent).toBe("Refresh members");
  members = members.slice(0, 2);
  click(refresh());
  await settle();
  expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  click(refresh());
  await settle();
  expect(root.querySelector("[data-members-feedback]")!.textContent).toContain(
    "Members could not be loaded.",
  );
  expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(refresh().disabled).toBe(false);
});

test("without workspace sign-in the page says what is missing", async () => {
  const root = await open(null);
  expect(root.textContent).toBe("Configure workspace sign-in to manage members.");
  expect(requests).toEqual([]);
});

test("member search matches email or role without changing access", async () => {
  const root = await open();
  const field = root.querySelector<HTMLInputElement>("[data-member-query]")!;
  const query = (term: string) => {
    field.value = term;
    field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    return Array.from(root.querySelectorAll("tr[data-member]"), (entry) =>
      entry.getAttribute("data-member"),
    );
  };
  expect(query("Bo@EXAMPLE")).toEqual(["bo"]);
  expect(query("admin")).toEqual(["ada"]);
  expect(row(root, "ada").querySelector("[data-member-role]")).toBeNull();
  expect(query("")).toEqual(["ada", "bo", "cy", "di"]);
  expect(puts()).toEqual([]);
});

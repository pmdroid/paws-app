import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { initializeAccountSettings, type SignedInAccount } from "./account-settings";
import { unmountReactRoots } from "./react-roots";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const globals = globalThis as Record<string, unknown>;
const saved = GLOBALS.map((name) => globals[name]);
const realFetch = globalThis.fetch;
let window: Window;

beforeEach(() => {
  window = new Window({ url: "https://paws.example/dashboard/settings/account" });
  for (const name of GLOBALS)
    globals[name] = name === "window" ? window : (window as unknown as typeof globals)[name];
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
});

afterEach(async () => {
  await settleReactWork(1);
  await unmountReactRoots();
  clearSettingsLoads();
  globalThis.fetch = realFetch;
  GLOBALS.forEach((name, index) => (globals[name] = saved[index]));
  await window.happyDOM.close();
});

function open(account: Partial<SignedInAccount> = {}, signOut = async () => {}): HTMLElement {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  initializeAccountSettings(
    root,
    {
      user: { name: "Ada", email: "ada@example.com" },
      role: "admin",
      workspace: "Acme",
      csrfToken: "csrf",
      linear: true,
      ...account,
    },
    signOut,
  );
  settingsPageShown("account");
  return root;
}

const headings = (root: HTMLElement) =>
  [...root.querySelectorAll("h2")].map((heading) => heading.textContent);
test("appearance and identity precede GitHub credit and personal settings", () => {
  const root = open();
  expect(headings(root)).toEqual([
    "Appearance",
    "Signed in with Linear",
    "Agents",
    "GitHub credit",
    "Linear updates",
    "Display",
    "MCP connections",
  ]);
  expect(root.querySelector(".adm-person b")?.textContent).toBe("Ada");
  expect(root.querySelector(".adm-person small")?.textContent).toBe("ada@example.com");
  expect(root.querySelector(".adm-profile .adm-row")?.textContent).toContain("AcmeAdmin");
});

test("signing in with GitHub leaves out Linear, and an unknown person shows their role", () => {
  const root = open({ linear: false, user: null, role: "member" });
  expect(headings(root)).toEqual([
    "Appearance",
    "Signed in with GitHub",
    "Agents",
    "Workspace",
    "GitHub credit",
    "Display",
    "MCP connections",
  ]);
  expect(root.textContent).not.toContain("Linear");
  expect(root.querySelector(".adm-profile .adm-row")?.textContent).toContain("AcmeMember");
});

test("a failed sign-out says so under the button", async () => {
  const root = open({}, async () => {
    throw new Error("Sign-out failed. Reload to try again.");
  });
  root.querySelector<HTMLButtonElement>("#workspace-signout")!.click();
  await settleReactWork(1);
  expect(root.querySelector("#workspace-feedback")!.textContent).toBe(
    "Sign-out failed. Reload to try again.",
  );
});

test.each(["admin", "member"])("%s manages tracker links", async (role) => {
  const tracker = { source: "linear", label: "Linear", linked: true };
  const calls: string[] = [];
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (!path.includes("issue-sources")) return new Response(null, { status: 503 });
    if (init.method !== "POST") return Response.json({ sources: [tracker] });
    calls.push(path);
    expect(init.headers).toEqual({ "x-paws-csrf": "csrf" });
    tracker.linked = false;
    return path.endsWith("/unlink")
      ? Response.json({})
      : Response.json({ error: "Already linked" }, { status: 409 });
  }) as unknown as typeof fetch;
  const root = open({ role, linear: false });
  const button = () => root.querySelector<HTMLButtonElement>("[data-tracker]")!;
  await settleReactWork(1);
  expect(button().textContent).toBe("Unlink Linear");
  button().click();
  await settleReactWork(1);
  expect(button().textContent).toBe("Link Linear");
  button().click();
  await settleReactWork(1);
  expect(root.textContent).toContain("Already linked");
  const path = "/api/settings/issue-sources/linear";
  expect(calls).toEqual([path + "/unlink", path + "/link"]);
});

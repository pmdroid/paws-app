import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import { createAgentAccountSettings, type CentralAccount } from "./agent-account-settings";
import type { ProviderKey } from "./provider-keys";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "requestAnimationFrame",
] as const;
const ACCOUNTS = "/api/runners/agent-accounts";
const host = globalThis as Record<string, unknown>;
const kept = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let page: Window;
let root: HTMLElement;
let accounts: CentralAccount[];
let sent: string[];
let refuse: boolean;
let providers: ProviderKey[];
let answers: Record<string, () => Response>;
let setup: () => Response;
let listing: { admin?: boolean };

const account = (id: string, agent = "claude"): CentralAccount => ({
  id,
  agent,
  extraUsage: false,
  signingIn: false,
  credential: null,
  usage: null,
});

beforeEach(async () => {
  page = new Window({ url: "http://127.0.0.1:8787/settings/agent-accounts" });
  for (const name of GLOBALS) {
    kept.set(name, host[name]);
    host[name] = name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="test">';
  root = document.body.appendChild(document.createElement("div"));
  accounts = [];
  sent = [];
  refuse = false;
  providers = [];
  answers = {};
  setup = () => Response.json({});
  listing = {};
  globalThis.fetch = (async ({ pathname }: URL, init: RequestInit) => {
    const error = (message: string, status: number) =>
      Response.json({ error: message }, { status });
    if (pathname === "/api/agents") return Response.json({ admin: true, agents: bundledAgents });
    if (pathname === "/api/auth/session") return Response.json({ userId: "user-1" });
    if (pathname === "/api/runners") return Response.json({ runners: [] });
    if (pathname === "/api/setup") return setup();
    if (init.method === "GET")
      return Response.json({ canManage: true, accounts, providers, ...listing });
    sent.push(`${init.method} ${pathname} ${String(init.body)}`);
    const answer = answers[pathname];
    if (answer) return answer();
    if (init.method === "POST") {
      if (accounts.length) return error("This member already has a Claude account.", 409);
      accounts = [account("A1")];
      return Response.json({ id: "A1" });
    }
    if (refuse) return error("Claude refused this token.", 400);
    accounts = [{ ...accounts[0]!, credential: { refreshedAt: 1, runner: null } }];
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  createAgentAccountSettings().mount(root, "http://127.0.0.1:8787");
  await waitFor(() => root.querySelector("[data-account-token]") !== null);
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of kept) host[name] = value;
  kept.clear();
  await page.happyDOM.close();
});

async function save(token: string, shown: string) {
  const form = root.querySelector<HTMLFormElement>("[data-account-token]")!;
  form.querySelector("input")!.value = token;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(() => (root.textContent ?? "").includes(shown));
}

test("a refused token can be tried again on the same account", async () => {
  refuse = true;
  await save("first", "Claude refused this token.");
  refuse = false;
  await save("second", "Signed in");
  expect(sent).toEqual([
    `POST ${ACCOUNTS} {"agent":"claude"}`,
    `PUT ${ACCOUNTS}/A1/token {"token":"first"}`,
    `PUT ${ACCOUNTS}/A1/token {"token":"second"}`,
  ]);
});

test("an account another tab added is used on the next try", async () => {
  accounts = [account("A9")];
  await save("first", "This member already has a Claude account.");
  await save("second", "Signed in");
  expect(sent).toEqual([
    `POST ${ACCOUNTS} {"agent":"claude"}`,
    `PUT ${ACCOUNTS}/A9/token {"token":"second"}`,
  ]);
});

async function mountAgain(ready: string) {
  root.remove();
  root = document.body.appendChild(document.createElement("div"));
  createAgentAccountSettings().mount(root, "http://127.0.0.1:8787");
  await waitFor(() => root.querySelector(ready) !== null);
}

test("a key for a provider that was removed meanwhile says why it wasn't saved", async () => {
  const north = { name: "north", label: "North", saved: false, state: "missing" as const };
  providers = [{ ...north, key: null, agents: ["Claude"] }];
  await mountAgain('[data-key-action="add"]');
  root.querySelector<HTMLButtonElement>('[data-key-action="add"]')!.click();
  await waitFor(() => !!root.querySelector('[data-provider-key="north"]'));
  answers[`${ACCOUNTS}/provider-keys/north`] = () => {
    providers = [];
    return Response.json({ error: "This provider isn't installed." }, { status: 404 });
  };
  const form = root.querySelector<HTMLFormElement>('[data-provider-key="north"]')!;
  form.querySelector("input")!.value = "key";
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(() => (root.textContent ?? "").includes("This provider isn't installed."));
  expect(root.querySelector('[data-provider-key="north"]')).toBeNull();
});

async function browserSignIn(changed: Partial<CentralAccount>, ready: string) {
  accounts = [account("A2", "opencode")];
  const button = '[data-sign-in-options="opencode"] [data-account-action="browser"]';
  await mountAgain(button);
  answers[`${ACCOUNTS}/A2/browser-sign-in`] = () =>
    Response.json({ url: "https://north.example/authorize" });
  accounts = [{ ...accounts[0]!, ...changed }];
  root
    .querySelector(button)!
    .dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  await waitFor(() => root.querySelector(ready) !== null);
}

test("terms accepted in another tab don't have to be accepted again", async () => {
  await browserSignIn({ noticeAccepted: true }, "[data-sign-in-link]");
  expect(sent).toEqual([`POST ${ACCOUNTS}/A2/browser-sign-in undefined`]);
});

test("an account another tab signed in to isn't signed in to a second time", async () => {
  const credential = { refreshedAt: 1, runner: null };
  await browserSignIn({ noticeAccepted: true, credential }, ".acct-detail .ds-hint");
  expect(sent).toEqual([]);
});

test.each([true, false])(
  "a workspace that pays asks nobody for an account (admin: %p)",
  async (admin) => {
    accounts = [account("A1")];
    setup = () => Response.json({ workspacePays: true });
    listing = { admin };
    const paid = document.body.appendChild(document.createElement("div"));
    createAgentAccountSettings().mount(paid, "http://127.0.0.1:8787");
    await waitFor(() => paid.querySelector("[data-workspace-pays]") !== null);
    expect(paid.querySelector("[data-workspace-pays]")!.textContent).toBe(
      "Your workspace pays for agent work. You don't need an agent account.",
    );
    expect(
      paid.querySelectorAll("button, form, input, table, [data-sign-in-options]"),
    ).toHaveLength(0);
  },
);

test("accounts still show when Paws can't say who pays", async () => {
  setup = () => Response.json({ error: "down" }, { status: 500 });
  const other = document.body.appendChild(document.createElement("div"));
  createAgentAccountSettings().mount(other, "http://127.0.0.1:8787");
  await waitFor(() => other.querySelector("[data-account-token]") !== null);
  expect(other.querySelector("[data-workspace-pays]")).toBeNull();
});

test("checking a saved provider key sends no key and keeps the result by the provider", async () => {
  const path = ACCOUNTS + "/provider-keys/north/check";
  providers = [
    { name: "north", label: "North", saved: true, state: "ready", key: null, agents: ["Claude"] },
  ];
  const selector = '[data-key-action="check"]';
  await mountAgain(selector);
  answers[path] = () => Response.json({ ok: true });
  root.querySelector<HTMLButtonElement>(selector)!.click();
  await waitFor(() => !!root.querySelector("[data-key-checked]"));
  expect(sent).toEqual([`POST ${path} undefined`]);
  answers[path] = () => Response.json({ error: "Check failed." }, { status: 400 });
  root.querySelector<HTMLButtonElement>(selector)!.click();
  await waitFor(() => !!root.querySelector("[data-key-error]"));
  expect(root.querySelector("[data-key-checked]")).toBeNull();
  expect(root.querySelector("[data-key-error]")?.textContent).toContain("Check failed.");
});

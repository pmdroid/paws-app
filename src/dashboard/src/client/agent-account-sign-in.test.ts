import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import { createAgentAccountSettings, type CentralAccount } from "./agent-account-settings";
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

const account = (id: string): CentralAccount => ({
  id,
  agent: "claude",
  createdAt: 1,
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
  globalThis.fetch = (async ({ pathname }: URL, init: RequestInit) => {
    const error = (message: string, status: number) =>
      Response.json({ error: message }, { status });
    if (pathname === "/api/agents") return Response.json({ admin: true, agents: bundledAgents });
    if (pathname === "/api/auth/session") return Response.json({ userId: "user-1" });
    if (pathname === "/api/runners") return Response.json({ runners: [] });
    if (init.method === "GET") return Response.json({ canManage: true, accounts });
    sent.push(`${init.method} ${pathname} ${String(init.body)}`);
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

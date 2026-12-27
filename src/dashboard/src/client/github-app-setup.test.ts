import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { initializeGitHubAppSetup } from "./github-app-setup";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

test("an admin sets up the GitHub App and can replace just its client secret or private key", async () => {
  const window = new Window({ url: "https://paws.example/dashboard/workspace" });
  const globals = globalThis as Record<string, unknown>;
  const names = ["window", "document", "HTMLElement", "FormData"];
  const saved = names.map((name) => globals[name]);
  for (const name of names)
    globals[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  const realFetch = globalThis.fetch;
  const posts: string[] = [];
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  let incomplete = false;
  let redirect = "https://github.com/login/oauth/authorize?state=confirm";
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(String(init.body));
      return Response.json({ redirect });
    }
    return Response.json({
      configured: posts.length > 0,
      needsPrivateKey: incomplete,
      needsWebhookSecret: incomplete,
      appId: posts.length ? "123" : undefined,
      clientId: posts.length ? "synthetic-client" : undefined,
      canManage: true,
      webhookUrl: "https://paws.example/webhooks/github",
      permissions: {},
      events: [],
    });
  }) as typeof fetch;
  try {
    const root = window.document.createElement("div") as unknown as HTMLElement;
    await initializeGitHubAppSetup(root, "csrf", () => {});
    const attachEditor = () => {
      root.innerHTML = "<div data-github-secrets></div>";
    };
    const panel = root.querySelector<HTMLElement>("#workspace-github-app-setup")!;
    const toggle = root.querySelector<HTMLButtonElement>("[data-github-app-setup-toggle]")!;
    expect(panel.hidden).toBe(true);
    toggle.click();
    expect(panel.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const field = (name: string) =>
      root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!;
    const submit = async () => {
      root
        .querySelector("form")!
        .dispatchEvent(new window.Event("submit", { cancelable: true }) as never);
      await settleReactWork();
    };
    const credentials = {
      appId: "123",
      clientId: "synthetic-client",
      clientSecret: "synthetic-secret",
      privateKeyPem: "fixture-key",
      webhookSecret: "fixture-webhook",
    };
    for (const [name, value] of Object.entries(credentials)) {
      expect(field(name).required).toBe(true);
      field(name).value = value;
    }
    expect(field("keyFile")).not.toBeNull();
    await submit();
    expect(JSON.parse(posts[0]!)).toEqual(credentials);
    expect(assign).toHaveBeenCalledWith(redirect);
    expect(field("webhookSecret").value).toBe("");
    root.replaceChildren();
    await initializeGitHubAppSetup(root, "csrf", attachEditor);
    const edit = root.querySelector<HTMLButtonElement>("[data-github-app-setup-toggle]")!;
    expect(edit.textContent).toBe("Edit GitHub App");
    edit.click();
    for (const name of ["appId", "clientId"] as const) {
      expect(field(name).readOnly).toBe(name === "clientId");
      expect(field(name).value).toBe(credentials[name]);
    }
    expect(field("webhookSecret")).toBeNull();
    for (const name of ["clientSecret", "privateKeyPem"]) {
      expect(field(name).required).toBe(false);
      expect(field(name).value).toBe("");
      field(name).value = "replacement";
      await submit();
      expect(JSON.parse(posts.at(-1)!)).toEqual({
        appId: "123",
        clientId: "synthetic-client",
        [name]: "replacement",
      });
      expect(field(name).value).toBe("");
    }
    field("appId").value = "456";
    await submit();
    expect(JSON.parse(posts.at(-1)!)).toEqual({ appId: "456", clientId: "synthetic-client" });
    redirect = "https://example.invalid/login/oauth/authorize";
    field("clientSecret").value = "update";
    await submit();
    expect(root.textContent).toContain("invalid connection link");
    expect(assign).toHaveBeenCalledTimes(4);
    expect(field("clientSecret").value).toBe("");
    field("privateKeyPem").value = "unsaved";
    edit.click();
    expect(field("privateKeyPem").value).toBe("");

    incomplete = true;
    root.replaceChildren();
    await initializeGitHubAppSetup(root, "csrf", attachEditor);
    expect(field("privateKeyPem").required).toBe(true);
    expect(field("webhookSecret").required).toBe(true);
    expect(field("clientSecret").required).toBe(false);
  } finally {
    assign.mockRestore();
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    names.forEach((name, index) => (globals[name] = saved[index]));
    await window.happyDOM.close();
  }
});

test("the setup screen shows the GitHub App form without Set up GitHub App", async () => {
  const window = new Window({ url: "https://paws.example/dashboard" });
  const globals = globalThis as Record<string, unknown>;
  const names = ["window", "document", "HTMLElement"];
  const saved = names.map((name) => globals[name]);
  for (const name of names)
    globals[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({
      configured: false,
      canManage: true,
      webhookUrl: "https://paws.example/webhooks/github",
      permissions: {},
      events: [],
    })) as unknown as typeof fetch;
  try {
    const root = window.document.createElement("div") as unknown as HTMLElement;
    root.setAttribute("data-setup-github", "");
    await initializeGitHubAppSetup(root, "csrf", () => {});
    expect(root.querySelector("[data-github-app-setup-toggle]")).toBeNull();
    expect(root.querySelector<HTMLElement>("#workspace-github-app-setup")!.hidden).toBe(false);
    expect(root.querySelector('input[name="appId"]')).not.toBeNull();
  } finally {
    await settleReactWork();
    globalThis.fetch = realFetch;
    names.forEach((name, index) => (globals[name] = saved[index]));
    await window.happyDOM.close();
  }
});

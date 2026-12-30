import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { PluginChoices } from "./onboarding-plugins";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

test("Install all keeps each agent’s provider, including shared choices, and never starts login", async () => {
  const window = new Window({ url: "https://paws.example.test/dashboard" });
  const globals = globalThis as Record<string, unknown>;
  const original = new Map<string, unknown>([["fetch", globalThis.fetch]]);
  for (const key of [
    "window",
    "document",
    "Element",
    "HTMLElement",
    "requestAnimationFrame",
  ] as const) {
    original.set(key, globals[key]);
    globals[key] = key === "window" ? window : window[key];
  }
  try {
    document.head.innerHTML = '<meta name="paws-csrf" content="sample">';
    const root = document.body.appendChild(document.createElement("div"));
    const writes: unknown[] = [];
    const installed = new Set<string>(["beta"]);
    const providers = ["one", "shared"].map((id) => ({
      id,
      label: id.toUpperCase(),
      source: "clone",
      installed: false,
    }));
    const agents = ["delta", "alpha", "beta"].map((id) => ({
      id,
      label: id,
      package: "package-" + id,
      kind: "agent-provider",
      source: "clone",
      providers,
    }));
    const packages = "/api/settings/plugin-packages";
    let active = 0;
    let concurrent = 0;
    globals["fetch"] = async (path: string, init: RequestInit = {}) => {
      if (init.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body));
        writes.push({ path, body, csrf: new Headers(init.headers).get("x-paws-csrf") });
        concurrent = Math.max(concurrent, ++active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        installed.add(body.package.slice("package-".length));
        active--;
        return Response.json({ installed: { package: body.package, version: "1" } });
      }
      if (path === packages)
        return Response.json({
          canInstall: true,
          plugins: [],
          moved: [],
          available: agents.filter((a) => !installed.has(a.id)),
        });
      if (path === "/api/settings/plugins")
        return Response.json({
          entries: agents
            .filter((a) => installed.has(a.id))
            .map((a) => ({
              id: a.kind + ":" + a.id,
              label: a.label,
              state: "running",
              version: "1",
              defaultProvider: { current: "shared", choices: providers },
            })),
        });
      if (path === "/api/agents") return Response.json({ agents: [] });
      throw new Error(path);
    };
    renderMarkup(
      root,
      <PluginChoices
        kind="agent-provider"
        configure={() => {
          throw new Error("Unexpected plugin editor");
        }}
      />,
      { preserveEdits: false },
    );
    const shows = (what: string) => waitFor(() => !!root.textContent?.includes(what), { what });
    const order = () =>
      Array.from(root.querySelectorAll(".guide-row strong"), (s) => s.textContent);
    await shows("Install all");
    expect(order()).toEqual(["alpha", "beta", "delta"]);
    expect(root.querySelectorAll("select")).toHaveLength(2);
    for (const select of root.querySelectorAll("select")) {
      select.value = "shared";
      select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
      await settleReactWork(2);
    }
    root.querySelector<HTMLButtonElement>(".guide-subhead button")!.click();
    await shows("All installed");
    expect(order()).toEqual(["alpha", "beta", "delta"]);
    expect(concurrent).toBe(1);
    expect(writes).toEqual(
      ["alpha", "delta"].map((id) => ({
        path: packages,
        body: { package: "package-" + id, source: "clone", provider: "shared" },
        csrf: "sample",
      })),
    );
    expect(root.querySelectorAll(".guide-manage")).toHaveLength(3);
    expect(Array.from(root.querySelectorAll("small"), (el) => el.textContent)).toEqual([
      "SHARED",
      "SHARED",
      "SHARED",
    ]);
    expect(root.textContent).not.toContain("Install all");
  } finally {
    await settleReactWork();
    await unmountReactRoots();
    for (const [key, value] of original) globals[key] = value;
    await window.happyDOM.close();
  }
});

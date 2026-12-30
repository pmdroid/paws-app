import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { RunnerSetup } from "./onboarding-runner";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

test("skipping, canceling and checking host settings are read-only; approval rechecks before enrollment", async () => {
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
    const writes: string[] = [];
    let inspected = 0;
    const origin = "https://paws.example.test";
    globals["fetch"] = async (path: string, init: RequestInit) => {
      if (init.method === "POST") {
        writes.push(path + " " + new Headers(init.headers).get("x-paws-csrf"));
        return Response.json({
          token: "mock-one-use",
          name: "fixture",
          expiresAt: Date.now() + 60000,
          config: { controlPlaneUrl: origin },
        });
      }
      if (path.endsWith("?host=1")) {
        inspected++;
        return Response.json({
          dashboard: origin,
          activeRunner: origin,
          problem: null,
          restart: false,
          host: { checks: [], problem: null, version: "1.2.3" },
        });
      }
      if (path.endsWith("provider-order")) return Response.json([]);
      return Response.json({ plugins: [], hosts: [], allowance: { limit: 0, inUse: 0 } });
    };
    const shows = (what: string) => waitFor(() => !!root.textContent?.includes(what), { what });
    const click = (label: string) =>
      [...root.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
    renderMarkup(root, <RunnerSetup />, { preserveEdits: false });
    await shows("Set up later");
    expect(inspected).toBe(0);
    const select = root.querySelector("select")!;
    select.value = "host";
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    await shows("Prepare host");
    await shows("No allowance");
    click("Prepare host");
    await shows("Cancel");
    click("Cancel");
    await shows("Prepare host");
    expect(writes).toEqual([]);
    click("Prepare host");
    await shows("Approve and create command");
    click("Approve and create command");
    await shows("Copy one-time command");
    expect(inspected).toBe(2);
    expect(writes).toEqual(["/api/runners/enrollments sample"]);
    expect(root.textContent).not.toContain("mock-one-use");
  } finally {
    await settleReactWork();
    await unmountReactRoots();
    for (const [key, value] of original) globals[key] = value;
    await window.happyDOM.close();
  }
});

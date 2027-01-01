import { expect, test } from "bun:test";
import { SETUP_PROVIDERS } from "../../../plugins/shipped";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { clearGuide, initializeGuide, type GuideProgress } from "./onboarding";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";

const workflows = [
  ["local", true, ["workflow", "workspace", "agents", "review"]],
  ["host", true, ["workflow", "workspace", "webhooks", "host", "agents", "review"]],
  ["tracker", true, ["workflow", "workspace", "webhooks", "tracker", "agents", "review"]],
  ["tracker", false, ["workflow", "workspace", "webhooks", "host", "tracker", "agents", "review"]],
] as const;

async function walkthrough(
  preset: GuideProgress["preset"],
  local: boolean,
  steps: readonly GuideProgress["resumeAt"][],
  options?: { paid: boolean; allowance: number; linked: boolean },
  configured = true,
) {
  const window = new Window({ url: "https://paws.example.test/dashboard" });
  const globals = globalThis as Record<string, unknown>;
  const original = new Map<string, unknown>([["fetch", globalThis.fetch]]);
  for (const key of [
    "window",
    "location",
    "document",
    "Element",
    "HTMLElement",
    "requestAnimationFrame",
    "Event",
  ] as const) {
    original.set(key, globals[key]);
    globals[key] = key === "window" ? window : window[key];
  }
  try {
    const writes: string[] = [];
    const reads: string[] = [];
    const role = options ? "member" : "admin";
    const fixtures: Record<string, unknown> = {
      "/api/settings/network-setup": {
        networkLabel: "Private",
        dashboard: window.location.origin,
        webhookManaged: true,
        personal: local,
        routes: [],
        delivery: null,
      },
      "/api/workspaces/github-app": {
        configured,
        canManage: true,
        permissions: {},
        events: [],
      },
      "/api/settings/plugins": {
        entries: Object.values(SETUP_PROVIDERS).map(({ id, label }) => ({
          id,
          label,
          state: "running",
          canEdit: true,
          status: { connected: configured, facts: [] },
          actions: configured ? [] : [{ kind: "connect", id: "connect", label: "Connect" }],
          bindings: [],
          fields: [],
          workspace: {},
          defaults: {},
          schema: { properties: { clientId: { type: "string" } } },
        })),
      },
      "/api/settings/plugin-packages": { plugins: [], available: [], moved: [], canInstall: true },
      "/api/settings/vm-providers": { plugins: [] },
      "/api/settings/issue-sources/identities": {
        sources: options ? [{ label: "Tracker", source: "tracker", linked: options.linked }] : [],
      },
      "/api/agents": { agents: [] },
      "/api/repositories": { repositories: ["acme/web"] },
      "/api/setup": { workspacePays: options?.paid, role },
      "/api/runners/issue-vms": {
        allowance: { limit: options?.allowance, inUse: 0, grantEndsAt: null },
      },
    };
    globals["fetch"] = async (input: string, init: RequestInit = {}) => {
      const path = new URL(input, window.location.origin).pathname;
      if (init.method && init.method !== "GET") {
        writes.push(path);
        const { expectedRevision, ...progress } = JSON.parse(String(init.body));
        return Response.json({ ...progress, revision: expectedRevision + 1 });
      }
      reads.push(path);
      return Response.json(fixtures[path] ?? {});
    };
    initializeGuide(
      { revision: 1, preset, resumeAt: steps[0]!, status: "active" },
      { role, workspaceId: "test", name: "Acme", user: "Sam", local, csrf: "fixture" },
    );
    for (const [i, step] of steps.entries()) {
      if (step === "workflow") {
        await waitFor(() => document.querySelectorAll("[data-workflow]").length === 3);
        expect(document.querySelector(".guide-top")?.textContent).toContain("Choose a mode");
        document.querySelector<HTMLButtonElement>(`[data-workflow="${preset}"]`)!.click();
        continue;
      }
      await waitFor(
        () =>
          document
            .querySelector(".guide-top")
            ?.textContent?.includes("Step " + (i + 1) + " of " + steps.length) ?? false,
        { what: step },
      );
      await settleReactWork();
      expect(document.querySelectorAll(".guide-step")).toHaveLength(steps.length);
      if (step === "workspace" && options) {
        await waitFor(() => document.body.textContent?.includes("acme/web") ?? false);
        expect(document.body.textContent).toContain(
          options.paid ? "Workspace pays" : "Each member pays",
        );
        expect(document.body.textContent).toContain(
          options.allowance ? "VM slots available" : "No VM slots assigned",
        );
      }
      if (step === "review" && options) {
        await waitFor(
          () =>
            document.body.textContent?.includes(
              options.paid ? "Workspace pays" : "Personal account",
            ) ?? false,
          { what: "account status" },
        );
        expect(document.body.textContent).toContain(
          options.allowance ? "Available" : "None assigned",
        );
        expect(document.body.textContent).toContain(options.linked ? "Linked" : "Skipped");
      }
      if (step === "host" || step === "tracker") {
        await waitFor(
          () =>
            document.querySelector<HTMLButtonElement>(".paws-guide footer .guide-primary")
              ?.disabled === false,
          {
            what: "configured provider",
          },
        );
      }
      const primary = document.querySelector<HTMLButtonElement>(
        ".paws-guide footer .guide-primary",
      )!;
      if (!configured && (step === "host" || step === "tracker")) {
        expect(primary.textContent).toBe(
          step === "host" ? "Connect & continue" : "Authorize workspace",
        );
        expect(primary.getAttribute("form")).toBe("setup-plugin-form");
        expect(document.querySelector<HTMLFormElement>("#setup-plugin-form")!.checkValidity()).toBe(
          false,
        );
        primary.click();
        await settleReactWork();
        expect(writes).toHaveLength(i);
        return;
      }
      primary.click();
    }
    await waitFor(() => !document.querySelector(".paws-guide"), { what: "completed guide" });
    expect(writes).toEqual(steps.map(() => "/api/setup/onboarding"));
    if (options)
      expect(
        reads.filter((path) =>
          /plugin-packages|network-setup|vm-providers|issue-vm\/members/.test(path),
        ),
      ).toEqual([]);
  } finally {
    clearGuide();
    await settleReactWork();
    await unmountReactRoots();
    for (const [key, value] of original) globals[key] = value;
    await window.happyDOM.close();
  }
}
for (const [preset, local, steps] of workflows)
  test(`${preset} setup for ${local ? "one owner" : "a team"} advances in order without creating work`, () =>
    walkthrough(preset, local, steps));
for (const [paid, allowance, linked] of [
  [false, 2, true],
  [true, 0, false],
  [true, 2, true],
  [false, 0, false],
] as const)
  test(`member with workspace payer ${paid}, VM allowance ${allowance} and account link ${linked} reads only personal settings`, () =>
    walkthrough("local", false, ["workspace", "connections", "review"], {
      paid,
      allowance,
      linked,
    }));

for (const [preset, local, steps] of workflows.slice(1, 3))
  test(`${preset} requires credentials before continuing`, () =>
    walkthrough(preset, local, steps, undefined, false));

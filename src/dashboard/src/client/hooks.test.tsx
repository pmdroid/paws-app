import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { renderToStaticMarkup } from "react-dom/server";
import { themedMarkup } from "./theme";
import { createHookSettings, renderHookSettings, type HookListing } from "./hooks";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const listing: HookListing = {
  events: [
    { id: "after_edit", label: "After a file edit" },
    { id: "before_shell", label: "Before a shell command" },
    { id: "before_tool", label: "Before a tool call" },
    { id: "stop", label: "When the agent stops" },
    { id: "session_start", label: "When a session starts" },
  ],
  skills: [{ name: "guard", agents: ["claude"] }],
  limit: 20,
  hooks: [
    {
      id: "hook_fmt",
      event: "after_edit",
      matcher: null,
      command: "bun run fmt",
      timeoutSeconds: 60,
      agents: ["claude", "codex"],
      skill: null,
    },
    {
      id: "hook_guard",
      event: "before_shell",
      matcher: null,
      command:
        '"$PAWS_SKILL_DIR/scripts/guard-secrets-with-a-long-name-that-would-not-fit-a-phone.sh" --strict --report=/tmp/a-very-long-path',
      timeoutSeconds: 10,
      agents: ["claude"],
      skill: "guard",
    },
    {
      id: "hook_mcp",
      event: "before_tool",
      matcher: "mcp__linear__.*",
      command: "audit-tool",
      timeoutSeconds: 5,
      agents: ["codex"],
      skill: null,
    },
  ],
};

function markup(html: string) {
  return renderToStaticMarkup(<>{themedMarkup(html)}</>);
}

function classNames(html: string, marker: string): string[] {
  return [...html.matchAll(/class="([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .filter((value) => value.split(/\s+/).includes(marker));
}

describe("hooks section", () => {
  const html = markup(
    renderHookSettings({
      data: listing,
      agents: bundledAgents,
      busy: null,
      error: null,
      notice: null,
    }),
  );

  test("lists each hook with its event, command, details and agents", () => {
    expect(html).toContain(">Hooks</h2>");
    expect(html).toContain("These run alongside Paws&#x27;s own Closeout hook.");
    expect(html).toContain("<b>After a file edit</b>");
    expect(html).toContain("bun run fmt");
    expect(html).toContain("60s timeout");
    expect(html).toContain("Skill guard · 10s timeout");
    expect(html).toContain("Tools mcp__linear__.* · 5s timeout");
    expect(html).toContain("Claude, Codex");
    expect(html).toContain('aria-label="Remove hook bun run fmt"');
  });

  test("the add form takes an event, command, matcher, timeout, skill and agents", () => {
    for (const label of [
      "After a file edit",
      "Before a shell command",
      "Before a tool call",
      "When the agent stops",
      "When a session starts",
    ])
      expect(html).toContain(`>${label}</option>`);
    expect(html).toContain('value="session_start"');
    expect(html).toContain('<label for="hook-command">Command</label>');
    expect(html).toContain('name="hook-matcher"');
    expect(html).toContain('name="hook-timeout"');
    expect(html).toContain('<option value="guard">guard</option>');
    for (const agent of ["claude", "codex"])
      expect(html).toContain(`name="hook-agent" checked="" value="${agent}"`);
    expect(html).toContain(">Add hook</button>");
  });

  test("a wide list scrolls in its own region on a phone, not the page", () => {
    expect(html).toContain(
      '<div class="settings-table" role="region" aria-label="Hooks" tabindex="0"><table>',
    );
    expect(html).not.toMatch(/(?:^|[\s"])(?:min-)?w-\[\d/);
    expect(html).not.toContain("whitespace-nowrap");
    for (const button of classNames(html, "btn")) expect(button).toContain("whitespace-normal");
  });

  test("an empty list says Closeout still runs, and errors are announced", () => {
    const empty = renderHookSettings({
      data: { ...listing, hooks: [] },
      agents: bundledAgents,
      busy: null,
      error: "Enter the hook's command.",
      notice: null,
    });
    expect(markup(empty)).toContain("Every run still gets Paws&#x27;s Closeout hook.");
    expect(empty).toContain('role="alert"');
  });

  test("a removed agent keeps its hooks and is not offered for a new one", () => {
    const agents = bundledAgents.filter((agent) => agent.id !== "codex");
    const one = markup(
      renderHookSettings({ data: listing, agents, busy: null, error: null, notice: null }),
    );
    expect(one).toContain("Claude, Codex (not installed)");
    expect(one).toContain('name="hook-agent" checked="" value="claude"');
    expect(one).not.toContain('value="codex"');
  });

  test("without an agent, or without its list, the hooks stay and none can be added", () => {
    const view = { data: listing, busy: null, error: null, notice: null };
    const none = markup(renderHookSettings({ ...view, agents: [] }));
    expect(none).toContain('href="/workspace/plugins"');
    const unread = markup(renderHookSettings({ ...view, agents: null }));
    expect(unread).toContain("The installed agents could not be loaded.");
    expect(unread).not.toContain("(not installed)");
    for (const shown of [none, unread]) {
      expect(shown).toContain("bun run fmt");
      expect(shown).not.toContain('id="hook-add"');
    }
  });
});

test("Add hook opens in place, keeps a draft through a removal, and cancels to its opener", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/workspace/hooks" });
  const names = ["window", "document", "Element", "HTMLElement", "Event", "confirm", "fetch"];
  const saved = names.map((name) => (globalThis as Record<string, unknown>)[name]);
  const posts: unknown[] = [];
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    confirm: () => true,
    fetch: async (url: URL, init?: RequestInit) => {
      if (url.pathname === "/api/agents")
        return Response.json({ admin: true, agents: bundledAgents });
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return Response.json(listing);
    },
  });
  const settle = async () => {
    for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    await settleReactWork();
  };
  try {
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.append(root as never);
    createHookSettings().mount(root, "http://127.0.0.1:8787");
    await settle();
    const add = () => root.querySelector<HTMLDetailsElement>("#hook-add")!;
    const command = () => root.querySelector<HTMLInputElement>("#hook-command")!;
    const click = (selector: string) =>
      root
        .querySelector(selector)!
        .dispatchEvent(new window.Event("click", { bubbles: true }) as never);
    expect(add().open).toBe(false);
    expect(add().previousElementSibling?.querySelector("table")).not.toBeNull();
    add().open = true;
    command().value = "bun run lint";
    click('[data-hook="remove"]');
    await settle();
    expect(posts).toEqual([{ action: "remove", id: "hook_fmt" }]);
    expect(add().open).toBe(true);
    expect(command().value).toBe("bun run lint");
    click('[data-hook="cancel"]');
    await settle();
    expect(add().open).toBe(false);
    expect(command().value).toBe("");
    expect(window.document.activeElement as unknown).toBe(add().querySelector("summary"));
  } finally {
    await unmountReactRoots();
    names.forEach((name, index) => ((globalThis as Record<string, unknown>)[name] = saved[index]));
    await window.happyDOM.close();
  }
});

test("an uploaded hook script prefills the open Add hook draft for review", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/workspace/brief" });
  const names = ["window", "document", "Element", "HTMLElement", "Event", "fetch"];
  const saved = names.map((name) => (globalThis as Record<string, unknown>)[name]);
  const uploads: FormData[] = [];
  const command = '"$PAWS_SKILL_DIR/hooks/guard.sh"';
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    fetch: async (url: URL, init?: RequestInit) => {
      if (url.pathname === "/api/agents")
        return Response.json({ admin: true, agents: bundledAgents });
      if (init?.body instanceof FormData) uploads.push(init.body);
      return Response.json(
        init?.body instanceof FormData
          ? { ...listing, hooks: [], uploaded: { skill: "guard", path: "guard.sh", command } }
          : { ...listing, hooks: [] },
      );
    },
  });
  try {
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.append(root as never);
    createHookSettings().mount(root, "http://127.0.0.1:8787");
    while (!root.querySelector("#hook-add")) await new Promise((resolve) => setTimeout(resolve, 0));
    const shown = (element: Element) => {
      for (
        let at = element.closest("details");
        at;
        at = at.parentElement?.closest("details") ?? null
      )
        if (!at.open && element.parentElement !== at) return false;
      return true;
    };
    const controls = [...root.querySelectorAll("button, summary, input, select")].filter(shown);
    expect(controls.map((control) => control.querySelector("h3")?.textContent)).toEqual([
      "Add a hook",
    ]);
    root.querySelector<HTMLDetailsElement>("#hook-add")!.open = true;
    const input = root.querySelector<HTMLInputElement>("#hook-upload")!;
    Object.defineProperty(input, "files", { value: [new File(["#!/bin/sh\n"], "guard.sh")] });
    input.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
    while (root.querySelector<HTMLInputElement>("#hook-command")?.value !== command)
      await new Promise((resolve) => setTimeout(resolve, 0));
    expect(uploads[0]?.get("path")).toBe("guard.sh");
    expect(uploads[0]?.getAll("agents")).toEqual(["claude", "codex"]);
    expect(root.querySelector<HTMLDetailsElement>("#hook-add")!.open).toBe(true);
    expect(root.querySelector<HTMLSelectElement>("#hook-skill")!.value).toBe("guard");
  } finally {
    await unmountReactRoots();
    names.forEach((name, index) => ((globalThis as Record<string, unknown>)[name] = saved[index]));
    await window.happyDOM.close();
  }
});

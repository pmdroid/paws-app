import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { unmountReactRoots } from "./react-roots";
import { RestartPaws } from "./restart-paws";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "requestAnimationFrame"] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const gone = () => Promise.reject(new TypeError("Unable to connect."));
const state = (instance: string, change: object = {}) => ({
  refusal: null,
  instance,
  live: [instance],
  working: 0,
  ...change,
});
type Answer = () => Response | Promise<Response>;
let window: Window;
let root: HTMLElement;
let calls: string[];
let current: Answer;
let pressed: Answer;
let reloads: number;

beforeEach(() => {
  window = new Window({ url: "https://paws.example.test/dashboard/workspace/plugins" });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="token">';
  root = document.body.appendChild(document.createElement("div"));
  calls = [];
  reloads = 0;
  current = () => Response.json(state("one"));
  pressed = () => Response.json(state("one"), { status: 202 });
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    const token = new Headers(init.headers).get("x-paws-csrf");
    calls.push(`${init.method} ${url.pathname} ${token}`);
    return init.method === "POST" ? pressed() : current();
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  setSystemTime();
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const text = () => root.textContent ?? "";
const shows = (part: string) => waitFor(() => text().includes(part), { what: part });
const button = (label: string) =>
  [...root.querySelectorAll("button")].find((entry) => entry.textContent === label);
const posts = () => calls.filter((call) => call.startsWith("POST"));
function open() {
  renderMarkup(
    root,
    <RestartPaws
      engine="https://paws.example.test"
      hint="After a change."
      reload={() => (reloads += 1)}
    />,
    { preserveEdits: false },
  );
}
async function ask() {
  open();
  await shows("Restart Paws");
  button("Restart Paws")!.click();
  await shows("Restart Paws now?");
}

test("says what a restart does before it happens, and Cancel changes nothing", async () => {
  await ask();
  expect(text()).toContain("Paws is away for a few seconds, for everyone who uses it.");
  expect(text()).toContain("No work is running.");
  current = () => Response.json(state("one", { live: ["one", "two"], working: 3 }));
  button("Cancel")!.click();
  await waitFor(() => button("Restart Paws"));
  button("Restart Paws")!.click();
  await shows("3 pieces of work are running. They go on after the restart.");
  expect(text()).toContain("All 2 processes of this Paws restart.");
  button("Cancel")!.click();
  await waitFor(() => button("Restart Paws"));
  expect(posts()).toEqual([]);
});

test("reloads the page once the new Paws answers", async () => {
  await ask();
  pressed = () => {
    current = gone;
    return Response.json(state("one"), { status: 202 });
  };
  const now = button("Restart now")!;
  now.click();
  now.click();
  await shows("Paws is restarting…");
  expect(reloads).toBe(0);
  current = () => Response.json(state("two"));
  await waitFor(() => reloads === 1);
  expect(posts()).toEqual(["POST /api/settings/restart token"]);
});

test("waits until every process of Paws has restarted", async () => {
  await ask();
  const before = ["one", "worker"];
  current = () => Response.json(state("two", { live: ["two", "worker"] }));
  pressed = () => Response.json(state("one", { live: before }), { status: 202 });
  const asked = calls.length;
  button("Restart now")!.click();
  await waitFor(() => calls.length >= asked + 3);
  expect(reloads).toBe(0);
  current = () => Response.json(state("two", { live: ["two", "worker-two"] }));
  await waitFor(() => reloads === 1);
});

test("says so when one of the processes doesn't come back", async () => {
  await ask();
  current = () => Response.json(state("two"));
  pressed = () => Response.json(state("one", { live: ["one", "worker"] }), { status: 202 });
  const asked = calls.length;
  button("Restart now")!.click();
  await waitFor(() => calls.length >= asked + 3);
  setSystemTime(Date.now() + 61_000);
  await shows("Not all of Paws came back");
  expect(text()).toContain("1 of 2 processes didn’t restart.");
  expect(reloads).toBe(0);
  button("Reload")!.click();
  expect(reloads).toBe(1);
});

test("says so when Paws doesn't come back, and still notices when it does", async () => {
  await ask();
  current = gone;
  button("Restart now")!.click();
  await shows("Paws is restarting…");
  setSystemTime(Date.now() + 61_000);
  await shows("Paws hasn’t come back yet");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("PAWS_PLUGINS=off");
  current = () => Response.json(state("two"));
  await waitFor(() => reloads === 1);
});

test("waits for unsaved changes, and says when a restart wouldn't help", async () => {
  const show = (change: object) =>
    renderMarkup(
      root,
      <RestartPaws engine="https://paws.example.test" hint="After a change." {...change} />,
      { preserveEdits: false },
    );
  show({ disabled: true });
  await waitFor(() => button("Restart Paws")?.disabled);
  show({ byHand: "Start it without PAWS_PLUGINS=off." });
  await shows("After a change. Start it without PAWS_PLUGINS=off.");
  expect(root.querySelector("button")).toBeNull();
});

test("a sign-in that the new Paws asks for ends the wait", async () => {
  await ask();
  current = () => Response.json({ error: "Sign in." }, { status: 401 });
  button("Restart now")!.click();
  await waitFor(() => reloads === 1);
});

test("shows a refused restart and lets the admin try again", async () => {
  await ask();
  pressed = () => Response.json({ error: "Only an admin can restart Paws." }, { status: 403 });
  button("Restart now")!.click();
  await shows("Only an admin can restart Paws.");
  expect(button("Restart now")?.disabled).toBe(false);
});

test("says how to restart where the dashboard can't, and shows a member nothing", async () => {
  current = () => Response.json(state("one", { refusal: "Stop it where it runs." }));
  open();
  await shows("After a change. Stop it where it runs.");
  expect(root.querySelector("button")).toBeNull();
  await unmountReactRoots();
  root = document.body.appendChild(document.createElement("div"));
  current = () => Response.json({ error: "Only an admin can restart Paws." }, { status: 403 });
  const asked = calls.length;
  open();
  await waitFor(() => calls.length > asked);
  await settleReactWork();
  expect(text()).toBe("");
});

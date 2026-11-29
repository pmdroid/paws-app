import { afterAll, afterEach, beforeEach, test } from "bun:test";
import { Window } from "happy-dom";
import { settleReactWork } from "./settle-react";

const scope = globalThis as Record<PropertyKey, unknown>;
const LEAKED = Symbol.for("paws.dashboard.leakedReactUpdate");
const TORN_DOWN = { event: undefined };

function reportLeakedReactUpdate(): void {
  const name = scope[LEAKED];
  scope[LEAKED] = undefined;
  if (typeof name === "string")
    throw new Error(
      `"${name}" left a pending React update after its DOM environment was torn down`,
    );
}

export function openDomEnvironment(url: string, globals: readonly string[]) {
  reportLeakedReactUpdate();
  const window = new Window({ url });
  const saved = new Map(globals.map((name) => [name, scope[name]]));
  for (const name of globals)
    scope[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  return {
    window,
    async close(testName: string): Promise<void> {
      Object.defineProperty(window.document, "defaultView", {
        get: () => {
          scope[LEAKED] ??= testName;
          return window;
        },
      });
      await settleReactWork();
      for (const [name, value] of saved)
        scope[name] = name === "window" && value === undefined ? TORN_DOWN : value;
      await window.happyDOM.abort();
      reportLeakedReactUpdate();
    },
  };
}

export function domEnvironment(url: string, globals: readonly string[]) {
  let environment: ReturnType<typeof openDomEnvironment> | undefined;
  let current = "";
  beforeEach(() => {
    environment = openDomEnvironment(url, globals);
  });
  afterEach(async () => {
    const open = environment;
    environment = undefined;
    await open?.close(current);
  });
  afterAll(async () => {
    await settleReactWork();
    reportLeakedReactUpdate();
  });
  return {
    get window(): Window {
      return environment!.window;
    },
    test(name: string, body: () => Promise<void>): void {
      test(name, async () => {
        current = name;
        await body();
        await settleReactWork();
      });
    },
  };
}

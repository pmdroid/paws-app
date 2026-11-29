import { afterAll, afterEach, beforeEach, test } from "bun:test";
import { Window } from "happy-dom";
import { settleReactWork } from "./settle-react";

const scope = globalThis as Record<PropertyKey, unknown>;
const LEAKED = Symbol.for("paws.dashboard.leakedReactUpdate");
const TORN_DOWN = { event: undefined };

const leak = (name: string) =>
  new Error(`"${name}" left a pending React update after its DOM environment was torn down`);

function reportLeakedReactUpdate(next?: false): void {
  const name = scope[LEAKED];
  scope[LEAKED] = next;
  if (typeof name === "string") throw leak(name);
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
          if (scope[LEAKED] === false) {
            scope[LEAKED] = true;
            queueMicrotask(() => reportError(leak(testName)));
          }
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
    environment = undefined;
    environment = openDomEnvironment(url, globals);
  });
  afterEach(() => environment?.close(current));
  afterAll(async () => {
    await settleReactWork();
    reportLeakedReactUpdate(false);
  });
  return {
    test(name: string, body: () => Promise<void>): void {
      test(name, async () => {
        current = name;
        await body();
        await settleReactWork();
      });
    },
  };
}

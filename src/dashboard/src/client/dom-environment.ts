import { afterEach, beforeEach, test } from "bun:test";
import { Window } from "happy-dom";
import { settleReactWork } from "./settle-react";

export function openDomEnvironment(url: string, globals: readonly string[]) {
  const window = new Window({ url });
  const scope = globalThis as Record<string, unknown>;
  const saved = new Map(globals.map((name) => [name, scope[name]]));
  for (const name of globals)
    scope[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  return {
    window,
    async close(testName: string): Promise<void> {
      let late = false;
      Object.defineProperty(window, "event", {
        configurable: true,
        get: () => {
          late = true;
          return undefined;
        },
        set: () => {},
      });
      await settleReactWork();
      for (const [name, value] of saved) scope[name] = value;
      await window.happyDOM.close();
      if (late)
        throw new Error(
          `"${testName}" left a pending React update after its DOM environment was torn down`,
        );
    },
  };
}

export function domEnvironment(url: string, globals: readonly string[]) {
  let environment: ReturnType<typeof openDomEnvironment> | undefined;
  let current = "";
  beforeEach(() => {
    environment = openDomEnvironment(url, globals);
  });
  afterEach(() => environment!.close(current));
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

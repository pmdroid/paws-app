import { createContext, Script } from "node:vm";

// A promise timeout can't interrupt a synchronous plugin. Use the engine's execution
// deadline for each call. The callbacks are trusted runner code, not a security sandbox.
const call = new Script("invoke()");

export function sessionCallbacks() {
  const context = createContext();
  return <T>(callback: () => T): T => {
    context.invoke = () => structuredClone(callback());
    try {
      return call.runInContext(context, { timeout: 1_000 }) as T;
    } catch {
      // Never forward a plugin exception or its contents to the log.
      throw new Error("Session plugin failed or timed out");
    } finally {
      delete context.invoke;
    }
  };
}

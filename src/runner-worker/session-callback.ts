import { createContext, Script } from "node:vm";

const call = new Script("invoke()");

export function sessionCallbacks() {
  const context = createContext();
  return <T>(callback: () => T): T => {
    context.invoke = () => structuredClone(callback());
    try {
      return call.runInContext(context, { timeout: 1_000 }) as T;
    } catch {
      // Invariant: Never forward a plugin exception or its contents to the log.
      throw new Error("Session plugin failed or timed out");
    } finally {
      delete context.invoke;
    }
  };
}

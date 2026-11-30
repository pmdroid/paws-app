import { mock } from "bun:test";
import * as client from "react-dom/client";
import { settleReactWork } from "./settle-react";

const createRoot = client.createRoot;
const roots = new Set<ReturnType<typeof createRoot>>();

void mock.module("react-dom/client", () => ({
  ...client,
  createRoot: (...args: Parameters<typeof createRoot>) => {
    const root = createRoot(...args);
    roots.add(root);
    return root;
  },
}));

export async function unmountReactRoots(): Promise<void> {
  await settleReactWork();
  for (const root of roots) root.unmount();
  roots.clear();
  await settleReactWork();
}
